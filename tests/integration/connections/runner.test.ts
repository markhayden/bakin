/**
 * The running service: it notices the connections folder changing, stays
 * current, and never lets the token out (criteria 3, 9, 11, 12, 14).
 */
import { connectionsFolder, connectionsPath, entryFor, removeConnections, removeHome, testHome, writeConnections } from './home'
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'fs'
import { join } from 'path'
import { afterAll, afterEach, describe, expect, mock, test } from 'bun:test'

const logged: unknown[] = []
const capture = (...args: unknown[]) => { logged.push(args) }
mock.module('../../../src/core/logger', () => ({
  createLogger: () => ({ info: capture, warn: capture, error: capture, debug: capture }),
}))
mock.module('../../../src/core/watcher', () => ({ start: () => {}, stop: () => {} }))

import { createRuntimeExecToolProvider } from '../../../src/core/exec-tools/provider'
import { getAllExecTools } from '../../../src/core/exec-tools/registry'
import { refreshConnectionsNow, startConnections, stopConnections } from '../../../src/core/connections/runner'
import { listConnections, resetConnectionsForTests, setConnectionAgent } from '../../../src/core/connections/service'
import { connectionsStatePath } from '../../../src/core/connections/state'
import { settleFor, waitUntil } from '../../helpers/wait'
import { ECHO_TOOL, nativeFetch, startFakeServer, type FakeServer } from './fake-server'

const servers: FakeServer[] = []
let changes = 0
function fake(opts?: Parameters<typeof startFakeServer>[0]): FakeServer {
  const server = startFakeServer(opts)
  servers.push(server)
  return server
}
const start = (recheckIntervalMs = 60_000) => startConnections({
  fetch: nativeFetch,
  mainAgentId: async () => 'main',
  onChange: () => { changes += 1 },
  watchIntervalMs: 25,
  recheckIntervalMs,
})
const row = (name = 'fake') => listConnections().find((c) => c.name === name)
const offered = () => getAllExecTools().filter((t) => t.source?.startsWith('connection:')).map((t) => t.name).sort()
/** Every file in the connections folder, with its bytes: Bakin must leave them as they are. */
function folderListing(): string {
  const out: string[] = []
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) walk(path)
      else out.push(`${path}:${readFileSync(path, 'utf-8')}`)
    }
  }
  if (existsSync(connectionsFolder)) walk(connectionsFolder)
  return out.join('\n')
}

afterEach(() => {
  stopConnections()
  resetConnectionsForTests()
  for (const s of servers.splice(0)) s.stop()
  removeConnections()
  changes = 0
})
afterAll(removeHome)

describe('the running connection service', () => {
  test('a connection written while it runs is connected, and its server called, within 5 seconds', async () => {
    await start()
    expect(listConnections()).toEqual([])
    const server = fake()
    writeConnections({ fake: entryFor(server) })
    const before = folderListing()

    await waitUntil(() => row()?.state === 'connected', { label: 'the new connection to read connected', timeoutMs: 5_000 })
    expect(server.requests.some((r) => r.rpc === 'tools/list')).toBe(true)
    expect(row()!.agents).toEqual(['main'])
    expect(offered()).toEqual(['mcp__fake__echo'])
    expect(changes).toBeGreaterThan(0)
    expect(folderListing()).toBe(before)
  })

  test('removing the entry removes the row, the tools and the switches; adding it again starts with only main on', async () => {
    const server = fake()
    writeConnections({ fake: entryFor(server) })
    await start()
    setConnectionAgent('fake', 'helper', true)
    expect(row()!.agents).toEqual(['helper', 'main'])

    writeConnections({})
    await waitUntil(() => row() === undefined, { label: 'the row to leave', timeoutMs: 5_000 })
    expect(offered()).toEqual([])
    expect(readFileSync(connectionsStatePath(), 'utf-8')).not.toContain('helper')

    writeConnections({ fake: entryFor(server) })
    await waitUntil(() => row()?.state === 'connected', { label: 'the row to return', timeoutMs: 5_000 })
    expect(row()!.agents).toEqual(['main'])
  })

  test('the folder removed and made again: the row leaves, then returns', async () => {
    const server = fake()
    writeConnections({ fake: entryFor(server) })
    await start()
    expect(row()?.state).toBe('connected')

    removeConnections()
    await waitUntil(() => row() === undefined, { label: 'the row to leave with the folder', timeoutMs: 5_000 })
    writeConnections({ fake: entryFor(server) })
    await waitUntil(() => row()?.state === 'connected', { label: 'the row to return with the folder', timeoutMs: 5_000 })
  })

  test('a different token found at start is a new connection: switches reset to main only', async () => {
    const server = fake()
    writeConnections({ fake: entryFor(server) })
    await start()
    setConnectionAgent('fake', 'helper', true)
    stopConnections()
    resetConnectionsForTests()

    server.token = 'another-token-do-not-log'
    writeConnections({ fake: entryFor(server) })
    await start()
    expect(row()).toMatchObject({ state: 'connected', agents: ['main'] })
  })

  test('the same connection found at start keeps its switches', async () => {
    const server = fake()
    writeConnections({ fake: entryFor(server) })
    await start()
    setConnectionAgent('fake', 'helper', true)
    stopConnections()
    resetConnectionsForTests()

    await start()
    expect(row()!.agents).toEqual(['helper', 'main'])
  })

  test('a changed tool list is picked up within one re-read', async () => {
    const server = fake()
    writeConnections({ fake: entryFor(server) })
    await start(40)
    expect(offered()).toEqual(['mcp__fake__echo'])

    server.tools = [ECHO_TOOL, { name: 'added' }]
    await waitUntil(() => offered().includes('mcp__fake__added'), { label: 'the new tool to be offered', timeoutMs: 5_000 })
    server.tools = [{ name: 'added' }]
    await waitUntil(() => !offered().includes('mcp__fake__echo'), { label: 'the removed tool to go', timeoutMs: 5_000 })
    expect(createRuntimeExecToolProvider().list('main').map((t) => t.name)).toContain('mcp__fake__added')
  })

  test('a server that refuses and then answers again: refused with its message, then connected, tools kept throughout', async () => {
    const server = fake()
    writeConnections({ fake: entryFor(server) })
    await start(40)
    changes = 0

    server.refuse = { status: 403, body: { code: 'not_signed_in', message: 'Not signed in.' } }
    await waitUntil(() => row()?.state === 'refused', { label: 'the row to read refused', timeoutMs: 5_000 })
    expect(row()).toMatchObject({ message: 'Not signed in.' })
    expect(offered()).toEqual(['mcp__fake__echo'])

    server.refuse = null
    await waitUntil(() => row()?.state === 'connected', { label: 'the row to read connected again', timeoutMs: 5_000 })
    expect(row()!.message).toBeUndefined()
    expect(changes).toBeGreaterThanOrEqual(2)
  })

  test('a server that stops and comes back on the same port: not answering, then connected', async () => {
    const server = fake()
    const { port, token } = server
    writeConnections({ fake: entryFor(server) })
    await start(40)

    server.stop()
    await waitUntil(() => row()?.state === 'not_answering', { label: 'the row to read not answering', timeoutMs: 5_000 })
    expect(offered()).toEqual(['mcp__fake__echo'])

    fake({ port, token })
    await waitUntil(() => row()?.state === 'connected', { label: 'the row to read connected again', timeoutMs: 5_000 })
  })

  test('a switch changed while an app is being asked stays as the operator left it', async () => {
    const server = fake()
    writeConnections({ fake: entryFor(server) })
    await start()
    setConnectionAgent('fake', 'helper', true)
    let release: () => void = () => {}
    server.holdList = new Promise<void>((resolve) => { release = resolve })
    const lists = () => server.requests.filter((r) => r.rpc === 'tools/list').length
    const before = lists()
    const refresh = refreshConnectionsNow()
    await waitUntil(() => lists() > before, { label: 'the refresh to be waiting on the app' })
    setConnectionAgent('fake', 'helper', false)
    setConnectionAgent('fake', 'main', false)
    release()
    server.holdList = null
    await refresh
    expect(row()!.agents).toEqual([])
    expect(JSON.parse(readFileSync(connectionsStatePath(), 'utf-8')).connections.fake.agents).toEqual([])
  })

  test('a connections file that stops being readable keeps every switch and tool until it reads again', async () => {
    const server = fake()
    writeConnections({ fake: entryFor(server) })
    await start()
    setConnectionAgent('fake', 'helper', true)
    writeFileSync(connectionsPath, '{ "mcpServers": ')
    await waitUntil(() => row('mcp.json')?.state === 'unusable', { label: 'the unreadable file to be reported' })
    expect(row()!.agents).toEqual(['helper', 'main'])
    expect(offered()).toEqual(['mcp__fake__echo'])
    writeConnections({ fake: entryFor(server) })
    await waitUntil(() => row('mcp.json') === undefined, { label: 'the file to read again' })
    expect(row()!.agents).toEqual(['helper', 'main'])
  })

  test('what was known last time is offered at start before the app has answered', async () => {
    const server = fake()
    writeConnections({ fake: entryFor(server) })
    await start()
    setConnectionAgent('fake', 'helper', true)
    stopConnections()
    resetConnectionsForTests()
    expect(offered()).toEqual([])

    let release: () => void = () => {}
    server.holdList = new Promise<void>((resolve) => { release = resolve })
    const starting = start()
    await waitUntil(() => offered().length > 0, { label: 'the kept tools to be offered while the app is still being asked' })
    expect(createRuntimeExecToolProvider().list('helper').some((t) => t.name === 'mcp__fake__echo')).toBe(true)
    release()
    server.holdList = null
    await starting
    expect(row()!.agents).toEqual(['helper', 'main'])
  })

  test('an agent that is gone keeps no switch, so one made later with its id starts without the tools', async () => {
    const server = fake()
    writeConnections({ fake: entryFor(server) })
    let agents = ['main', 'helper']
    await startConnections({
      fetch: nativeFetch,
      mainAgentId: async () => 'main',
      skills: {
        skills: () => ({ list: async () => [], get: async () => null, write: async () => {}, remove: async () => {} }) as never,
        agentIds: async () => agents,
      },
      watchIntervalMs: 25,
    })
    await setConnectionAgent('fake', 'helper', true)
    agents = ['main']
    await refreshConnectionsNow()
    expect(row()!.agents).toEqual(['main'])
    agents = ['main', 'helper']
    await refreshConnectionsNow()
    expect(createRuntimeExecToolProvider().list('helper').some((t) => t.name === 'mcp__fake__echo')).toBe(false)
  })

  test('a change read by a slow refresh is read once, however many looks pass meanwhile', async () => {
    const server = fake()
    await start()
    let release: () => void = () => {}
    server.holdList = new Promise<void>((resolve) => { release = resolve })
    writeConnections({ fake: entryFor(server) })
    const lists = () => server.requests.filter((r) => r.rpc === 'tools/list').length
    await waitUntil(() => lists() === 1, { label: 'the refresh to be waiting on the app' })
    await settleFor(200, 'several 25 ms looks pass while the app is slow; none may ask it again')
    release()
    server.holdList = null
    await waitUntil(() => row()?.state === 'connected', { label: 'the slow refresh to finish' })
    await settleFor(150, 'no further refresh is owed once the change has been read')
    expect(lists()).toBe(1)
  })

  test('a group-readable file is owner-only after it is read, with its bytes unchanged', async () => {
    const server = fake()
    writeConnections({ fake: entryFor(server) }, 0o644)
    const bytes = readFileSync(connectionsPath, 'utf-8')
    await start()
    expect(statSync(connectionsPath).mode & 0o777).toBe(0o600)
    expect(readFileSync(connectionsPath, 'utf-8')).toBe(bytes)
  })

  test('the token is in no log line, audit row, state file or report', async () => {
    const server = fake()
    writeConnections({ fake: entryFor(server) })
    await start(40)
    const provider = createRuntimeExecToolProvider()
    await provider.invoke('mcp__fake__echo', { text: 'x' }, 'main')
    server.refuse = { status: 403, body: { message: 'No.' } }
    await provider.invoke('mcp__fake__echo', { text: 'x' }, 'main')
    server.stop()
    const failed = await provider.invoke('mcp__fake__echo', { text: 'x' }, 'main')
    await waitUntil(() => row()?.state === 'not_answering', { label: 'the failed call to be noticed', timeoutMs: 5_000 })

    const everything = [
      JSON.stringify(logged, (_k, v) => (v instanceof Error ? `${v.message}\n${v.stack}` : v)),
      readFileSync(join(testHome, 'audit.jsonl'), 'utf-8'),
      readFileSync(connectionsStatePath(), 'utf-8'),
      JSON.stringify(listConnections()),
      failed.text,
    ].join('\n')
    expect(everything).toContain('mcp__fake__echo')
    expect(everything).not.toContain(server.token)
  })
})
