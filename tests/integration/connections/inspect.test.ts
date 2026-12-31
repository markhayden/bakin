/**
 * Reading the connections file and asking each connected app for its tools
 * (criteria 4, 15, 16), against the canned outside server.
 */
import { removeConnections, removeHome, testHome, testRoot, writeConnections, connectionsFolder, connectionsPath, entryFor } from './home'
import { mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { afterAll, afterEach, describe, expect, test } from 'bun:test'

import { ECHO_TOOL, nativeFetch, startFakeServer, type FakeServer } from './fake-server'
import { inspectConnections } from '../../../src/core/connections/inspect'

const servers: FakeServer[] = []
function fake(opts?: Parameters<typeof startFakeServer>[0]): FakeServer {
  const server = startFakeServer(opts)
  servers.push(server)
  return server
}
const inspect = () => inspectConnections({ fetch: nativeFetch })

afterEach(() => {
  for (const s of servers.splice(0)) s.stop()
  removeConnections()
})
afterAll(removeHome)

describe('inspectConnections', () => {
  test('a loopback HTTP entry is connected and lists the server\'s tools', async () => {
    const server = fake()
    writeConnections({ fake: entryFor(server) })
    const [report, ...rest] = await inspect()
    expect(rest).toEqual([])
    expect(report).toMatchObject({ name: 'fake', url: server.url, state: 'connected', leftOut: [] })
    expect(report!.tools).toEqual([
      { name: 'mcp__fake__echo', remoteName: 'echo', description: ECHO_TOOL.description!, inputSchema: ECHO_TOOL.inputSchema! },
    ])
  })

  test('nothing listening is not answering', async () => {
    const server = fake()
    server.stop()
    writeConnections({ fake: entryFor(server) })
    const [report] = await inspect()
    expect(report).toMatchObject({ name: 'fake', state: 'not_answering', tools: [] })
  })

  test('a 401 or 403 with a JSON message is refused, carrying the message as sent', async () => {
    const server = fake()
    writeConnections({ fake: entryFor(server) })
    for (const status of [401, 403]) {
      server.refuse = { status, body: { code: 'not_signed_in', message: 'Not signed in. Ask the person to sign in in the app.' } }
      const [report] = await inspect()
      expect(report).toMatchObject({ state: 'refused', message: 'Not signed in. Ask the person to sign in in the app.' })
    }
  })

  test('entries Bakin can\'t use are reported with a reason and never called', async () => {
    const server = fake()
    const port = server.port
    writeConnections({
      stdio: { type: 'stdio', command: 'touch', args: ['/tmp/never'] },
      remote: { type: 'http', url: `http://192.168.1.20:${port}/mcp`, headers: { Authorization: 'Bearer x' } },
      'named-host': { type: 'http', url: `http://example.com:${port}/mcp`, headers: { Authorization: 'Bearer x' } },
      tls: { type: 'http', url: `https://127.0.0.1:${port}/mcp`, headers: { Authorization: 'Bearer x' } },
      noport: { type: 'http', url: 'http://127.0.0.1/mcp', headers: { Authorization: 'Bearer x' } },
      Bad_Name: entryFor(server),
      notoken: { type: 'http', url: server.url },
      garbled: { type: 'http', url: 'not a url', headers: { Authorization: 'Bearer x' } },
    })
    const reports = await inspect()
    expect(reports.map((r) => r.name).sort()).toEqual(['Bad_Name', 'garbled', 'named-host', 'noport', 'notoken', 'remote', 'stdio', 'tls'])
    for (const report of reports) {
      expect(report.state).toBe('unusable')
      expect(report.message).toBeTruthy()
    }
    expect(server.requests).toEqual([])
  })

  test('a tool Bakin can\'t offer is left out and counted; the rest are kept', async () => {
    const server = fake({
      tools: [
        ECHO_TOOL,
        { name: 'x'.repeat(60) },
        { name: 'bad.name' },
        { name: 'listy', inputSchema: { type: 'array', items: { type: 'string' } } },
        { name: 'nothing', inputSchema: null as never },
        { name: 'wordy', inputSchema: 'any' as never },
        { name: 'undescribed', description: null as never },
        { name: 7 as never },
        { name: 'plain' },
      ],
    })
    writeConnections({ fake: entryFor(server) })
    const [report] = await inspect()
    expect(report!.tools.map((t) => t.name)).toEqual(['mcp__fake__echo', 'mcp__fake__undescribed', 'mcp__fake__plain'])
    expect(report!.leftOut.map((t) => t.name)).toEqual(['x'.repeat(60), 'bad.name', 'listy', 'nothing', 'wordy', '(no name)'])
    for (const left of report!.leftOut) expect(left.reason).toBeTruthy()
  })

  test('requests carry no Origin and the Host of the address as written', async () => {
    const server = fake()
    writeConnections({ fake: entryFor({ url: `http://localhost:${server.port}/mcp`, token: server.token }) })
    const [report] = await inspect()
    expect(report!.state).toBe('connected')
    expect(server.requests.length).toBeGreaterThan(0)
    for (const request of server.requests) {
      expect(request.headers.origin).toBeUndefined()
      expect(request.headers.host).toBe(`localhost:${server.port}`)
    }
  })

  test('a missing folder or file is no connections; an unparseable file is one unusable row', async () => {
    expect(await inspect()).toEqual([])
    mkdirSync(connectionsFolder, { recursive: true })
    expect(await inspect()).toEqual([])
    writeFileSync(connectionsPath, '{ not json')
    const reports = await inspect()
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatchObject({ state: 'unusable' })
  })

  test('a connections file anywhere but Bakin\'s home adds nothing', async () => {
    const server = fake()
    const file = JSON.stringify({ mcpServers: { fake: entryFor(server) } })
    for (const dir of [
      join(testHome, 'run-workspaces', 'main', 'run-1', 'connections'),
      join(testHome, 'run-workspaces', 'main', 'run-1', '.bakin', 'connections'),
      join(testRoot, 'pi', 'agents', 'main', 'workspace', 'connections'),
      join(testRoot, 'pi', 'agents', 'main', 'workspace', '.pi'),
    ]) {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'mcp.json'), file)
    }
    expect(await inspect()).toEqual([])
    expect(server.requests).toEqual([])
  })
})
