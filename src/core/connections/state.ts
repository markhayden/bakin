import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { z } from 'zod'

import { getContentDir } from '../content-dir'
import { createLogger } from '../logger'
import { errorText } from './types'

const log = createLogger('connections')

const ToolSchema = z.object({
  name: z.string(),
  remoteName: z.string(),
  description: z.string(),
  inputSchema: z.record(z.string(), z.unknown()),
})

const StoredConnectionSchema = z.object({
  /** A hash of the address and token: a different one is a new connection. */
  fingerprint: z.string(),
  /** The agents this connection is on for. */
  agents: z.array(z.string()),
  /** The last tool list the app gave, kept so tools survive a restart while it is down. */
  tools: z.array(ToolSchema),
  leftOut: z.array(z.object({ name: z.string(), reason: z.string() })),
  state: z.enum(['connected', 'not_answering', 'refused']),
  message: z.string().optional(),
  /** When the app last gave its tool list. */
  seenAt: z.string().optional(),
})

const StateSchema = z.object({
  version: z.literal(1),
  connections: z.record(z.string(), StoredConnectionSchema),
})

export type StoredConnection = z.infer<typeof StoredConnectionSchema>
export type ConnectionsState = z.infer<typeof StateSchema>

/** Bakin's own record of connections. It is outside the connections folder, which Bakin never writes in. */
export function connectionsStatePath(): string {
  return join(getContentDir(), 'connections-state.json')
}

export function loadConnectionsState(): ConnectionsState {
  const path = connectionsStatePath()
  if (!existsSync(path)) return { version: 1, connections: {} }
  try {
    return StateSchema.parse(JSON.parse(readFileSync(path, 'utf-8')))
  } catch (err) {
    log.warn('Connections state was unreadable; starting fresh', { error: errorText(err) })
    return { version: 1, connections: {} }
  }
}

export function saveConnectionsState(state: ConnectionsState): void {
  const path = connectionsStatePath()
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 })
  renameSync(tmp, path)
}
