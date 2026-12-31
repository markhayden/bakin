/**
 * A connected app's tools over Bakin's own MCP server, the way an OpenClaw
 * agent reaches them (criteria 7, 13).
 */
import { entryFor, removeHome, writeConnections } from './home'
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'

mock.module('../../../src/core/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}))
mock.module('../../../src/core/watcher', () => ({
  watch: mock(), watchFiles: mock(), registerWatchPattern: mock(), start: mock(), stop: mock(),
  registerSyncHook: mock(() => () => {}), registerUnlinkHook: mock(() => () => {}),
}))

type Policy = { kind: 'unrestricted' } | { kind: 'deny-all'; reason: string } | { kind: 'allowlist'; patterns: string[] }
const policies = new Map<string, Policy>()
mock.module('../../../src/core/mcp-tool-policy', () => ({
  resolveMcpToolPolicy: (agentId: string) => policies.get(agentId) ?? { kind: 'unrestricted', reason: 'unmanaged-agent' },
  isToolAllowedByPolicy: (policy: Policy, name: string) =>
    policy.kind === 'unrestricted' || (policy.kind === 'allowlist' && policy.patterns.includes(name)),
  describeMcpToolDenial: (policy: Policy) => (policy.kind === 'deny-all' ? policy.reason : 'tool is not in agent package allowedTools policy'),
}))

import { registerTools } from '../../../src/core/mcp-server'
import { configureConnections, refreshConnections, resetConnectionsForTests, setConnectionAgent } from '../../../src/core/connections/service'
import { nativeFetch, startFakeServer, type FakeServer } from './fake-server'

let server: FakeServer
const clients: Client[] = []

/** One agent's session on Bakin's MCP server, as the server builds it when the session starts. */
async function session(agentId: string, verified: boolean) {
  const mcp = new McpServer({ name: 'bakin-test', version: '0.0.0' })
  registerTools(mcp, () => agentId, verified)
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await mcp.connect(serverSide)
  const client = new Client({ name: 'agent', version: '0.0.0' })
  await client.connect(clientSide)
  clients.push(client)
  return {
    names: async () => (await client.listTools()).tools.map((t) => t.name).filter((n) => n.startsWith('mcp__')),
    call: async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args })
      const first = (result.content as Array<{ type: string; text?: string }>)[0]
      return { isError: result.isError === true, text: first?.text ?? '' }
    },
  }
}

beforeEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => undefined)
  policies.clear()
  resetConnectionsForTests()
  server?.stop()
  server = startFakeServer()
  server.token = `token-${Math.random().toString(36).slice(2)}`
  configureConnections({ fetch: nativeFetch, mainAgentId: async () => 'main' })
  writeConnections({ fake: entryFor(server) })
  await refreshConnections()
})

afterAll(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => undefined)
  server?.stop()
  removeHome()
})

describe('a connected app over Bakin\'s MCP server', () => {
  test('a verified agent with the switch on is listed the tools and a call reaches the server once', async () => {
    const main = await session('main', true)
    expect(await main.names()).toEqual(['mcp__fake__echo'])
    const result = await main.call('mcp__fake__echo', { text: 'marigold' })
    expect(result.isError).toBe(false)
    expect(result.text).toContain('marigold')
    expect(server.calls).toEqual([{ name: 'echo', args: { text: 'marigold' } }])
  })

  test('an agent with the switch off is listed none, and a forged call is refused', async () => {
    const helper = await session('helper', true)
    expect(await helper.names()).toEqual([])
    const result = await helper.call('mcp__fake__echo', { text: 'x' })
    expect(result.isError).toBe(true)
    expect(result.text).toContain('not turned on for this agent')
    expect(server.calls).toEqual([])
  })

  test('an unverified caller naming an agent with the switch on is listed nothing of the app\'s, is refused, and the server is not called', async () => {
    const forged = await session('main', false)
    expect(await forged.names()).toEqual([])
    const result = await forged.call('mcp__fake__echo', { text: 'x' })
    expect(result.isError).toBe(true)
    expect(server.calls).toEqual([])
  })

  test('an open session keeps its list when switched off, and its next call is refused', async () => {
    const main = await session('main', true)
    setConnectionAgent('fake', 'main', false)
    expect(await main.names()).toEqual(['mcp__fake__echo'])
    const result = await main.call('mcp__fake__echo', { text: 'x' })
    expect(result.isError).toBe(true)
    expect(server.calls).toEqual([])
  })

  test('switching on needs a new session', async () => {
    const helper = await session('helper', true)
    setConnectionAgent('fake', 'helper', true)
    expect(await helper.names()).toEqual([])
    expect((await helper.call('mcp__fake__echo', { text: 'x' })).isError).toBe(true)
    expect(await (await session('helper', true)).names()).toEqual(['mcp__fake__echo'])
  })

  test('a deny-all package wins over the switch', async () => {
    policies.set('main', { kind: 'deny-all', reason: 'agent package manifest is missing' })
    const main = await session('main', true)
    expect(await main.names()).toEqual([])
    expect((await main.call('mcp__fake__echo', { text: 'x' })).isError).toBe(true)
    expect(server.calls).toEqual([])
  })

  test('a package\'s tool-name allowlist does not hide a connection that is on, and still limits Bakin\'s own tools', async () => {
    policies.set('main', { kind: 'allowlist', patterns: ['bakin_exec_tasks_get'] })
    const mcp = new McpServer({ name: 'bakin-test', version: '0.0.0' })
    registerTools(mcp, () => 'main', true)
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await mcp.connect(serverSide)
    const client = new Client({ name: 'agent', version: '0.0.0' })
    await client.connect(clientSide)
    clients.push(client)
    const names = (await client.listTools()).tools.map((t) => t.name)
    expect(names).toContain('mcp__fake__echo')
    expect(names.filter((n) => !n.startsWith('mcp__') && n !== 'bakin_exec_tasks_get')).toEqual([])
    const result = await client.callTool({ name: 'mcp__fake__echo', arguments: { text: 'ok' } })
    expect(result.isError).not.toBe(true)
    expect(server.calls).toHaveLength(1)
  })
})
