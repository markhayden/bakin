/**
 * /api/connections: what Settings reads, and the operator's switch
 * (criteria 4, 5, 12, 14, 15).
 */
import { entryFor, removeConnections, removeHome, writeConnections } from '../integration/connections/home'
import { readFileSync } from 'fs'
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'

mock.module('../../src/core/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}))
mock.module('../../src/core/watcher', () => ({ start: () => {}, stop: () => {} }))
const agents = [
  { id: 'zed', name: 'Zed', role: 'Researcher' },
  { id: 'main', name: 'Basil', role: 'Main agent' },
  { id: 'helper', name: 'Helper' },
]
mock.module('../../src/core/app-services-store', () => ({
  maybeGetAppServices: () => ({ runtime: { agents: { list: async () => agents } } }),
  getAppServices: () => ({ runtime: { agents: { list: async () => agents } } }),
  setAppServices: () => {},
}))

import { OPERATOR_DECLARATION_HEADERS } from '../../packages/core/src/approvals/provenance'
import { handler, type ConnectionsResponse } from '../../packages/host/src/api/connections'
import { runAsAgentInvocation } from '../../src/core/agent-invocation'
import { startConnections, stopConnections } from '../../src/core/connections/runner'
import { resetConnectionsForTests } from '../../src/core/connections/service'
import { connectionsStatePath } from '../../src/core/connections/state'
import { getAllExecTools } from '../../src/core/exec-tools/registry'
import { nativeFetch, startFakeServer, type FakeServer } from '../integration/connections/fake-server'

let server: FakeServer
let changes = 0

function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const url = new URL(`http://bakin.test${path}`)
  return handler(new Request(url, {
    method,
    headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), url)
}
const read = async () => (await (await call('GET', '/api/connections')).json()) as ConnectionsResponse
const flip = (agentId: string, on: boolean, headers: Record<string, string> = OPERATOR_DECLARATION_HEADERS, name = 'fake') =>
  call('PUT', `/api/connections/${name}/agents`, { agentId, on }, headers)

beforeEach(async () => {
  server = startFakeServer({ tools: [{ name: 'echo' }, { name: 'bad.name' }] })
  writeConnections({ fake: entryFor(server), stdio: { type: 'stdio', command: 'x' } })
  await startConnections({ fetch: nativeFetch, mainAgentId: async () => 'main', onChange: () => { changes += 1 }, watchIntervalMs: 60_000 })
  changes = 0
})
afterEach(() => {
  stopConnections()
  resetConnectionsForTests()
  server.stop()
  removeConnections()
})
afterAll(removeHome)

describe('/api/connections', () => {
  test('GET lists each connection with its state, counts and switches, every agent main first, and never the token', async () => {
    const res = await call('GET', '/api/connections')
    const text = await res.text()
    const body = JSON.parse(text) as ConnectionsResponse
    expect(body.agents.map((a) => a.id)).toEqual(['main', 'helper', 'zed'])
    expect(body.agents[0]).toEqual({ id: 'main', name: 'Basil', role: 'Main agent', main: true })
    expect(body.connections.find((c) => c.name === 'fake')).toMatchObject({
      url: server.url,
      state: 'connected',
      toolCount: 1,
      leftOut: [{ name: 'bad.name' }],
      agents: ['main'],
      skillNotes: [],
    })
    expect(body.connections.find((c) => c.name === 'stdio')).toMatchObject({ state: 'unusable', toolCount: 0, agents: [] })
    expect(text).not.toContain(server.token)
    expect(text).not.toContain('inputSchema')
  })

  test('PUT turns one agent on and off, and tells open pages', async () => {
    const on = await flip('helper', true)
    expect(on.status).toBe(200)
    expect(((await on.json()) as ConnectionsResponse).connections.find((c) => c.name === 'fake')!.agents).toEqual(['helper', 'main'])
    expect(changes).toBe(1)
    expect((await read()).connections.find((c) => c.name === 'fake')!.agents).toEqual(['helper', 'main'])

    expect((await flip('main', false)).status).toBe(200)
    expect((await read()).connections.find((c) => c.name === 'fake')!.agents).toEqual(['helper'])
  })

  test('a caller that does not declare the operator, or names an agent, is refused and nothing changes', async () => {
    const before = readFileSync(connectionsStatePath(), 'utf-8')
    for (const headers of [{}, { 'X-Bakin-Agent-Context': 'helper' }, { ...OPERATOR_DECLARATION_HEADERS, 'X-Bakin-Agent-Context': 'helper' }] as Array<Record<string, string>>) {
      const res = await flip('helper', true, headers)
      expect(res.status).toBe(403)
    }
    expect(readFileSync(connectionsStatePath(), 'utf-8')).toBe(before)
    expect(changes).toBe(0)
  })

  test('from inside an agent\'s tool call it is refused, even declaring the operator', async () => {
    const before = readFileSync(connectionsStatePath(), 'utf-8')
    const res = await runAsAgentInvocation({ agentId: 'helper', tool: 'mcp__fake__echo' }, () => flip('helper', true))
    expect(res.status).toBe(403)
    expect(readFileSync(connectionsStatePath(), 'utf-8')).toBe(before)
  })

  test('an unknown connection or agent is a 404; a bad body is a 400', async () => {
    expect((await flip('helper', true, OPERATOR_DECLARATION_HEADERS, 'nope')).status).toBe(404)
    expect((await flip('nobody', true)).status).toBe(404)
    expect((await flip('helper', true, OPERATOR_DECLARATION_HEADERS, 'stdio')).status).toBe(404)
    expect((await call('PUT', '/api/connections/fake/agents', { agentId: 'helper' }, OPERATOR_DECLARATION_HEADERS)).status).toBe(400)
  })

  test('POST check looks again now', async () => {
    server.refuse = { status: 403, body: { message: 'Not signed in.' } }
    const res = await call('POST', '/api/connections/check')
    expect(((await res.json()) as ConnectionsResponse).connections.find((c) => c.name === 'fake')).toMatchObject({ state: 'refused', message: 'Not signed in.' })
    expect(changes).toBe(1)
  })

  test('a connection adds no tool of Bakin\'s own, so no tool can change a switch', () => {
    expect(getAllExecTools().map((t) => t.name).filter((n) => !n.startsWith('mcp__'))).toEqual([])
    expect(getAllExecTools().map((t) => t.name)).toEqual(['mcp__fake__echo'])
  })
})
