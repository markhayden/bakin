/** The dev launcher's source watcher: sees source edits at any depth, and nothing in dependency or build folders. */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'bakin-test-watch-tree-')))
const contentDirMock = () => ({ getContentDir: () => root, getBakinPaths: () => ({ home: root, db: join(root, 'bakin.db') }) })
mock.module('../../src/core/content-dir', contentDirMock)
mock.module('../../packages/core/src/content-dir', contentDirMock)
mock.module('@bakin/adapter-openclaw/home', () => ({
  getOpenClawHome: () => join(root, 'openclaw'),
  getOpenClawPath: (...parts: string[]) => join(root, 'openclaw', ...parts),
  resetOpenClawHome: () => {},
}))

import { watchTree } from '../../scripts/dev-watch-tree'
import { waitUntil } from '../helpers/wait'

const seen: string[] = []
let watcher: ReturnType<typeof watchTree>

beforeAll(() => {
  for (const dir of ['tasks/lib/deep', 'tasks/node_modules/dep', 'tasks/dist']) mkdirSync(join(root, dir), { recursive: true })
  symlinkSync(join(root, 'tasks'), join(root, 'tasks/node_modules/loop'))
  watcher = watchTree(root, (path) => { seen.push(path) })
})

afterAll(() => {
  watcher.close()
  rmSync(root, { recursive: true, force: true })
})

describe('watchTree', () => {
  // macOS can deliver file events several seconds late when its event service is busy.
  test('reports a source edit at any depth, and nothing from node_modules or dist', async () => {
    const sources = [join(root, 'tasks/lib/deep/view.ts'), join(root, 'tasks/client.tsx')]
    let edit = 0
    await waitUntil(() => {
      edit++
      for (const path of ['tasks/node_modules/dep/index.js', 'tasks/dist/client.js']) writeFileSync(join(root, path), String(edit))
      for (const path of sources) writeFileSync(path, String(edit))
      return sources.every((path) => seen.includes(path))
    }, { label: 'both source edits to be seen', timeoutMs: 25_000, intervalMs: 250 })
    expect(seen.filter((path) => /node_modules|dist/.test(path))).toEqual([])
  }, 30_000)

  test('the launcher itself opens no per-file watcher', () => {
    expect(readFileSync(join(import.meta.dir, '../../scripts/dev.ts'), 'utf-8')).not.toMatch(/from 'chokidar'/)
  })
})
