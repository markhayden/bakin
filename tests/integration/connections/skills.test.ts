/**
 * A connected app's skill follows the switch (criterion 8), on the Pi
 * adapter's own per-agent skills in a temp home.
 */
import { connectionsFolder, entryFor, removeConnections, removeHome, testHome, testRoot, writeConnections } from './home'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from 'bun:test'

import { sealEnvironment } from '../pi/sealed-env'

const { restore } = sealEnvironment(testRoot)

mock.module('../../../src/core/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}))
mock.module('../../../src/core/watcher', () => ({ start: () => {}, stop: () => {} }))

import { holdNow } from '../../../packages/core/src/operations'
import { createPiRuntimeAdapter } from '../../../packages/adapter-pi/src/index'
import { resetPiHome } from '../../../packages/adapter-pi/src/home'
import { startConnections, stopConnections } from '../../../src/core/connections/runner'
import { listConnections, resetConnectionsForTests, setConnectionAgent } from '../../../src/core/connections/service'
import { createRuntimeExecToolProvider } from '../../../src/core/exec-tools/provider'
import { waitUntil } from '../../helpers/wait'
import { nativeFetch, startFakeServer, type FakeServer } from './fake-server'

const adapter = createPiRuntimeAdapter()
const servers: FakeServer[] = []
const skillSource = join(connectionsFolder, 'skills', 'fake')

function writeSkill(body = 'Use the fake tools.'): void {
  mkdirSync(join(skillSource, 'references'), { recursive: true })
  writeFileSync(join(skillSource, 'SKILL.md'), `---\nname: fake\ndescription: The fake app.\n---\n${body}\n`)
  writeFileSync(join(skillSource, 'references', 'more.md'), 'More.\n')
}
async function connect(withSkill = true): Promise<FakeServer> {
  const server = startFakeServer()
  servers.push(server)
  writeConnections({ fake: entryFor(server) })
  if (withSkill) writeSkill()
  await startConnections({
    fetch: nativeFetch,
    mainAgentId: async () => 'main',
    skills: { skills: () => adapter.skills, agentIds: async () => (await adapter.agents.list()).map((a) => a.id) },
    watchIntervalMs: 25,
  })
  return server
}
const skillOf = (agentId: string) => adapter.skills.get('fake', agentId)
const note = () => listConnections().find((c) => c.name === 'fake')?.skillNotes

beforeAll(async () => {
  resetPiHome()
  mkdirSync(join(testRoot, 'pi', 'agent'), { recursive: true })
  await adapter.initialize({ contentDir: testHome })
  await adapter.provisionToolAccess()
  await adapter.agents.create({ id: 'helper', name: 'Helper' })
})

afterEach(async () => {
  stopConnections()
  resetConnectionsForTests()
  for (const s of servers.splice(0)) s.stop()
  removeConnections()
  for (const agentId of ['main', 'helper']) await adapter.skills.remove('fake', agentId).catch(() => undefined)
})
afterAll(() => {
  restore()
  removeHome()
})

describe('a connected app\'s skill', () => {
  test('on: the agent has the skill with the same files and Bakin\'s marker. Off: it is gone', async () => {
    await connect()
    const skill = await skillOf('main')
    expect(skill?.files).toEqual({
      'SKILL.md': readFileSync(join(skillSource, 'SKILL.md'), 'utf-8'),
      'references/more.md': 'More.\n',
    })
    expect(skill?.metadata?.installedBy).toMatchObject({ source: 'connection', connection: 'fake' })
    expect(await skillOf('helper')).toBeNull()

    await setConnectionAgent('fake', 'helper', true)
    expect((await skillOf('helper'))?.files?.['references/more.md']).toBe('More.\n')
    await setConnectionAgent('fake', 'helper', false)
    expect(await skillOf('helper')).toBeNull()
    expect(await skillOf('main')).not.toBeNull()
  })

  test('the connection is removed: every agent\'s copy is gone', async () => {
    await connect()
    await setConnectionAgent('fake', 'helper', true)
    removeConnections()
    await waitUntil(async () => (await skillOf('main')) === null && (await skillOf('helper')) === null, { label: 'both copies to go', timeoutMs: 5_000 })
  })

  test('the source folder changes: the agent\'s copy matches it after the next look', async () => {
    await connect()
    // What Finder leaves in the folder is not an edit: the copy still follows.
    writeFileSync(join((await skillOf('main'))!.path!, '.DS_Store'), 'finder')
    writeSkill('Use the fake tools, carefully.')
    await waitUntil(async () => (await skillOf('main'))?.instructions?.includes('carefully') === true, { label: 'the copy to follow the source', timeoutMs: 5_000 })
    rmSync(join(skillSource, 'references'), { recursive: true })
    await waitUntil(async () => {
      const files = (await skillOf('main'))?.files
      return files !== undefined && 'SKILL.md' in files && !('references/more.md' in files)
    }, { label: 'the removed file to go and the rest to stay', timeoutMs: 5_000 })
  })

  test('a skill of the same name Bakin didn\'t place is left alone, and the row says so', async () => {
    await adapter.skills.write({ name: 'fake', instructions: 'Mine.' }, 'main')
    await connect()
    expect((await skillOf('main'))?.instructions).toBe('Mine.')
    expect(note()).toEqual([{ agentId: 'main', reason: 'not_placed_by_bakin' }])

    await setConnectionAgent('fake', 'main', false)
    removeConnections()
    await waitUntil(() => listConnections().length === 0, { label: 'the connection to go', timeoutMs: 5_000 })
    expect((await skillOf('main'))?.instructions).toBe('Mine.')
  })

  test('a copy the person edited is theirs: not overwritten, not removed on off or Disconnect, and the row says so', async () => {
    await connect()
    const dir = (await skillOf('main'))!.path!
    writeFileSync(join(dir, 'SKILL.md'), 'Edited by hand.')
    writeFileSync(join(dir, '.userEdited'), '')

    writeSkill('A new version from the app.')
    await waitUntil(() => note()?.length === 1, { label: 'the edited copy to be reported', timeoutMs: 5_000 })
    expect(note()).toEqual([{ agentId: 'main', reason: 'edited' }])
    expect((await skillOf('main'))?.instructions).toBe('Edited by hand.')

    await setConnectionAgent('fake', 'main', false)
    expect((await skillOf('main'))?.instructions).toBe('Edited by hand.')
    removeConnections()
    await waitUntil(() => listConnections().length === 0, { label: 'the connection to go', timeoutMs: 5_000 })
    expect((await skillOf('main'))?.instructions).toBe('Edited by hand.')
  })

  test('a copy changed in any editor, with no mark left, is the person\'s too: kept on change, off and Disconnect', async () => {
    await connect()
    const dir = (await skillOf('main'))!.path!
    writeFileSync(join(dir, 'SKILL.md'), 'My own notes.')

    writeSkill('A new version from the app.')
    await waitUntil(() => note()?.length === 1, { label: 'the changed copy to be reported', timeoutMs: 5_000 })
    expect(note()).toEqual([{ agentId: 'main', reason: 'edited' }])
    expect((await skillOf('main'))?.instructions).toBe('My own notes.')
    await setConnectionAgent('fake', 'main', false)
    removeConnections()
    await waitUntil(() => listConnections().length === 0, { label: 'the connection to go', timeoutMs: 5_000 })
    expect((await skillOf('main'))?.instructions).toBe('My own notes.')
  })

  test('a skill of the person\'s whose name differs only in capitals is the same folder on a Mac, and is left alone', async () => {
    await adapter.skills.write({ name: 'Fake', instructions: 'Mine.' }, 'main')
    await connect()
    expect(note()).toEqual([{ agentId: 'main', reason: 'not_placed_by_bakin' }])
    expect((await adapter.skills.get('Fake', 'main'))?.instructions).toBe('Mine.')
    await adapter.skills.remove('Fake', 'main')
  })

  test('a runtime that lists names alone and writes only the files it is given gets the whole skill, and it follows the switch', async () => {
    // The shape of the other runtime's skills: `list` carries no marker or files, `write` takes `files` as the whole tree.
    const held = new Map<string, { files: Record<string, string>; installedBy: unknown }>()
    const key = (name: string, agentId?: string) => `${agentId}/${name}`
    const surface = {
      list: async (agentId?: string) => [...held.keys()].filter((k) => k.startsWith(`${agentId}/`)).map((k) => ({ name: k.split('/')[1]!, metadata: { hasSkillMd: true } })),
      get: async (name: string, agentId?: string) => {
        const skill = held.get(key(name, agentId))
        return skill ? { name, instructions: skill.files['SKILL.md'], files: skill.files, metadata: { installedBy: skill.installedBy, userEdited: false } } : null
      },
      write: async (skill: { name: string; instructions?: string; files?: Record<string, string>; metadata?: { installedBy?: unknown } }, agentId?: string) => {
        held.set(key(skill.name, agentId), { files: { ...(skill.files ?? { 'SKILL.md': skill.instructions ?? '' }) }, installedBy: skill.metadata?.installedBy })
      },
      remove: async (name: string, agentId?: string) => { held.delete(key(name, agentId)) },
    }
    const server = startFakeServer()
    servers.push(server)
    writeConnections({ fake: entryFor(server) })
    writeSkill()
    await startConnections({
      fetch: nativeFetch,
      mainAgentId: async () => 'main',
      skills: { skills: () => surface as never, agentIds: async () => ['main', 'helper'] },
      watchIntervalMs: 25,
    })
    expect(Object.keys(held.get('main/fake')!.files).sort()).toEqual(['SKILL.md', 'references/more.md'])
    expect(note()).toEqual([])
    writeSkill('Changed.')
    await waitUntil(() => held.get('main/fake')?.files['SKILL.md']?.includes('Changed.') === true, { label: 'the copy to follow the source', timeoutMs: 5_000 })
    await setConnectionAgent('fake', 'main', false)
    expect(held.has('main/fake')).toBe(false)
  })

  test('one agent the runtime refuses does not stop the others, and is tried again', async () => {
    const real = adapter.skills
    let refuse = true
    const surface = { ...real, write: async (skill: Parameters<typeof real.write>[0], agentId?: string) => {
      if (refuse && agentId === 'helper') throw new Error('no')
      return real.write(skill, agentId)
    } }
    const server = startFakeServer()
    servers.push(server)
    writeConnections({ fake: entryFor(server) })
    writeSkill()
    await startConnections({
      fetch: nativeFetch,
      mainAgentId: async () => 'main',
      skills: { skills: () => surface as never, agentIds: async () => ['helper', 'main'] },
      watchIntervalMs: 25,
      recheckIntervalMs: 50,
    })
    await setConnectionAgent('fake', 'helper', true)
    expect(await skillOf('main')).not.toBeNull()
    expect(await skillOf('helper')).toBeNull()
    refuse = false
    await waitUntil(async () => (await skillOf('helper')) !== null, { label: 'the refused agent to be tried again', timeoutMs: 5_000 })
  })

  test('a connection with no skill folder works and places nothing', async () => {
    await connect(false)
    expect(listConnections()[0]).toMatchObject({ state: 'connected', skillNotes: [] })
    expect(await skillOf('main')).toBeNull()
    expect(existsSync(skillSource)).toBe(false)
  })

  test('while an install holds install-state, the switch and tools change at once and the skill follows after', async () => {
    await connect()
    let release: () => void = () => {}
    const held = holdNow(['install-state'], { title: 'a long install' }, () => new Promise<void>((resolve) => { release = resolve }))
    await waitUntil(() => existsSync(join(testHome, 'install.lock')), { label: 'the install to hold the lock' })

    await setConnectionAgent('fake', 'helper', true)
    expect(listConnections()[0]!.agents).toEqual(['helper', 'main'])
    expect(createRuntimeExecToolProvider().list('helper').some((t) => t.name === 'mcp__fake__echo')).toBe(true)
    expect(await skillOf('helper')).toBeNull()

    release()
    await held
    await waitUntil(async () => (await skillOf('helper')) !== null, { label: 'the skill to be placed once the lock is free', timeoutMs: 5_000 })
  })
})
