/**
 * The connection service: keeps Bakin's view of connected apps current and
 * offers their tools to the agents each one is turned on for.
 *
 * A connected app's tools are ordinary exec tools under the source
 * `connection:<name>`, so usage, audit and both transports treat them like
 * any other tool. What is different is who gets them: an agent is offered a
 * connection's tools only while that connection is on for it, and every call
 * checks again.
 */
import { spawn } from 'child_process'
import { createHash } from 'crypto'
import { statSync } from 'fs'
import { isAbsolute } from 'path'

import { resolveMcpToolPolicy } from '../mcp-tool-policy'
import { createLogger } from '../logger'
import * as registry from '../exec-tools/registry'
import { callConnectionTool, listConnectionTools, toolInputShape, type ConnectionCallResult, type ConnectionClientOptions } from './client'
import { readConnectionsFile } from './file'
import { inspectConnection } from './inspect'
import { renderConnectionResult } from './results'
import { syncConnectionSkills, type ConnectionSkillDeps, type ConnectionSkillNote } from './skills'
import { loadConnectionsState, saveConnectionsState, type ConnectionsState, type StoredConnection } from './state'
import { ConnectionError, type ConnectionEntry, type ConnectionTool, type FetchLike, type LeftOutTool, type UnusableConnection, errorText } from './types'

const log = createLogger('connections')

const SOURCE_PREFIX = 'connection:'

export interface ConnectionServiceDeps {
  fetch?: FetchLike
  /** The agent a new connection starts on for. */
  mainAgentId: () => Promise<string>
  /** Opens an app in the background. Tests pass a stand-in; nothing else should. */
  openApp?: (appPath: string) => void
  /** How long to wait for an app just opened to start answering. */
  openWaitMs?: number
  /** The runtime's skills and roster. Without it no skill is placed (tests of tools alone). */
  skills?: ConnectionSkillDeps
}

/** What Settings and the API are told about one connection. Never the token. */
export interface ConnectionView {
  name: string
  url?: string
  state: 'connected' | 'not_answering' | 'refused' | 'unusable'
  message?: string
  tools: ConnectionTool[]
  leftOut: LeftOutTool[]
  agents: string[]
  seenAt?: string
  /** Agents whose copy of this connection's skill is their own, so Bakin left it alone. */
  skillNotes: Array<Omit<ConnectionSkillNote, 'connection'>>
}

interface ServiceState {
  deps: ConnectionServiceDeps
  /** The usable entries of the file as last read. Tokens live only here and in the file. */
  entries: Map<string, ConnectionEntry>
  unusable: UnusableConnection[]
  stored: ConnectionsState
  refreshing: Promise<void> | null
  again: boolean
  /** When each connection's app was last opened, so it is opened at most once a minute. */
  opened: Map<string, number>
  skillNotes: ConnectionSkillNote[]
  /** Skills could not be written last time (an install held the lock): try again soon. */
  skillsPending: false | 'busy' | 'failed'
  syncing: Promise<void>
  /** What was known when Bakin last ran has been read and offered. */
  loaded: boolean
}

/** Everything but who to ask, as it is before anything has been read. */
function nothingKnown(): Omit<ServiceState, 'deps'> {
  return {
    entries: new Map(),
    unusable: [],
    stored: { version: 1, connections: {} },
    refreshing: null,
    again: false,
    opened: new Map(),
    skillNotes: [],
    skillsPending: false,
    syncing: Promise.resolve(),
    loaded: false,
  }
}

const service: ServiceState = { deps: { mainAgentId: async () => 'main' }, ...nothingKnown() }

const OPEN_AT_MOST_EVERY_MS = 60_000
const OPEN_WAIT_MS = 10_000
const OPEN_POLL_MS = 250

export function configureConnections(deps: ConnectionServiceDeps): void {
  service.deps = deps
}

function clientOptions(): ConnectionClientOptions {
  return service.deps.fetch ? { fetch: service.deps.fetch } : {}
}

export function connectionSource(name: string): string {
  return `${SOURCE_PREFIX}${name}`
}

/** The connection a tool belongs to, or null for a tool that is not a connected app's. */
export function connectionOfSource(source: string | undefined): string | null {
  return source?.startsWith(SOURCE_PREFIX) ? source.slice(SOURCE_PREFIX.length) : null
}

function fingerprint(entry: ConnectionEntry): string {
  return createHash('sha256').update(`${entry.url}\n${entry.token}`).digest('hex')
}

/**
 * Whether an agent may use a connection's tools: the connection is on for it,
 * and its package does not deny it every tool. A package's allowlist of tool
 * names does not apply: it was written before connections existed, and the
 * switch is the operator's later, explicit choice.
 */
export function isConnectionOnFor(connection: string, agentId: string): boolean {
  const stored = service.stored.connections[connection]
  if (!stored?.agents.includes(agentId)) return false
  return resolveMcpToolPolicy(agentId).kind !== 'deny-all'
}

/**
 * Which connections are on for one agent, each asked once: for a pass over every tool, where a connection has many.
 * With no agent, none are.
 */
export function connectionsOnFor(agentId: string | undefined): (connection: string) => boolean {
  const on = new Map<string, boolean>()
  return (connection) => {
    if (!agentId) return false
    let answer = on.get(connection)
    if (answer === undefined) on.set(connection, answer = isConnectionOnFor(connection, agentId))
    return answer
  }
}

/** `open -g`: start the app without bringing it to the front. Never a shell, never anything but a path. */
function openInBackground(appPath: string): void {
  const child = spawn('open', ['-g', appPath], { stdio: 'ignore', detached: true })
  child.on('error', (err) => log.warn('Could not open a connected app', { error: err.message }))
  child.unref()
}

/** The app to open for a connection: only an absolute path to an existing `.app` folder counts. */
function openableApp(entry: ConnectionEntry): string | null {
  const app = entry.app
  if (!app || !isAbsolute(app) || !app.replace(/\/+$/, '').endsWith('.app')) return null
  try {
    return statSync(app).isDirectory() ? app : null
  } catch {
    return null
  }
}

/**
 * Nothing was listening, so nothing was sent. Open the connection's app, at
 * most once a minute, and wait for it to start answering. True when it does.
 */
async function wakeApp(entry: ConnectionEntry): Promise<boolean> {
  const app = openableApp(entry)
  if (!app) return false
  const now = Date.now()
  const last = service.opened.get(entry.name)
  if (last === undefined || now - last >= OPEN_AT_MOST_EVERY_MS) {
    service.opened.set(entry.name, now)
    ;(service.deps.openApp ?? openInBackground)(app)
  } else if (now - last > (service.deps.openWaitMs ?? OPEN_WAIT_MS)) {
    // Opened a while ago and still not answering: waiting again would only stall the agent.
    return false
  }
  const deadline = now + (service.deps.openWaitMs ?? OPEN_WAIT_MS)
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, OPEN_POLL_MS))
    try {
      await listConnectionTools(entry, clientOptions())
      return true
    } catch (err) {
      // Anything but silence means the app is up: let the call itself say what is wrong.
      if (!(err instanceof ConnectionError) || err.kind !== 'not_answering') return true
    }
  }
  return false
}

/**
 * Send one call. It is sent again only when nothing was listening the first
 * time, which is known before anything is sent; a timeout or a dropped answer
 * is reported, never replayed, because the call may have gone through.
 */
async function sendCall(entry: ConnectionEntry, remoteName: string, params: Record<string, unknown>): Promise<ConnectionCallResult> {
  try {
    return await callConnectionTool(entry, remoteName, params, clientOptions())
  } catch (err) {
    if (!(err instanceof ConnectionError) || err.kind !== 'not_answering') throw err
    if (!(await wakeApp(entry))) {
      throw new ConnectionError('not_answering', 'The app isn\'t answering. It may be closed: open it, then try again.')
    }
    return callConnectionTool(entry, remoteName, params, clientOptions())
  }
}

async function callTool(connection: string, tool: ConnectionTool, params: Record<string, unknown>, agentId: string) {
  if (!isConnectionOnFor(connection, agentId)) {
    return { ok: false, error: `${connection} is not turned on for this agent. The operator turns it on in Settings, under Integrations & Keys.` }
  }
  const entry = service.entries.get(connection)
  if (!entry) return { ok: false, error: `${connection} is no longer connected to Bakin.` }
  try {
    const result = await sendCall(entry, tool.remoteName, params)
    const text = renderConnectionResult(result.content)
    return result.isError ? { ok: false, error: text || 'The app reported an error.' } : { ok: true, text }
  } catch (err) {
    const failure = err instanceof ConnectionError ? err : new ConnectionError('failed', errorText(err))
    // A failed call is a reason to look again, so Settings and the tools catch up.
    void refreshConnections().catch((refreshErr: unknown) => log.warn('Refresh after a failed call failed', { error: String(refreshErr) }))
    return { ok: false, error: `${connection}: ${failure.message}` }
  }
}

function registerTools(connection: string, tools: ConnectionTool[]): void {
  registry.removeExecToolsBySource(connectionSource(connection))
  for (const tool of tools) {
    const shape = toolInputShape(tool.inputSchema)
    if (!shape) continue
    try {
      registry.addExecTool({
        name: tool.name,
        description: tool.description,
        label: `Used ${connection}`,
        parameters: shape,
        source: connectionSource(connection),
        // Over Bakin's MCP server, only a caller whose agent is verified.
        requiresVerifiedAgent: true,
        handler: (params, agentId) => callTool(connection, tool, params as Record<string, unknown>, agentId),
      })
    } catch (err) {
      log.warn('Could not offer a connected app\'s tool', { connection, tool: tool.name, error: errorText(err) })
    }
  }
}

/** The agents there are, or nothing when that can't be told just now. */
async function roster(): Promise<Set<string> | undefined> {
  try {
    const ids = await service.deps.skills?.agentIds()
    return ids && ids.length > 0 ? new Set(ids) : undefined
  } catch (err) {
    log.warn('Could not read the agents for connected apps', { error: errorText(err) })
    return undefined
  }
}

async function refreshOnce(): Promise<void> {
  const file = readConnectionsFile()
  if (file.unreadable) {
    // A file that can't be read says nothing about what is connected. Taking it for "nothing" would throw away
    // every switch and skill; what is known stays until the file reads again, and Settings says why.
    service.unusable = file.unusable
    return
  }
  if (!service.loaded) {
    // First, and before anything is asked of an app or the runtime: what was known when Bakin last ran is offered
    // again, so a slow app or a failed refresh never leaves agents without the tools they had.
    const kept = loadConnectionsState()
    service.entries = new Map(file.usable.map((entry) => [entry.name, entry]))
    service.stored = {
      version: 1,
      connections: Object.fromEntries(file.usable.flatMap((entry) => {
        const known = kept.connections[entry.name]
        return known?.fingerprint === fingerprint(entry) ? [[entry.name, known] as const] : []
      })),
    }
    for (const [name, stored] of Object.entries(service.stored.connections)) registerTools(name, stored.tools)
    service.loaded = true
  }
  // From here on what Bakin holds is the word on who is switched on: the file on disk is its record, read once.
  const before = service.stored
  const next: ConnectionsState = { version: 1, connections: {} }
  const isNew = file.usable.some((entry) => before.connections[entry.name]?.fingerprint !== fingerprint(entry))
  const mainAgentId = isNew ? await service.deps.mainAgentId() : undefined

  await Promise.all(file.usable.map(async (entry) => {
    const print = fingerprint(entry)
    const known = before.connections[entry.name]
    // A different address or token is a new connection: it starts fresh.
    const base: StoredConnection = known?.fingerprint === print
      ? known
      : { fingerprint: print, agents: mainAgentId ? [mainAgentId] : [], tools: [], leftOut: [], state: 'not_answering' }
    const report = await inspectConnection(entry, clientOptions())
    next.connections[entry.name] = report.state === 'connected'
      ? { ...base, state: 'connected', message: undefined, tools: report.tools, leftOut: report.leftOut, seenAt: new Date().toISOString() }
      : { ...base, state: report.state === 'refused' ? 'refused' : 'not_answering', message: report.message }
  }))

  // Read last: an agent made, and switched on, while the apps were being asked is one of them.
  const agents = await roster()
  // From here to the save nothing waits, so a switch can't change in between.
  for (const [name, stored] of Object.entries(next.connections)) {
    // A switch the operator changed while the apps were being asked is the newer word.
    const now = service.stored.connections[name]
    const chosen = now?.fingerprint === stored.fingerprint ? now.agents : stored.agents
    // An agent that is gone keeps no switch: one made later with its id starts without the tools.
    next.connections[name] = { ...stored, agents: agents ? chosen.filter((id) => agents.has(id)) : chosen }
  }
  saveConnectionsState(next)
  for (const name of new Set([...Object.keys(service.stored.connections), ...Object.keys(before.connections)])) {
    if (!next.connections[name]) registry.removeExecToolsBySource(connectionSource(name))
  }
  service.entries = new Map(file.usable.map((entry) => [entry.name, entry]))
  service.unusable = file.unusable
  service.stored = next
  for (const [name, stored] of Object.entries(next.connections)) registerTools(name, stored.tools)
  await syncSkills()
}

/**
 * Give each agent the skills of the connections it has on, and take back the rest. One at a time, each from the
 * switches as they stand when its turn comes: two at once would find each other holding the lock.
 */
function syncSkills(): Promise<void> {
  const run = service.syncing.then(syncSkillsOnce)
  service.syncing = run.catch(() => undefined)
  return run
}

async function syncSkillsOnce(): Promise<void> {
  if (!service.deps.skills) return
  const result = await syncConnectionSkills(Object.keys(service.stored.connections), isConnectionOnFor, service.deps.skills)
  service.skillsPending = result.done ? false : result.busy ? 'busy' : 'failed'
  if (!result.busy) service.skillNotes = result.notes
}

/**
 * Whether a skill change is still owed: `busy` because an install or sync held the lock (soon free), `failed`
 * because the runtime refused a write or a removal (tried again at the next recheck).
 */
export function connectionSkillsPending(): false | 'busy' | 'failed' {
  return service.skillsPending
}

export function retryConnectionSkills(): Promise<void> {
  return syncSkills()
}

/**
 * Read the connections file again, ask each app for its tools, and bring the
 * stored state and the offered tools in line. One at a time: a request made
 * while one runs is answered by one more run after it.
 */
export function refreshConnections(): Promise<void> {
  if (service.refreshing) {
    service.again = true
    return service.refreshing
  }
  const run = async (): Promise<void> => {
    do {
      service.again = false
      await refreshOnce()
    } while (service.again)
  }
  service.refreshing = run().finally(() => { service.refreshing = null })
  return service.refreshing
}

export function listConnections(): ConnectionView[] {
  return [
    ...Object.entries(service.stored.connections).map(([name, stored]): ConnectionView => ({
      name,
      url: service.entries.get(name)?.url,
      state: stored.state,
      ...(stored.message ? { message: stored.message } : {}),
      tools: stored.tools,
      leftOut: stored.leftOut,
      agents: stored.agents,
      ...(stored.seenAt ? { seenAt: stored.seenAt } : {}),
      skillNotes: service.skillNotes.filter((n) => n.connection === name).map(({ agentId, reason }) => ({ agentId, reason })),
    })),
    ...service.unusable.map((u): ConnectionView => ({ name: u.name, state: 'unusable', message: u.reason, tools: [], leftOut: [], agents: [], skillNotes: [] })),
  ]
}

export class UnknownConnectionError extends Error {}

/**
 * Turn a connection on or off for one agent. The switch and the tools change
 * at once, for the agent's next turn; the promise settles when its skill has
 * followed (or been left for the next look, when an install is running).
 */
export function setConnectionAgent(connection: string, agentId: string, on: boolean): Promise<void> {
  const stored = service.stored.connections[connection]
  if (!stored) throw new UnknownConnectionError(`No connection named ${connection}`)
  const agents = new Set(stored.agents)
  if (on) agents.add(agentId)
  else agents.delete(agentId)
  const next: ConnectionsState = {
    version: 1,
    connections: { ...service.stored.connections, [connection]: { ...stored, agents: [...agents].sort() } },
  }
  saveConnectionsState(next)
  service.stored = next
  return syncSkills()
}

/** For tests: forget everything held in memory. */
export function resetConnectionsForTests(): void {
  for (const name of Object.keys(service.stored.connections)) registry.removeExecToolsBySource(connectionSource(name))
  Object.assign(service, nothingKnown())
}
