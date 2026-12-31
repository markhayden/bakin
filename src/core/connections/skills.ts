/**
 * A connected app's skill, given to the agents the connection is on for.
 *
 * The app leaves its skill at `<home>/connections/skills/<name>/`. Bakin
 * copies it into each chosen agent's own runtime skills, marked as placed by
 * this connection, and takes it away again when the switch goes off or the
 * app disconnects. A skill of that name Bakin did not place, or one the
 * person has since edited, is theirs: it is left alone and said so.
 */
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
  /** False when an install or sync held `install-state`: nothing was written, try again. */
  done: boolean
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
  const run = async (): Promise<void> => {
    const skills = deps.skills()
    const sources = new Map(connections.map((name) => [name, sourceSkill(name)]))
    for (const agentId of await deps.agentIds()) {
      const mine = new Map<string, RuntimeSkill>()
      const others = new Set<string>()
      for (const skill of await skills.list(agentId)) {
        if (placedBy(skill)) mine.set(skill.name, skill)
        else others.add(skill.name)
      }
      // Copies of a connection that is off for this agent, or gone.
      for (const [name, skill] of mine) {
        const connection = placedBy(skill)!
        if (isOn(connection, agentId) && sources.get(connection)) continue
        if (skill.metadata?.userEdited) notes.push({ connection, agentId, reason: 'edited' })
        else await skills.remove(name, agentId)
      }
      for (const [connection, files] of sources) {
        if (!files || !isOn(connection, agentId)) continue
        if (others.has(connection)) {
          notes.push({ connection, agentId, reason: 'not_placed_by_bakin' })
          continue
        }
        const existing = mine.get(connection)
        if (existing?.metadata?.userEdited) {
          notes.push({ connection, agentId, reason: 'edited' })
          continue
        }
        if (existing && sameFiles(existing.files ?? {}, files)) continue
        // Replaced whole: a write alone would leave behind a file the app has since removed.
        if (existing) await skills.remove(connection, agentId)
        const { 'SKILL.md': instructions, ...rest } = files
        await skills.write({
          name: connection,
          instructions,
          files: rest,
          metadata: { installedBy: { source: 'connection', connection } },
        }, agentId)
      }
    }
  }
  try {
    await holdNow(['install-state'], { title: 'Connected app skills' }, run)
    return { done: true, notes }
  } catch (err) {
    if (err instanceof ResourceBusyError) return { done: false, notes: [] }
    log.error('Could not bring connected app skills in line', err as Error)
    return { done: true, notes }
  }
}
