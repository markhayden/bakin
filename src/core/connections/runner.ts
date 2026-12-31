/**
 * Keeps the connection service current while the server runs: it notices a
 * change to the connections folder within a few seconds, looks again once a
 * minute while anything is connected, and tells open pages when what they
 * show has changed. Server boot starts it; `createAppServices` never does.
 */
import { readdirSync, statSync } from 'fs'
import { join } from 'path'

import { createLogger } from '../logger'
import { connectionsDir, connectionsFile } from './file'
import { sweepConnectionResults } from './results'
import { configureConnections, connectionSkillsPending, listConnections, refreshConnections, retryConnectionSkills, type ConnectionServiceDeps } from './service'
import { errorText } from './types'

const log = createLogger('connections')

const WATCH_INTERVAL_MS = 1_000
const RECHECK_INTERVAL_MS = 60_000

export interface ConnectionRunnerOptions extends ConnectionServiceDeps {
  /** Told after a refresh that changed what Settings shows. */
  onChange?: () => void
  watchIntervalMs?: number
  recheckIntervalMs?: number
}

interface Runner {
  timers: Array<ReturnType<typeof setInterval>>
  signature: string
  shown: string
  onChange?: () => void
  /** The last refresh failed: it is tried again at the next recheck, whatever is connected. */
  owed: boolean
  /** The folder as it stood when the refresh now running was started. */
  reading?: string
}

let runner: Runner | null = null

function stamp(path: string): string {
  try {
    const stat = statSync(path)
    return `${stat.ino}:${stat.size}:${stat.mtimeMs}`
  } catch {
    return 'absent'
  }
}

/**
 * What the connections folder looks like now. The folder is small and only a
 * connecting app writes in it, so looking is cheaper and sturdier than a
 * watcher: the folder may not exist yet, and Disconnect removes it whole.
 */
function folderSignature(): string {
  const parts = [stamp(connectionsFile())]
  const skills = join(connectionsDir(), 'skills')
  const walk = (dir: string, depth: number): void => {
    let names: string[]
    try {
      names = readdirSync(dir).sort()
    } catch {
      return
    }
    for (const name of names) {
      const path = join(dir, name)
      parts.push(`${path}=${stamp(path)}`)
      if (depth < 4) walk(path, depth + 1)
    }
  }
  walk(skills, 0)
  return parts.join('|')
}

/** Resolves true when the refresh went through. */
async function refreshAndTell(): Promise<boolean> {
  try {
    await refreshConnections()
  } catch (err) {
    log.error('Refreshing connections failed', err as Error)
    if (runner) runner.owed = true
    return false
  }
  if (runner) runner.owed = false
  tellIfChanged()
  return true
}

function tellIfChanged(): void {
  if (!runner) return
  const shown = JSON.stringify(listConnections())
  if (shown === runner.shown) return
  runner.shown = shown
  try {
    runner.onChange?.()
  } catch (err) {
    log.warn('A connections change listener threw', { error: errorText(err) })
  }
}

/** Tell open pages if what they show has changed. Used after the operator changes a switch. */
export function announceConnections(): void {
  tellIfChanged()
}

/** Look again now and tell open pages if anything changed. */
export async function refreshConnectionsNow(): Promise<void> {
  await refreshAndTell()
}

export async function startConnections(options: ConnectionRunnerOptions): Promise<void> {
  stopConnections()
  const { onChange, watchIntervalMs, recheckIntervalMs, ...deps } = options
  configureConnections(deps)
  runner = { timers: [], signature: folderSignature(), shown: '[]', onChange, owed: false }
  sweepConnectionResults()
  await refreshAndTell()

  const watch = setInterval(() => {
    if (!runner) return
    const signature = folderSignature()
    if (signature === runner.signature) {
      // A skill change an install made us put off: place it as soon as the lock is free.
      if (connectionSkillsPending() === 'busy') void retryConnectionSkills().then(tellIfChanged)
      return
    }
    // Already being read: asking again at every look would keep a slow refresh from ever finishing.
    if (signature === runner.reading) return
    runner.reading = signature
    const mine = runner
    // Seen once tried: a refresh that failed is owed, and tried again at the next recheck, not at every look.
    void refreshAndTell().then(() => {
      mine.signature = signature
      if (mine.reading === signature) mine.reading = undefined
    })
  }, watchIntervalMs ?? WATCH_INTERVAL_MS)
  const recheck = setInterval(() => {
    sweepConnectionResults()
    // Also with nothing connected, when a skill of a connection that is gone could not be taken back.
    if (listConnections().length > 0 || connectionSkillsPending() || runner?.owed) void refreshAndTell()
  }, recheckIntervalMs ?? RECHECK_INTERVAL_MS)
  for (const timer of [watch, recheck]) (timer as { unref?: () => void }).unref?.()
  runner.timers = [watch, recheck]
}

export function stopConnections(): void {
  if (!runner) return
  for (const timer of runner.timers) clearInterval(timer)
  runner = null
}
