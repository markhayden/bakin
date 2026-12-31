/**
 * A connected app's skill, given to the agents the connection is on for.
 *
 * The app leaves its skill at `<home>/connections/skills/<name>/`. Bakin
 * copies it into each chosen agent's own runtime skills, marked as placed by
 * this connection, and takes it away again when the switch goes off or the
 * app disconnects. A skill of that name Bakin did not place, or one the
 * person has since edited, is theirs: it is left alone and said so.
 */
import { createHash } from 'crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'fs'
import { join } from 'path'

import { ResourceBusyError, holdNow } from '@bakin/core/operations'
import type { AgentRuntimeAdapter, RuntimeSkill } from '@bakin/core/adapters/runtime'

import { createLogger } from '../logger'
import { connectionSkillDir } from './file'

const log = createLogger('connections')

export interface ConnectionSkillDeps {
  skills: () => AgentRuntimeAdapter['skills']
  agentIds: () => Promise<string[]>
}

/** Why an agent's copy of a connection's skill is not Bakin's to change. */
export interface ConnectionSkillNote {
  connection: string
  agentId: string
  reason: 'not_placed_by_bakin' | 'edited'
}

export interface ConnectionSkillSync {
  /** False when something is still owed: try again. */
  done: boolean
  /** Not done because an install or sync held `install-state`: nothing was written. */
  busy: boolean
  notes: ConnectionSkillNote[]
}

function placedBy(skill: RuntimeSkill): string | null {
  const marker = skill.metadata?.installedBy as { source?: unknown; connection?: unknown } | undefined
  return marker?.source === 'connection' && typeof marker.connection === 'string' ? marker.connection : null
}

/** The skill a connected app left for Bakin, or null when it left none. */
function sourceSkill(connection: string): Record<string, string> | null {
  const root = connectionSkillDir(connection)
  if (!existsSync(join(root, 'SKILL.md'))) return null
  const files: Record<string, string> = {}
  const walk = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir).sort()) {
      if (name.startsWith('.')) continue
      const path = join(dir, name)
      if (statSync(path).isDirectory()) walk(path, `${prefix}${name}/`)
      else files[`${prefix}${name}`] = readFileSync(path, 'utf-8')
    }
  }
  walk(root, '')
  return files
}

function sameFiles(a: Record<string, string>, b: Record<string, string>): boolean {
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key])
}

/** A fingerprint of a skill's files, kept in Bakin's marker so a copy changed by hand since is known as the person's. */
function digest(files: Record<string, string>): string {
  const hash = createHash('sha256')
  for (const name of Object.keys(files).sort()) hash.update(`${name}\0${files[name]}\0`)
  return hash.digest('hex')
}

/**
 * Whether a copy Bakin placed is now the person's: marked edited, or its files no longer the ones Bakin wrote
 * (an edit in any editor leaves no mark of its own).
 */
function edited(skill: RuntimeSkill): boolean {
  if (skill.metadata?.userEdited) return true
  const placed = (skill.metadata?.installedBy as { digest?: unknown } | undefined)?.digest
  return typeof placed === 'string' && placed !== digest(ownFiles(skill))
}

/**
 * A copy's files as Bakin would have written them: nothing dot-named, as none is taken from the app's folder.
 * What Finder or an editor leaves beside them (`.DS_Store`, a swap file) is not an edit.
 */
function ownFiles(skill: RuntimeSkill): Record<string, string> {
  return Object.fromEntries(Object.entries(skill.files ?? {}).filter(([name]) => !name.split('/').some((part) => part.startsWith('.'))))
}

/**
 * Bring every agent's copies in line with the switches. `isOn` says whether a
 * connection is on for an agent; a connection that no longer exists is on for
 * nobody, so its copies go.
 */
export async function syncConnectionSkills(
  connections: string[],
  isOn: (connection: string, agentId: string) => boolean,
  deps: ConnectionSkillDeps,
): Promise<ConnectionSkillSync> {
  const notes: ConnectionSkillNote[] = []
  let failed = false
  const syncAgent = async (agentId: string, sources: Map<string, Record<string, string> | null>): Promise<void> => {
    const skills = deps.skills()
    const mine = new Map<string, RuntimeSkill>()
    // Lower case: on a Mac `Cubbyhole` and `cubbyhole` are one folder.
    const others = new Set<string>()
    for (const listed of await skills.list(agentId)) {
      // Some runtimes list names alone: the marker and the files come from reading the skill itself.
      const skill = listed.files && listed.metadata?.installedBy !== undefined
        ? listed
        : (await skills.get(listed.name, agentId)) ?? listed
      if (placedBy(skill)) mine.set(skill.name, skill)
      else others.add(skill.name.toLowerCase())
    }
    // Copies of a connection that is off for this agent, or gone.
    for (const [name, skill] of mine) {
      const connection = placedBy(skill)!
      if (isOn(connection, agentId) && sources.get(connection)) continue
      if (edited(skill)) notes.push({ connection, agentId, reason: 'edited' })
      else await skills.remove(name, agentId)
    }
    for (const [connection, files] of sources) {
      if (!files || !isOn(connection, agentId)) continue
      const existing = mine.get(connection)
      if (!existing && others.has(connection.toLowerCase())) {
        notes.push({ connection, agentId, reason: 'not_placed_by_bakin' })
        continue
      }
      if (existing && edited(existing)) {
        notes.push({ connection, agentId, reason: 'edited' })
        continue
      }
      if (existing && sameFiles(ownFiles(existing), files)) continue
      // Replaced whole: a write alone would leave behind a file the app has since removed.
      if (existing) await skills.remove(connection, agentId)
      try {
        await skills.write({
          name: connection,
          instructions: files['SKILL.md'],
          // The whole skill, its SKILL.md too: one runtime writes the files it is given and nothing else.
          files,
          metadata: { installedBy: { source: 'connection', connection, digest: digest(files) } },
        }, agentId)
      } catch (err) {
        // A copy cut short has no marker and would read as the person's own from then on: none is better.
        await skills.remove(connection, agentId).catch(() => undefined)
        throw err
      }
    }
  }
  const run = async (): Promise<void> => {
    const sources = new Map(connections.map((name) => [name, sourceSkill(name)]))
    for (const agentId of await deps.agentIds()) {
      try {
        await syncAgent(agentId, sources)
      } catch (err) {
        // One agent's trouble is not the others': they go on, and this one is tried again.
        failed = true
        log.error('Could not bring an agent\'s connected app skills in line', err as Error, { agentId })
      }
    }
  }
  try {
    await holdNow(['install-state'], { title: 'Connected app skills' }, run)
    return { done: !failed, busy: false, notes }
  } catch (err) {
    if (err instanceof ResourceBusyError) return { done: false, busy: true, notes: [] }
    log.error('Could not bring connected app skills in line', err as Error)
    return { done: false, busy: false, notes }
  }
}
