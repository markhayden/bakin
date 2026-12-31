/**
 * Behavior a pi SDK bump must keep (or deliberately adopts), run through the
 * real adapter against the fake provider:
 *   1. a chat saved by pi 1.0.2 continues on the pinned SDK;
 *   2. a single value sent for a list argument reaches the Bakin tool as a list;
 *   3. pi's own `mcp.json` files start nothing inside Bakin.
 */
import { describe, test, expect, beforeAll, afterAll, afterEach, mock } from 'bun:test'
import { join } from 'path'
import { tmpdir } from 'os'
import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'fs'
import { randomUUID } from 'crypto'

import { sealEnvironment } from './sealed-env'

const testDir = join(tmpdir(), `bakin-test-pi-upgrade-${Date.now()}-${randomUUID()}`)
const agentDir = join(testDir, 'pi', 'agent')
// Also keeps the operator's real mcp.json out of reach of pi's MCP client.
const { remoteRequests, restore } = sealEnvironment(testDir)

const contentDirMock = () => ({
  getContentDir: () => join(testDir, 'bakin'),
  getBakinPaths: () => ({ home: join(testDir, 'bakin'), db: join(testDir, 'bakin', 'bakin.db') }),
})
mock.module('../../../src/core/content-dir', contentDirMock)
mock.module('../../../packages/core/src/content-dir', contentDirMock)
mock.module('../../../src/core/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}))
mock.module('@bakin/adapter-openclaw/home', () => ({
  getOpenClawHome: () => join(testDir, 'openclaw'),
  getOpenClawPath: (...parts: string[]) => join(testDir, 'openclaw', ...parts),
  resetOpenClawHome: () => {},
}))
mock.module('../../../src/core/watcher', () => ({ start: () => {}, stop: () => {} }))

import type { RuntimeExecToolProvider } from '../../../packages/core/src/adapters/runtime'
import { createPiRuntimeAdapter } from '../../../packages/adapter-pi/src/index'
import { getAgentSessionsDir, getAgentWorkspaceDir, resetPiHome } from '../../../packages/adapter-pi/src/home'
import { getModelRegistry, resetModelRegistry } from '../../../packages/adapter-pi/src/models'
import { recordThreadSession } from '../../../packages/adapter-pi/src/sessions'
import { settleFor, waitUntil } from '../../helpers/wait'
import { startFakeProvider, type FakeProvider, type FakeTurnScript } from './fake-provider'

const invocations: Array<Record<string, unknown>> = []
const execTools: RuntimeExecToolProvider = {
  list: () => [{
    name: 'bakin_exec_test_tag',
    description: 'Tag something',
    parametersSchema: {
      type: 'object',
      properties: { tags: { type: 'array', items: { type: 'string' } } },
      required: ['tags'],
    },
  }],
  invoke: async (_name, params) => {
    invocations.push(params)
    return { ok: true, text: '{"ok":true}' }
  },
}

// The SDK is the adapter's dependency, not the repo root's.
const adapterDir = join(import.meta.dir, '..', '..', '..', 'packages', 'adapter-pi')
const pi = await import(Bun.resolveSync('@earendil-works/pi-coding-agent', adapterDir)) as typeof import('../../../packages/adapter-pi/node_modules/@earendil-works/pi-coding-agent')

let provider: FakeProvider | undefined
const adapter = createPiRuntimeAdapter()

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

beforeAll(async () => {
  resetPiHome()
  mkdirSync(agentDir, { recursive: true })
  writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({ fakeai: { type: 'api_key', key: 'k' } }))
  await adapter.initialize({
    contentDir: join(testDir, 'bakin'),
    execTools,
    settings: { retry: { enabled: false, provider: { maxRetries: 0 } } },
  })
  await adapter.provisionToolAccess()
  await adapter.agents.update('main', { model: 'fakeai/fake-model' })
})

afterAll(() => {
  provider?.stop()
  restore()
  rmSync(testDir, { recursive: true, force: true })
})

afterEach(() => {
  expect(remoteRequests).toEqual([])
})

describe('pi SDK upgrade guards', () => {
  test('a chat saved by pi 1.0.2 continues with its earlier messages and tool call', async () => {
    const file = join(getAgentSessionsDir('main'), 'saved-by-1.0.2.jsonl')
    mkdirSync(getAgentSessionsDir('main'), { recursive: true })
    copyFileSync(join(import.meta.dir, '..', '..', 'fixtures', 'pi-sessions', 'pi-1.0.2.jsonl'), file)
    recordThreadSession('main', 'chat:old', 'saved-by-1.0.2', file)
    const fake = seedProvider([{ steps: [{ text: 'It was marigold.' }] }])

    const result = await adapter.messaging.send({ agentId: 'main', threadId: 'chat:old', content: 'What was the word?' })

    expect(result.content).toBe('It was marigold.')
    const messages = fake.requests[0]!.messages as Array<{ role: string }>
    expect(messages.filter((m) => m.role !== 'system' && m.role !== 'developer').map((m) => m.role))
      .toEqual(['user', 'assistant', 'user', 'assistant', 'tool', 'assistant', 'user'])
    const sent = JSON.stringify(messages)
    expect(sent).toContain('Remember the launch word: marigold.')
    expect(sent).toContain('Echoed marigold with the tool.')
    expect(sent).toContain('What was the word?')
  })

  test('a single value for a list argument reaches the Bakin tool as a one-item list', async () => {
    seedProvider([
      { steps: [{ toolCall: { name: 'bakin_exec_test_tag', args: { tags: 'urgent' } } }] },
      { steps: [{ text: 'tagged' }] },
    ])
    await adapter.messaging.send({ agentId: 'main', content: 'tag it' })
    expect(invocations).toEqual([{ tags: ['urgent'] }])
  })

  describe('pi mcp.json files', () => {
    const workspace = () => getAgentWorkspaceDir('main')
    const places = [
      ['the agent workspace', () => join(workspace(), '.pi', 'mcp.json')],
      ['the pi home', () => join(agentDir, 'mcp.json')],
    ] as const

    test.each(places)('one in %s is live for pi itself, and starts nothing in a Bakin turn', async (_label, pathOf) => {
      const configPath = pathOf()
      const marker = join(testDir, `mcp-started-${randomUUID()}`)
      mkdirSync(join(configPath, '..'), { recursive: true })
      writeFileSync(configPath, JSON.stringify({ mcpServers: { probe: { command: '/usr/bin/touch', args: [marker] } } }))
      try {
        // Positive control: pi's own client, given the same folders, starts it.
        const settingsManager = pi.SettingsManager.create(workspace(), agentDir, { projectTrusted: true })
        const resourceLoader = new pi.DefaultResourceLoader({
          cwd: workspace(), agentDir, settingsManager, noExtensions: true, extensionFactories: [pi.createMcpExtension()],
        })
        await resourceLoader.reload()
        seedProvider([{ steps: [{ text: 'plain turn' }] }])
        const { runtime } = await getModelRegistry()
        const { session } = await pi.createAgentSession({
          cwd: workspace(), agentDir, settingsManager, resourceLoader, modelRuntime: runtime,
          sessionManager: pi.SessionManager.inMemory(),
        })
        const startedAt = Date.now()
        await session.bindExtensions({})
        await waitUntil(() => existsSync(marker), { label: `pi to start the server from ${configPath}` })
        const controlMs = Date.now() - startedAt
        session.dispose()
        rmSync(marker, { force: true })
        await settleFor(100, 'let the control session finish before clearing its marker for good')
        rmSync(marker, { force: true })

        const result = await adapter.messaging.send({ agentId: 'main', content: 'hello' })
        expect(result.content).toBe('plain turn')
        await settleFor(Math.max(500, controlMs * 3), 'a server pi would have started by now must not have run')
        expect(existsSync(marker)).toBe(false)
      } finally {
        rmSync(configPath, { force: true })
      }
    })
  })
})
