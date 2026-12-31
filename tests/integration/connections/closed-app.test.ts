/**
 * When the app is closed Bakin opens it; when it refuses, the agent is told
 * why; a call that may have arrived is never sent twice (criteria 10, 11).
 * The opener is a stand-in: no real app is started.
 */
import { entryFor, removeConnections, removeHome, testHome, testRoot, writeConnections } from './home'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { afterAll, afterEach, describe, expect, mock, test } from 'bun:test'

mock.module('../../../src/core/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}))
mock.module('../../../src/core/watcher', () => ({ start: () => {}, stop: () => {} }))

import { createRuntimeExecToolProvider } from '../../../src/core/exec-tools/provider'
import { startConnections, stopConnections } from '../../../src/core/connections/runner'
import { listConnections, resetConnectionsForTests } from '../../../src/core/connections/service'
import { settleFor } from '../../helpers/wait'
import { NativeResponse, nativeFetch, startFakeServer, type FakeServer } from './fake-server'

const servers: FakeServer[] = []
const opened: string[] = []
let onOpen: () => void = () => {}
const provider = createRuntimeExecToolProvider()
const appPath = join(testRoot, 'Fake.app')
mkdirSync(appPath, { recursive: true })

function fake(opts?: Parameters<typeof startFakeServer>[0]): FakeServer {
  const server = startFakeServer(opts)
  servers.push(server)
  return server
}
const start = (recheckIntervalMs = 60_000) => startConnections({
  fetch: nativeFetch,
  mainAgentId: async () => 'main',
  openApp: (path) => { opened.push(path); onOpen() },
  openWaitMs: 1_500,
  watchIntervalMs: 25,
  recheckIntervalMs,
})
const call = () => provider.invoke('mcp__fake__echo', { text: 'marigold' }, 'main')

/** A connection Bakin has seen answering, whose server has since stopped. Returns how to bring it back. */
async function closedApp(extra: Record<string, unknown>) {
  const first = fake()
  const { port, token } = first
  writeConnections({ fake: entryFor(first, extra) })
  await start()
  first.stop()
  return { port, token, reopen: () => fake({ port, token }) }
}

afterEach(() => {
  stopConnections()
  resetConnectionsForTests()
  for (const s of servers.splice(0)) s.stop()
  removeConnections()
  opened.length = 0
  onOpen = () => {}
})
afterAll(removeHome)

describe('a connected app that is closed or refusing', () => {
  test('nothing listening and an app named: it is opened once, and the call is sent exactly once', async () => {
    const app = await closedApp({ app: appPath })
    let reopened: FakeServer | undefined
    onOpen = () => { reopened = app.reopen() }

    const result = await call()
    expect(result.ok).toBe(true)
    expect(result.text).toContain('marigold')
    expect(opened).toEqual([appPath])
    expect(reopened!.calls).toEqual([{ name: 'echo', args: { text: 'marigold' } }])
  })

  test('still nothing after the wait: a plain error, and a second call within a minute does not open it again', async () => {
    await closedApp({ app: appPath })
    const first = await call()
    expect(first.ok).toBe(false)
    expect(first.text).toContain('isn\'t answering')
    expect(opened).toEqual([appPath])

    const second = await call()
    expect(second.ok).toBe(false)
    expect(opened).toEqual([appPath])
  })

  test('an app path that is relative, not a .app folder, or missing is never opened; nor is a connection without one', async () => {
    const file = join(testRoot, 'not-a-folder.app')
    writeFileSync(file, '')
    mkdirSync(join(testRoot, 'Plain'), { recursive: true })
    for (const extra of [{ app: 'Fake.app' }, { app: join(testRoot, 'Plain') }, { app: join(testRoot, 'Missing.app') }, { app: file }, { app: '/bin/sh' }, {}]) {
      await closedApp(extra)
      const result = await call()
      expect(result.ok).toBe(false)
      expect(result.text).toContain('isn\'t answering')
      stopConnections()
      resetConnectionsForTests()
      removeConnections()
    }
    expect(opened).toEqual([])
  })

  test('a refusal comes back with the server\'s own message, and nothing is opened', async () => {
    const server = fake()
    writeConnections({ fake: entryFor(server, { app: appPath }) })
    await start()
    server.refuse = { status: 403, body: { code: 'someone_else', message: 'Someone else is signed in to this app.' } }

    const result = await call()
    expect(result.ok).toBe(false)
    expect(result.text).toContain('Someone else is signed in to this app.')
    expect(opened).toEqual([])
    expect(server.calls).toEqual([])
  })

  test('a call the server accepted and then dropped is reported, never sent again', async () => {
    const server = fake()
    writeConnections({ fake: entryFor(server, { app: appPath }) })
    await start()
    // The headers go out, then the connection ends before any answer does.
    server.onCall = () => new NativeResponse(
      (async function* () { yield new TextEncoder().encode('{"jsonrpc"'); throw new Error('dropped') })() as unknown as BodyInit,
      { headers: { 'Content-Type': 'application/json' } },
    )

    const result = await call()
    expect(result.ok).toBe(false)
    expect(server.calls).toHaveLength(1)
    expect(opened).toEqual([])
  })

  test('a redirect is not followed: one request, and an error', async () => {
    const elsewhere = fake()
    const server = fake()
    writeConnections({ fake: entryFor(server, { app: appPath }) })
    await start()
    server.onCall = () => new NativeResponse(null, { status: 307, headers: { Location: elsewhere.url } })

    const result = await call()
    expect(result.ok).toBe(false)
    expect(server.calls).toHaveLength(1)
    expect(elsewhere.requests).toEqual([])
  })

  test('after a restart with the server down, the agent is still offered the last-seen tools', async () => {
    await closedApp({ app: appPath })
    stopConnections()
    resetConnectionsForTests()
    expect(provider.list('main').filter((t) => t.name.startsWith('mcp__'))).toEqual([])

    await start()
    expect(listConnections()[0]).toMatchObject({ name: 'fake', state: 'not_answering' })
    expect(provider.list('main').map((t) => t.name)).toContain('mcp__fake__echo')
  })

  test('starting, and every timed re-read, with nothing listening never opens the app', async () => {
    await closedApp({ app: appPath })
    stopConnections()
    resetConnectionsForTests()
    await start(30)
    await settleFor(300, 'several timed re-reads pass with the app closed; none may open it')
    expect(opened).toEqual([])
  })

  test('none of this raises a Health incident: only the tool\'s own audit rows exist', async () => {
    await closedApp({ app: appPath })
    await call()
    const events = readFileSync(join(testHome, 'audit.jsonl'), 'utf-8').trim().split('\n').map((line) => (JSON.parse(line) as { event: string }).event)
    expect(events.filter((event) => !event.startsWith('exec.mcp__fake__'))).toEqual([])
    expect(existsSync(join(testHome, 'health'))).toBe(false)
  })
})
