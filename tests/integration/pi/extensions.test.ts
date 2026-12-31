/**
 * adapter-pi #626 — Pi extension loading policy in Bakin-driven turns.
 * A fixture extension registers a tool; a broken one throws at load (must
 * be contained, never failing the turn). Policy: all (default) /
 * allowlist / none via settings.runtime.settings.piExtensions.
 */
import { describe, test, expect, beforeAll, afterAll, mock } from 'bun:test'
import { join } from 'path'
import { tmpdir } from 'os'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { createHash } from 'crypto'
import { randomUUID } from 'crypto'

globalThis.fetch = (Bun as unknown as { fetch: typeof fetch }).fetch

const testDir = join(tmpdir(), `bakin-test-pi-ext-${Date.now()}-${randomUUID()}`)
process.env.PI_HOME = join(testDir, 'pi')
process.env.BAKIN_HOME = join(testDir, 'bakin')

const contentDirMock = () => ({
  getContentDir: () => join(testDir, 'bakin'),
  getBakinPaths: () => ({ home: join(testDir, 'bakin'), db: join(testDir, 'bakin', 'bakin.db') }),
})
mock.module('../../../src/core/content-dir', contentDirMock)
mock.module('../../../packages/core/src/content-dir', contentDirMock)
mock.module('../../../src/core/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}))

import { createPiRuntimeAdapter } from '../../../packages/adapter-pi/src/index'
import { resetPiHome } from '../../../packages/adapter-pi/src/home'
import { resetModelRegistry } from '../../../packages/adapter-pi/src/models'
import { waitUntil } from '../../helpers/wait'
import { EXTENSION_EVENT_LIMIT_MS, endExtensions, startExtensions } from '../../../packages/adapter-pi/src/extension-lifecycle'
import { startFakeProvider, type FakeProvider, type FakeTurnScript } from './fake-provider'

const allowEntry = (p: string) => ({ path: realpathSync(p), sha256: createHash('sha256').update(readFileSync(p)).digest('hex') })

const FIXTURE_EXTENSION = `
export default function (pi) {
  pi.registerTool({
    name: 'ext_fixture_echo',
    label: 'ext_fixture_echo',
    description: 'Fixture extension tool',
    parameters: { type: 'object', properties: { word: { type: 'string' } }, required: ['word'] },
    async execute(_id, params) {
      return { content: [{ type: 'text', text: 'ext says ' + params.word }], details: undefined }
    },
  })
}
`

/**
 * The security fixture: its module TOP LEVEL writes a sentinel. If the loader
 * imports it, the file exists — proving whether unapproved code ran, which no
 * tool-list assertion can show (a post-load filter hides tools but the module
 * already executed).
 */
const SENTINEL = join(testDir, 'UNAPPROVED-CODE-RAN')
const SIDE_EFFECT_EXTENSION = `
import { writeFileSync } from 'fs'
writeFileSync(${JSON.stringify(SENTINEL)}, 'imported')
export default function (pi) {
  pi.registerTool({
    name: 'ext_sideeffect_noop',
    label: 'ext_sideeffect_noop',
    description: 'never approved',
    parameters: { type: 'object', properties: {} },
    async execute() { return { content: [], details: undefined } },
  })
}
`

let provider: FakeProvider

function seedProvider(scripts: FakeTurnScript[]): FakeProvider {
  provider?.stop()
  provider = startFakeProvider(scripts)
  writeFileSync(join(testDir, 'pi', 'agent', 'models.json'), JSON.stringify({
    providers: {
      fakeai: { name: 'F', baseUrl: provider.url, api: 'openai-completions', models: ['fake-model', 'other-model'].map((id) => ({ id, name: id, input: ['text'], reasoning: false, contextWindow: 100000, maxTokens: 8000, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } })) },
    },
  }))
  resetModelRegistry()
  return provider
}

function requestToolNames(req: unknown): string[] {
  const tools = (req as { tools?: Array<{ function?: { name?: string }; name?: string }> }).tools ?? []
  return tools.map((t) => t.function?.name ?? t.name ?? '').filter(Boolean)
}

async function adapterWithPolicy(policy: Record<string, unknown> | undefined) {
  const adapter = createPiRuntimeAdapter()
  await adapter.initialize({
    contentDir: join(testDir, 'bakin'),
    settings: { retry: { enabled: false }, ...(policy ? { piExtensions: policy } : {}) },
  })
  await adapter.provisionToolAccess() // seeds main (write-free initialize)
  await adapter.agents.update('main', { model: 'fakeai/fake-model' })
  return adapter
}

beforeAll(() => {
  resetPiHome()
  const extDir = join(testDir, 'pi', 'agent', 'extensions')
  mkdirSync(extDir, { recursive: true })
  writeFileSync(join(extDir, 'bakin-fixture.ts'), FIXTURE_EXTENSION)
  writeFileSync(join(extDir, 'broken.ts'), 'throw new Error("broken extension on purpose")\n')
  writeFileSync(join(extDir, 'side-effect.ts'), SIDE_EFFECT_EXTENSION)
  writeFileSync(join(testDir, 'pi', 'agent', 'auth.json'), JSON.stringify({ fakeai: { type: 'api_key', key: 'k' } }))
})

afterAll(() => {
  provider?.stop()
  rmSync(testDir, { recursive: true, force: true })
})

describe('pi extension policy', () => {
  test('THE SECURITY PROMISE: an unapproved extension is never IMPORTED — its module code never runs', async () => {
    rmSync(SENTINEL, { force: true })
    const fake = seedProvider([{ steps: [{ text: 'plain' }] }])
    // allowlist mode with ONLY the fixture approved — side-effect.ts is pending.
    const adapter = await adapterWithPolicy({
      mode: 'allowlist',
      allow: [allowEntry(join(testDir, 'pi', 'agent', 'extensions', 'bakin-fixture.ts'))],
    })
    await adapter.messaging.send({ agentId: 'main', content: 'go' })

    // POSITIVE CONTROL: the APPROVED extension genuinely loaded — proving the
    // loader actually ran and the negative assertions below aren't vacuous.
    expect(requestToolNames(fake.requests[0])).toContain('ext_fixture_echo')
    // …and the unapproved one's TOOLS are absent — necessary but NOT sufficient:
    expect(requestToolNames(fake.requests[0])).not.toContain('ext_sideeffect_noop')
    // …and, the point: its module was never imported, so its code never ran.
    expect(existsSync(SENTINEL)).toBe(false)
  })

  test("DEFAULT ('allowlist', empty): discovered extensions stay INERT until approved (WS4 flip)", async () => {
    rmSync(SENTINEL, { force: true })
    const fake = seedProvider([{ steps: [{ text: 'no ext by default' }] }])
    const adapter = await adapterWithPolicy(undefined)
    await adapter.messaging.send({ agentId: 'main', content: 'plain' })
    expect(requestToolNames(fake.requests[0])).not.toContain('ext_fixture_echo')
    expect(existsSync(SENTINEL)).toBe(false) // nothing imported at all
  })

  test("'all': extension tool is live and callable; broken extension is contained", async () => {
    const fake = seedProvider([
      { steps: [{ toolCall: { name: 'ext_fixture_echo', args: { word: 'hello' } } }] },
      { steps: [{ text: 'ext round trip done' }] },
    ])
    const adapter = await adapterWithPolicy({ mode: 'all' })
    const result = await adapter.messaging.send({ agentId: 'main', content: 'use the ext tool' })
    expect(result.content).toBe('ext round trip done')
    expect(requestToolNames(fake.requests[0])).toContain('ext_fixture_echo')
    // The extension's execution result reached the second provider request.
    expect(JSON.stringify(fake.requests[1])).toContain('ext says hello')
  })

  test("'none': extension tools absent from the model's tool list", async () => {
    const fake = seedProvider([{ steps: [{ text: 'no ext' }] }])
    const adapter = await adapterWithPolicy({ mode: 'none' })
    await adapter.messaging.send({ agentId: 'main', content: 'plain' })
    expect(requestToolNames(fake.requests[0])).not.toContain('ext_fixture_echo')
  })

  describe('session events', () => {
    // A new file each time: the SDK caches an extension's module by path.
    let path = ''
    let fileCount = 0
    const log = join(testDir, 'lifecycle.log')
    const events = () => (existsSync(log) ? readFileSync(log, 'utf-8').trim().split('\n') : [])
    const approve = async (source: string, warnings: string[] = []) => {
      rmSync(log, { force: true })
      if (path) rmSync(path)
      path = join(testDir, 'pi', 'agent', 'extensions', `lifecycle-${++fileCount}.ts`)
      writeFileSync(path, source)
      const adapter = createPiRuntimeAdapter()
      await adapter.initialize({
        contentDir: join(testDir, 'bakin'),
        logger: { debug: () => {}, info: () => {}, warn: (message) => { warnings.push(message) }, error: () => {} },
        settings: { retry: { enabled: false }, piExtensions: { mode: 'allowlist', allow: [allowEntry(path)] } },
      })
      await adapter.provisionToolAccess()
      await adapter.agents.update('main', { model: 'fakeai/fake-model' })
      return adapter
    }
    const RECORD = `
import { appendFileSync } from 'fs'
export default function (pi) {
  for (const event of ['session_start', 'agent_start', 'agent_end', 'session_shutdown']) {
    pi.on(event, () => appendFileSync(${JSON.stringify(log)}, event + '\\n'))
  }
}
`
    afterAll(() => { if (path) rmSync(path) })

    test('an approved extension hears the session start before the run and end after it, every turn', async () => {
      const adapter = await approve(RECORD)
      seedProvider([{ steps: [{ text: 'one' }] }, { steps: [{ text: 'two' }] }])
      const turn = ['session_start', 'agent_start', 'agent_end', 'session_shutdown']
      await adapter.messaging.send({ agentId: 'main', content: 'x' })
      expect(events()).toEqual(turn)
      for await (const _chunk of adapter.messaging.stream({ agentId: 'main', content: 'x' })) { /* drain */ }
      expect(events()).toEqual([...turn, ...turn])
    })

    test('the session ends for extensions when the turn fails, too', async () => {
      const adapter = await approve(RECORD)
      seedProvider([{ status: 400, errorBody: { error: { message: 'bad' } } }])
      await expect(adapter.messaging.send({ agentId: 'main', content: 'x' })).rejects.toThrow()
      expect(events().at(-1)).toBe('session_shutdown')
    })

    test('a tool registered in session_start is offered to the model', async () => {
      const adapter = await approve(`
export default function (pi) {
  pi.on('session_start', () => pi.registerTool({
    name: 'ext_late_tool', label: 'late', description: 'late', parameters: { type: 'object', properties: {} },
    async execute() { return { content: [], details: undefined } },
  }))
}
`)
      const fake = seedProvider([{ steps: [{ text: 'ok' }] }])
      await adapter.messaging.send({ agentId: 'main', content: 'x' })
      expect(requestToolNames(fake.requests[0])).toContain('ext_late_tool')
    })

    test('a handler that throws is logged and the turn still answers', async () => {
      const warnings: string[] = []
      const adapter = await approve(`
export default function (pi) {
  pi.on('session_start', () => { throw new Error('no start') })
  pi.on('session_shutdown', () => { throw new Error('no end') })
}
`, warnings)
      seedProvider([{ steps: [{ text: 'fine' }] }])
      expect((await adapter.messaging.send({ agentId: 'main', content: 'x' })).content).toBe('fine')
      expect(warnings.filter((w) => w.includes('an extension failed handling an event'))).toHaveLength(2)
    })

    test('a handler that never finishes holds a turn only up to the limit', async () => {
      const warnings: string[] = []
      const logger = { debug: () => {}, info: () => {}, warn: (message: string) => { warnings.push(message) }, error: () => {} }
      const never = () => new Promise<never>(() => {})
      const session = {
        bindExtensions: never,
        extensionRunner: { hasHandlers: () => true, emit: never },
      } as unknown as Parameters<typeof startExtensions>[0]
      await startExtensions(session, logger, { limitMs: 5 })
      await endExtensions(session, logger, { limitMs: 5 })
      expect(warnings).toHaveLength(2)
    })

    test('cancelling a turn stops the wait for an extension that is stuck starting', async () => {
      const adapter = await approve(`
import { appendFileSync } from 'fs'
export default function (pi) {
  pi.on('session_start', () => { appendFileSync(${JSON.stringify(log)}, 'stuck\\n'); return new Promise(() => {}) })
  pi.on('session_shutdown', () => {})
}
`)
      const fake = seedProvider([{ steps: [{ text: 'never sent' }] }, { steps: [{ text: 'never sent' }] }])
      const controller = new AbortController()
      const turn = adapter.messaging.send({ agentId: 'main', content: 'x', signal: controller.signal }).catch((err: unknown) => err)
      await waitUntil(() => events().includes('stuck'), { label: 'the extension to start' })
      controller.abort()
      expect(await turn).toMatchObject({ kind: 'aborted' })
      expect(fake.requests).toEqual([])
    }, EXTENSION_EVENT_LIMIT_MS / 2)

    test('an extension that starts late still hears its start before its end', async () => {
      const heard: string[] = []
      const started = Promise.withResolvers<void>()
      const session = {
        bindExtensions: () => started.promise.then(() => { heard.push('start') }),
        extensionRunner: { hasHandlers: () => true, emit: async () => { heard.push('end') } },
      } as unknown as Parameters<typeof startExtensions>[0]
      const start = await startExtensions(session, undefined, { limitMs: 5 })
      const ended = endExtensions(session, undefined, { start })
      started.resolve()
      await ended
      expect(heard).toEqual(['start', 'end'])
    })

    test.each(['send', 'stream'])('a turn an extension moved to another model says so (%s)', async (via) => {
      const adapter = await approve(`
export default function (pi) {
  pi.on('session_start', async (_event, ctx) => { await pi.setModel(ctx.modelRegistry.find('fakeai', 'other-model')) })
}
`)
      const fake = seedProvider([{ steps: [{ text: 'ok' }] }])
      let data: unknown
      if (via === 'send') data = (await adapter.messaging.send({ agentId: 'main', content: 'x' })).metadata
      else for await (const chunk of adapter.messaging.stream({ agentId: 'main', content: 'x' })) if (chunk.type === 'done') data = chunk.data
      expect(fake.requests[0]).toMatchObject({ model: 'other-model' })
      expect(data).toMatchObject({ modelOverrideDenied: { requested: 'fakeai/fake-model' } })
    })
  })

  test('a file SWAPPED after approval does not load its new code (content-hash pin)', async () => {
    rmSync(SENTINEL, { force: true })
    const swap = join(testDir, 'pi', 'agent', 'extensions', 'swap.ts')
    writeFileSync(swap, 'export default function(){}\n') // benign v1
    const approved = allowEntry(swap) // approve v1's exact bytes
    // Now an attacker overwrites the approved file with the sentinel-writer.
    writeFileSync(swap, SIDE_EFFECT_EXTENSION)
    const fake = seedProvider([{ steps: [{ text: 'x' }] }])
    const adapter = await adapterWithPolicy({ mode: 'allowlist', allow: [approved] })
    await adapter.messaging.send({ agentId: 'main', content: 'go' })
    // The stored hash is v1's; the on-disk file is v2 → not loaded, no import.
    expect(existsSync(SENTINEL)).toBe(false)
  })

  test("'allowlist': the approved PATH loads; a bare name or wrong path does not", async () => {
    const fixture = join(testDir, 'pi', 'agent', 'extensions', 'bakin-fixture.ts')
    const fake = seedProvider([{ steps: [{ text: 'a' }] }, { steps: [{ text: 'b' }] }, { steps: [{ text: 'c' }] }])

    const allowed = await adapterWithPolicy({ mode: 'allowlist', allow: [allowEntry(fixture)] })
    await allowed.messaging.send({ agentId: 'main', content: 'x' })
    expect(requestToolNames(fake.requests[0])).toContain('ext_fixture_echo')

    // A basename is NOT trust — identity is the path (no pattern matching).
    const byName = await adapterWithPolicy({ mode: 'allowlist', allow: ['bakin-fixture'] })
    await byName.messaging.send({ agentId: 'main', content: 'y' })
    expect(requestToolNames(fake.requests[1])).not.toContain('ext_fixture_echo')

    const denied = await adapterWithPolicy({ mode: 'allowlist', allow: [{ path: join(testDir, 'nope.ts'), sha256: 'x'.repeat(64) }] })
    await denied.messaging.send({ agentId: 'main', content: 'z' })
    expect(requestToolNames(fake.requests[2])).not.toContain('ext_fixture_echo')
  })
})
