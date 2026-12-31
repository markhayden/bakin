/**
 * A real Pi session, on the fake model provider, offered and calling a
 * connected app's tools through Bakin's own exec-tool provider (criteria 5,
 * 6, 7).
 */
import { entryFor, removeHome, testHome, testRoot, writeConnections } from './home'
import { existsSync, mkdirSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'fs'
import { join } from 'path'
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'

import { sealEnvironment } from '../pi/sealed-env'

const { remoteRequests, restore } = sealEnvironment(testRoot)

mock.module('../../../src/core/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}))
mock.module('../../../src/core/watcher', () => ({ start: () => {}, stop: () => {} }))

// What each agent's package allows, set per test.
type Policy = { kind: 'unrestricted' } | { kind: 'deny-all'; reason: string } | { kind: 'allowlist'; patterns: string[] }
const policies = new Map<string, Policy>()
mock.module('../../../src/core/mcp-tool-policy', () => ({
  resolveMcpToolPolicy: (agentId: string) => policies.get(agentId) ?? { kind: 'unrestricted', reason: 'unmanaged-agent' },
  isToolAllowedByPolicy: () => true,
  describeMcpToolDenial: () => '',
}))

import { createPiRuntimeAdapter } from '../../../packages/adapter-pi/src/index'
import { resetPiHome } from '../../../packages/adapter-pi/src/home'
import { resetModelRegistry } from '../../../packages/adapter-pi/src/models'
import { createRuntimeExecToolProvider } from '../../../src/core/exec-tools/provider'
import { getAllExecTools, getToolContext } from '../../../src/core/exec-tools/registry'
import { configureConnections, refreshConnections, resetConnectionsForTests, setConnectionAgent } from '../../../src/core/connections/service'
import { connectionResultsDir } from '../../../src/core/connections/results'
import { getUsageFeed } from '../../../src/core/usage'
import { startFakeProvider, type FakeProvider, type FakeTurnScript } from '../pi/fake-provider'
import { ECHO_TOOL, nativeFetch, startFakeServer, type FakeServer } from './fake-server'

const agentDir = join(testRoot, 'pi', 'agent')
const adapter = createPiRuntimeAdapter()
const execTools = createRuntimeExecToolProvider()
let provider: FakeProvider | undefined
let server: FakeServer

function seedProvider(scripts: FakeTurnScript[]): FakeProvider {
  provider?.stop()
  provider = startFakeProvider(scripts)
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({
    providers: {
      fakeai: {
        name: 'F', baseUrl: provider.url, api: 'openai-completions',
        models: [{ id: 'fake-model', name: 'FM', input: ['text'], reasoning: false, contextWindow: 100000, maxTokens: 8000, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }],
      },
    },
  }))
  resetModelRegistry()
  return provider
}

/** The tool names the model was offered on a request. */
function offered(request: Record<string, unknown>): string[] {
  return ((request.tools ?? []) as Array<{ function?: { name?: string } }>).map((t) => String(t.function?.name))
}
function offeredTool(request: Record<string, unknown>, name: string) {
  return ((request.tools ?? []) as Array<{ function?: { name?: string; description?: string; parameters?: Record<string, unknown> } }>)
    .find((t) => t.function?.name === name)?.function
}
/** The text of the tool results the model was sent back. */
function toolResults(request: Record<string, unknown>): string {
  return JSON.stringify(((request.messages ?? []) as Array<{ role?: string }>).filter((m) => m.role === 'tool'))
}

beforeAll(async () => {
  resetPiHome()
  mkdirSync(agentDir, { recursive: true })
  writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({ fakeai: { type: 'api_key', key: 'k' } }))
  await adapter.initialize({
    contentDir: testHome,
    execTools,
    settings: { retry: { enabled: false, provider: { maxRetries: 0 } } },
  })
  await adapter.provisionToolAccess()
  await adapter.agents.update('main', { model: 'fakeai/fake-model' })
  await adapter.agents.create({ id: 'helper', name: 'Helper', model: 'fakeai/fake-model' })
})

beforeEach(async () => {
  policies.clear()
  resetConnectionsForTests()
  server?.stop()
  server = startFakeServer({
    tools: [
      ECHO_TOOL,
      { name: 'picture', result: () => ({ content: [{ type: 'image', data: Buffer.from('PNGBYTES').toString('base64'), mimeType: 'image/png' }] }) },
      { name: 'mixed', result: () => ({ content: [{ type: 'text', text: 'the words' }, { type: 'audio', data: 'AAAA', mimeType: 'audio/wav' }] }) },
    ],
  })
  // A different token each time, so each test meets a new connection.
  server.token = `token-${Math.random().toString(36).slice(2)}`
  configureConnections({ fetch: nativeFetch, mainAgentId: async () => 'main' })
  writeConnections({ fake: entryFor(server) })
  await refreshConnections()
})

afterAll(() => {
  provider?.stop()
  server?.stop()
  restore()
  expect(remoteRequests).toEqual([])
  removeHome()
})

describe('a Pi agent and a connected app', () => {
  test('the main agent is offered the tool as the server describes it, calls it, and gets its text', async () => {
    const fake = seedProvider([
      { steps: [{ toolCall: { name: 'mcp__fake__echo', args: { text: 'marigold' } } }] },
      { steps: [{ text: 'done' }] },
    ])
    const result = await adapter.messaging.send({ agentId: 'main', content: 'say it back' })

    expect(result.content).toBe('done')
    const tool = offeredTool(fake.requests[0]!, 'mcp__fake__echo')
    expect(tool?.description).toBe(ECHO_TOOL.description)
    expect(tool?.parameters).toMatchObject({ type: 'object', required: ['text'], properties: { text: { type: 'string' } } })
    expect(server.calls).toEqual([{ name: 'echo', args: { text: 'marigold' } }])
    expect(toolResults(fake.requests[1]!)).toContain('marigold')
  })

  test('another agent is offered none until its switch is on, and is from its next session', async () => {
    const first = seedProvider([{ steps: [{ text: 'hi' }] }])
    await adapter.messaging.send({ agentId: 'helper', content: 'hello' })
    expect(offered(first.requests[0]!).filter((n) => n.startsWith('mcp__'))).toEqual([])

    setConnectionAgent('fake', 'helper', true)
    const second = seedProvider([{ steps: [{ text: 'hi' }] }])
    await adapter.messaging.send({ agentId: 'helper', content: 'hello again' })
    expect(offered(second.requests[0]!)).toContain('mcp__fake__echo')

    setConnectionAgent('fake', 'helper', false)
    const third = seedProvider([{ steps: [{ text: 'hi' }] }])
    await adapter.messaging.send({ agentId: 'helper', content: 'and again' })
    expect(offered(third.requests[0]!).filter((n) => n.startsWith('mcp__'))).toEqual([])
  })

  test('a call from an agent whose switch is off is refused without reaching the server', async () => {
    const result = await execTools.invoke('mcp__fake__echo', { text: 'x' }, 'helper')
    expect(result.ok).toBe(false)
    expect(result.text).toContain('not turned on for this agent')
    expect(server.calls).toEqual([])
  })

  test('an image is saved under Bakin\'s home and its path given; other content is noted as left out', async () => {
    const picture = await execTools.invoke('mcp__fake__picture', {}, 'main')
    expect(picture.ok).toBe(true)
    const path = (JSON.parse(picture.text) as { text: string }).text.replace('Image saved to ', '')
    expect(path.startsWith(join(testHome, 'connection-results'))).toBe(true)
    expect(readFileSync(path, 'utf-8')).toBe('PNGBYTES')

    const mixed = await execTools.invoke('mcp__fake__mixed', {}, 'main')
    const text = (JSON.parse(mixed.text) as { text: string }).text
    expect(text).toContain('the words')
    expect(text).toContain('left out: audio')
  })

  test('a saved image older than a day is gone after the next save; a newer one stays', async () => {
    await execTools.invoke('mcp__fake__picture', {}, 'main')
    await execTools.invoke('mcp__fake__picture', {}, 'main')
    const dir = connectionResultsDir()
    const [old, recent] = readdirSync(dir).map((name) => join(dir, name))
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000)
    utimesSync(old!, twoDaysAgo, twoDaysAgo)

    await execTools.invoke('mcp__fake__picture', {}, 'main')
    expect(existsSync(old!)).toBe(false)
    expect(existsSync(recent!)).toBe(true)
  })

  test('a turn with tools off, or an allow list without the tool, is not offered it', async () => {
    const none = seedProvider([{ steps: [{ text: 'ok' }] }])
    await adapter.messaging.send({ agentId: 'main', content: 'no tools', toolsMode: 'none' })
    expect(offered(none.requests[0]!).filter((n) => n.startsWith('mcp__'))).toEqual([])

    const allow = seedProvider([{ steps: [{ text: 'ok' }] }])
    await adapter.messaging.send({ agentId: 'main', content: 'some tools', toolsAllow: ['bakin_exec_other'] })
    expect(offered(allow.requests[0]!).filter((n) => n.startsWith('mcp__'))).toEqual([])

    const deny = seedProvider([{ steps: [{ text: 'ok' }] }])
    await adapter.messaging.send({ agentId: 'main', content: 'denied', toolsDeny: ['mcp__fake__echo'] })
    expect(offered(deny.requests[0]!)).not.toContain('mcp__fake__echo')
    expect(offered(deny.requests[0]!)).toContain('mcp__fake__picture')
  })

  test('a deny-all package wins over the switch; a tool-name allowlist does not', async () => {
    policies.set('main', { kind: 'deny-all', reason: 'agent package manifest is missing' })
    expect(execTools.list('main').filter((t) => t.name.startsWith('mcp__'))).toEqual([])
    expect((await execTools.invoke('mcp__fake__echo', { text: 'x' }, 'main')).ok).toBe(false)
    expect(server.calls).toEqual([])

    policies.set('main', { kind: 'allowlist', patterns: ['bakin_exec_tasks_*'] })
    expect(execTools.list('main').map((t) => t.name)).toContain('mcp__fake__echo')
    expect((await execTools.invoke('mcp__fake__echo', { text: 'x' }, 'main')).ok).toBe(true)
  })

  test('no agent named means no connection tools', () => {
    expect(execTools.list().filter((t) => t.name.startsWith('mcp__'))).toEqual([])
  })

  test('the call shows in usage and audit under its name, and gets no plugin context', async () => {
    await execTools.invoke('mcp__fake__echo', { text: 'x' }, 'main')
    const feed = getUsageFeed({ kind: 'mcp', window: '1h', includeRoutine: true })
    expect(JSON.stringify(feed)).toContain('mcp__fake__echo')
    expect(readFileSync(join(testHome, 'audit.jsonl'), 'utf-8')).toContain('exec.mcp__fake__echo.ok')
    expect(getToolContext('mcp__fake__echo', { agentId: 'main' })).toBeUndefined()
    expect(getAllExecTools().find((t) => t.name === 'mcp__fake__echo')?.source).toBe('connection:fake')
  })
})
