/**
 * A throwaway Bakin home for connection tests. Import this FIRST: it points
 * BAKIN_HOME at a temp folder before any app module reads it.
 */
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { randomUUID } from 'crypto'
import { mock } from 'bun:test'

/** Holds every home a test could reach: Bakin's, Pi's, OpenClaw's and HOME itself. */
export const testRoot = join(tmpdir(), `bakin-test-connections-${Date.now()}-${randomUUID()}`)
export const testHome = join(testRoot, 'bakin')
Object.assign(process.env, {
  HOME: testRoot,
  BAKIN_HOME: testHome,
  OPENCLAW_HOME: join(testRoot, 'openclaw'),
  PI_HOME: join(testRoot, 'pi'),
  PI_CODING_AGENT_DIR: join(testRoot, 'pi', 'agent'),
})
mkdirSync(testHome, { recursive: true })

const paths = () => ({
  home: testHome,
  audit: join(testHome, 'audit.jsonl'),
  agents: join(testHome, 'agents'),
  settings: join(testHome, 'settings.json'),
  logs: join(testHome, 'logs'),
  db: join(testHome, 'bakin.db'),
  bin: join(testHome, 'bin'),
  media: join(testHome, 'media'),
  cache: join(testHome, '.cache'),
})
mock.module('../../../src/core/content-dir', () => ({ getContentDir: () => testHome, getBakinPaths: paths }))
mock.module('../../../packages/core/src/content-dir', () => ({ getContentDir: () => testHome, getBakinPaths: paths }))
mock.module('@bakin/adapter-openclaw/home', () => ({
  getOpenClawHome: () => join(testRoot, 'openclaw'),
  getOpenClawPath: (...parts: string[]) => join(testHome, 'openclaw', ...parts),
  resetOpenClawHome: () => {},
}))

export const connectionsFolder = join(testHome, 'connections')
export const connectionsPath = join(connectionsFolder, 'mcp.json')

export function entryFor(server: { url: string; token: string }, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: 'http', url: server.url, headers: { Authorization: `Bearer ${server.token}` }, ...extra }
}

/** Write the connections file as a connecting app would. */
export function writeConnections(servers: Record<string, unknown>, mode = 0o600): void {
  mkdirSync(connectionsFolder, { recursive: true })
  writeFileSync(connectionsPath, JSON.stringify({ mcpServers: servers }, null, 2))
  chmodSync(connectionsPath, mode)
}

export function removeConnections(): void {
  rmSync(connectionsFolder, { recursive: true, force: true })
}

export function removeHome(): void {
  rmSync(testRoot, { recursive: true, force: true })
}
