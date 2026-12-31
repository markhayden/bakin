import { chmodSync, existsSync, readFileSync, statSync } from 'fs'
import { join } from 'path'
import { z } from 'zod'

import { getContentDir } from '../content-dir'
import { createLogger } from '../logger'
import type { ConnectionEntry, UnusableConnection } from './types'

const log = createLogger('connections')

export const CONNECTION_NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost'])

export function connectionsDir(): string {
  return join(getContentDir(), 'connections')
}

export function connectionsFile(): string {
  return join(connectionsDir(), 'mcp.json')
}

export function connectionSkillDir(name: string): string {
  return join(connectionsDir(), 'skills', name)
}

const FileSchema = z.object({ mcpServers: z.record(z.string(), z.unknown()).default({}) })

const EntrySchema = z.object({
  type: z.string().optional(),
  url: z.string(),
  headers: z.record(z.string(), z.string()).default({}),
  app: z.string().optional(),
})

export interface ConnectionsFileRead {
  usable: ConnectionEntry[]
  unusable: UnusableConnection[]
  /** The file is there and can't be read: it says nothing about what is connected. */
  unreadable?: true
}

function readEntry(name: string, raw: unknown): ConnectionEntry | UnusableConnection {
  if (!CONNECTION_NAME_RE.test(name)) {
    return { name, reason: 'Its name must be lowercase letters, digits and hyphens, at most 32.' }
  }
  const parsed = EntrySchema.safeParse(raw)
  if (!parsed.success) return { name, reason: 'Its entry has no address Bakin can read.' }
  const entry = parsed.data
  if (entry.type !== undefined && entry.type !== 'http') {
    return { name, reason: `Bakin connects over HTTP only, and this one is "${entry.type}".` }
  }
  let url: URL
  try {
    url = new URL(entry.url)
  } catch {
    return { name, reason: 'Its address is not one Bakin can read.' }
  }
  if (url.protocol !== 'http:' || !LOOPBACK_HOSTS.has(url.hostname) || !url.port || url.username || url.password) {
    return { name, reason: 'Its address is not on this Mac. Bakin connects only to http://127.0.0.1 or http://localhost with a port.' }
  }
  const header = Object.entries(entry.headers).find(([key]) => key.toLowerCase() === 'authorization')?.[1]
  const token = header?.match(/^Bearer\s+(\S+)$/)?.[1]
  if (!token) return { name, reason: 'Its entry has no bearer token.' }
  return { name, url: url.toString(), token, ...(entry.app ? { app: entry.app } : {}) }
}

/** Make the file readable by its owner only, leaving its bytes alone. */
function tighten(path: string): void {
  try {
    if ((statSync(path).mode & 0o077) !== 0) chmodSync(path, 0o600)
  } catch (err) {
    log.warn('Could not tighten the connections file', { error: err instanceof Error ? err.message : String(err) })
  }
}

/**
 * Read the connections file in Bakin's home. Only that one file counts: a
 * file of the same shape anywhere else (an agent's workspace, say) is never
 * looked at. A missing file or folder is no connections.
 */
export function readConnectionsFile(): ConnectionsFileRead {
  const path = connectionsFile()
  if (!existsSync(path)) return { usable: [], unusable: [] }
  tighten(path)
  let servers: Record<string, unknown>
  try {
    servers = FileSchema.parse(JSON.parse(readFileSync(path, 'utf-8'))).mcpServers
  } catch {
    return { usable: [], unusable: [{ name: 'mcp.json', reason: 'The connections file is not one Bakin can read.' }], unreadable: true }
  }
  const usable: ConnectionEntry[] = []
  const unusable: UnusableConnection[] = []
  for (const [name, raw] of Object.entries(servers)) {
    const entry = readEntry(name, raw)
    if ('reason' in entry) unusable.push(entry)
    else usable.push(entry)
  }
  return { usable, unusable }
}
