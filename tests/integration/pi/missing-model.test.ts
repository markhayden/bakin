/**
 * A chat whose model is no longer in pi's catalog runs on the routing default,
 * or on pi's own pick when there is no usable default, and says so with the
 * shared `modelOverrideDenied` signal. Signed out is not missing: that still
 * fails. (Tasks never get here: the pre-dispatch gate holds them.)
 *
 * SAFETY: pi tries its built-in providers when it picks a model, so a real key
 * in the environment could be used and billed. Credentials are stripped before
 * anything loads, the available catalog is asserted to be the fake one, and any
 * request that leaves this machine fails the test.
 */
import { describe, test, expect, beforeAll, beforeEach, afterAll, afterEach, mock } from 'bun:test'
import { join } from 'path'
import { tmpdir } from 'os'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { randomUUID } from 'crypto'

import { sealEnvironment } from './sealed-env'

const testDir = join(tmpdir(), `bakin-test-pi-missing-model-${Date.now()}-${randomUUID()}`)
const agentDir = join(testDir, 'pi', 'agent')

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
mock.module('../../../src/core/audit', () => ({ appendAudit: () => {} }))

import type { ChatChunk, MessageArgs } from '../../../packages/core/src/adapters/runtime'
import { closeDb } from '../../../packages/core/src/storage/db'
import { createPiRuntimeAdapter } from '../../../packages/adapter-pi/src/index'
import { resetPiHome } from '../../../packages/adapter-pi/src/home'
import { getModelRegistry, resetModelRegistry } from '../../../packages/adapter-pi/src/models'
import { listModelRejections, recordModelRejection } from '../../../src/core/execution-ledger'
import { withModelAvailabilityObservation } from '../../../src/core/model-availability'
import { startFakeProvider, type FakeProvider, type FakeTurnScript } from './fake-provider'

const GONE = 'fakeai/retired-model'
const DEFAULT = 'fakeai/default-model'
const SIGNED_OUT = 'signedout/listed-model'
/** Dropped by `fakeai`, still listed by a gateway under this very id. */
const GONE_BUT_ON_GATEWAY = 'fakeai/dropped-model'
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')

let provider: FakeProvider
const adapter = createPiRuntimeAdapter()

const model = (id: string, input: string[]) => ({
  id, name: id, input, reasoning: false, contextWindow: 100000, maxTokens: 8000,
  cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
})

function seedProvider(scripts: FakeTurnScript[] = [{ steps: [{ text: 'answered' }] }]): void {
  provider?.stop()
  provider = startFakeProvider(scripts)
  const base = { baseUrl: provider.url, api: 'openai-completions' }
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({
    providers: {
      // The first available model takes no images; the default does.
      fakeai: { name: 'F', ...base, models: [model('first-model', ['text']), model('default-model', ['text', 'image'])] },
      signedout: { name: 'S', ...base, models: [model('listed-model', ['text'])] },
      gateway: { name: 'G', ...base, models: [model(GONE_BUT_ON_GATEWAY, ['text'])] },
    },
  }))
  resetModelRegistry()
}

const setDefault = (ref: string) => adapter.models.setRoutingPolicy!({ defaultModel: ref }, 'test')
const setAgentModel = (ref: string) => adapter.agents.update('main', { model: ref })
const requestedModels = () => provider.requests.map((r) => r.model)

interface Outcome { content: string; model?: string; denied?: unknown; error?: { kind?: string; model?: string } }

/** Run one turn through either entry point and report it in one shape. */
async function run(via: 'send' | 'stream', args: Partial<MessageArgs> = {}, runtime = adapter as Pick<typeof adapter, 'messaging'>): Promise<Outcome> {
  const full: MessageArgs = { agentId: 'main', content: 'hello', ...args }
  if (via === 'send') {
    try {
      const result = await runtime.messaging.send(full)
      return { content: result.content ?? '', model: result.usage?.model, denied: result.metadata?.modelOverrideDenied }
    } catch (err) {
      const e = err as { kind?: string; providerInfo?: { model?: string } }
      return { content: '', error: { kind: e.kind, model: e.providerInfo?.model } }
    }
  }
  const chunks: ChatChunk[] = []
  for await (const chunk of runtime.messaging.stream(full)) chunks.push(chunk)
  const content = chunks.filter((c) => c.type === 'text').map((c) => c.content).join('')
  const last = chunks.at(-1) as { type: string; usage?: { model?: string }; data?: Record<string, unknown> }
  if (last.type === 'error') return { content, error: last.data as Outcome['error'] }
  return { content, model: last.usage?.model, denied: last.data?.modelOverrideDenied }
}

beforeAll(async () => {
  resetPiHome()
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(join(testDir, 'bakin'), { recursive: true })
  writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({ fakeai: { type: 'api_key', key: 'k' } }))
  await adapter.initialize({
    contentDir: join(testDir, 'bakin'),
    settings: { retry: { enabled: false, provider: { maxRetries: 0 } } },
  })
  await adapter.provisionToolAccess()
})

beforeEach(async () => {
  seedProvider()
  await setAgentModel(GONE)
  await setDefault(DEFAULT)
  const { registry } = await getModelRegistry()
  expect([...new Set(registry.getAvailable().map((m) => String(m.provider)))]).toEqual(['fakeai'])
})

afterEach(() => {
  expect(remoteRequests).toEqual([])
})

afterAll(() => {
  provider?.stop()
  closeDb()
  restore()
  rmSync(testDir, { recursive: true, force: true })
})

describe.each(['send', 'stream'] as const)('a missing model on %s', (via) => {
  test('an agent model that is gone runs on the routing default, and says so', async () => {
    const outcome = await run(via)
    expect(requestedModels()).toEqual(['default-model'])
    expect(outcome).toEqual({ content: 'answered', model: DEFAULT, denied: { requested: GONE } })
  })

  test.each(['signed out', 'signed in'])("a gateway's copy does not stand in for it, with the gateway %s", async (gateway) => {
    if (gateway === 'signed in') {
      writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({ fakeai: { type: 'api_key', key: 'k' }, gateway: { type: 'api_key', key: 'g' } }))
      resetModelRegistry()
    }
    try {
      await setAgentModel(GONE_BUT_ON_GATEWAY)
      expect(await adapter.models.resolveId!(GONE_BUT_ON_GATEWAY)).toBeNull()
      expect(await adapter.models.resolveId!(`gateway/${GONE_BUT_ON_GATEWAY}`)).toBe(`gateway/${GONE_BUT_ON_GATEWAY}`)
      const outcome = await run(via)
      expect(outcome).toEqual({ content: 'answered', model: DEFAULT, denied: { requested: GONE_BUT_ON_GATEWAY } })
    } finally {
      writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({ fakeai: { type: 'api_key', key: 'k' } }))
    }
  })

  test('a model removed from models.json while Bakin runs is gone on the next turn', async () => {
    seedProvider([{ steps: [{ text: 'one' }] }, { steps: [{ text: 'two' }] }])
    await setAgentModel('fakeai/first-model')
    expect((await run(via)).denied).toBeUndefined()
    const path = join(agentDir, 'models.json')
    const catalog = JSON.parse(readFileSync(path, 'utf-8')) as { providers: { fakeai: { models: Array<{ id: string }> } } }
    catalog.providers.fakeai.models = catalog.providers.fakeai.models.filter((m) => m.id !== 'first-model')
    writeFileSync(path, JSON.stringify(catalog))
    expect(await run(via)).toMatchObject({ model: DEFAULT, denied: { requested: 'fakeai/first-model' } })
  })

  test('a provider that reports no usage still leaves the model that ran', async () => {
    seedProvider([{ steps: [{ text: 'answered' }], usage: { prompt: 0, completion: 0 } }])
    expect(await run(via)).toEqual({ content: 'answered', model: DEFAULT, denied: { requested: GONE } })
  })

  test.each([
    ['a timeout', { status: 408, errorBody: { error: { message: 'request timed out' } } }, 'timeout'],
    ['any other failure', { status: 400, errorBody: { error: { message: 'bad request shape' } } }, 'runtime_failed'],
  ])('%s names the model that ran', async (_label, script, kind) => {
    seedProvider([script])
    expect((await run(via)).error).toEqual({ kind, model: DEFAULT })
  })

  test('a per-turn model that is gone runs on the routing default, not the agent model', async () => {
    await setAgentModel('fakeai/first-model')
    const outcome = await run(via, { model: GONE })
    expect(requestedModels()).toEqual(['default-model'])
    expect(outcome.denied).toEqual({ requested: GONE })
  })

  test.each([
    ['unset', ''],
    ['gone too', 'fakeai/also-retired'],
    ['signed out', SIGNED_OUT],
  ])('with the default %s, pi picks', async (_label, ref) => {
    await setDefault(ref)
    const outcome = await run(via)
    expect(outcome.content).toBe('answered')
    expect(outcome.model).toBe(`fakeai/${String(requestedModels()[0])}`)
    expect(outcome.denied).toEqual({ requested: GONE })
  })

  test.each([
    ['the agent model', SIGNED_OUT, DEFAULT],
    ['the default itself', '', SIGNED_OUT],
  ])('a listed but signed-out model still fails: %s', async (_label, agentModel, defaultModel) => {
    await setAgentModel(agentModel)
    await setDefault(defaultModel)
    const outcome = await run(via)
    expect(outcome.error).toEqual({ kind: 'provider_cooldown', model: SIGNED_OUT })
    expect(provider.requests).toEqual([])
  })

  test('a rejection names the model that ran, so the right one is marked unavailable', async () => {
    seedProvider([{ status: 400, errorBody: { error: { message: "The 'default-model' model is not supported when using this account" } } }])
    const outcome = await run(via)
    expect(outcome.error).toMatchObject({ kind: 'model_not_supported', model: DEFAULT })
  })

  test('a listed model runs as itself, with no signal', async () => {
    await setAgentModel('fakeai/first-model')
    const outcome = await run(via)
    expect(requestedModels()).toEqual(['first-model'])
    expect(outcome.denied).toBeUndefined()
  })

  test('an image reaches the default', async () => {
    const path = join(testDir, 'pixel.png')
    writeFileSync(path, PNG)
    expect((await adapter.capabilities({ agentId: 'main' })).input.imageInput).toBe(true)
    const outcome = await run(via, { attachments: [{ path, mimeType: 'image/png' }] as MessageArgs['attachments'] })
    expect(outcome.content).toBe('answered')
    expect(requestedModels()).toEqual(['default-model'])
    expect(JSON.stringify(provider.requests[0]!.messages)).toContain('image_url')
  })

  test('a substituted turn is no evidence that the missing model works', async () => {
    recordModelRejection({ model: GONE, at: 1 })
    const outcome = await run(via, { model: GONE }, withModelAvailabilityObservation(adapter))
    expect(outcome.content).toBe('answered')
    expect(listModelRejections({ openOnly: true }).map((r) => r.model)).toContain(GONE)
  })
})

test('a stream stopped partway still says its model was substituted', async () => {
  seedProvider([{ steps: [{ text: 'part' }, { text: 'never', delayMs: 5_000 }] }])
  const controller = new AbortController()
  const chunks: ChatChunk[] = []
  for await (const chunk of adapter.messaging.stream({ agentId: 'main', content: 'hello', signal: controller.signal })) {
    chunks.push(chunk)
    if (chunk.type === 'text') controller.abort()
  }
  expect(chunks.at(-1)).toMatchObject({ type: 'done', data: { modelOverrideDenied: { requested: GONE } } })
})

test('a stream cancelled before it starts is no evidence that the missing model works', async () => {
  recordModelRejection({ model: GONE, at: 1 })
  const controller = new AbortController()
  controller.abort()
  const outcome = await run('stream', { model: GONE, signal: controller.signal }, withModelAvailabilityObservation(adapter))
  expect(outcome.error).toBeUndefined()
  expect(provider.requests).toEqual([])
  expect(listModelRejections({ openOnly: true }).map((r) => r.model)).toContain(GONE)
})

test('image support for an agent with no model of its own comes from the default', async () => {
  await setAgentModel('')
  expect((await adapter.capabilities({ agentId: 'main' })).input.imageInput).toBe(true)
})
