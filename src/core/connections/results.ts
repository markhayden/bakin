import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'fs'
import { randomUUID } from 'crypto'
import { join } from 'path'

import { getContentDir } from '../content-dir'
import { createLogger } from '../logger'
import { errorText } from './types'

const log = createLogger('connections')

const DAY_MS = 24 * 60 * 60 * 1000
const EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

/** Where images from tool results are kept: in Bakin's home, outside every agent's workspace. */
export function connectionResultsDir(): string {
  return join(getContentDir(), 'connection-results')
}

/** Remove saved images older than a day. */
export function sweepConnectionResults(now = Date.now()): void {
  let names: string[]
  try {
    names = readdirSync(connectionResultsDir())
  } catch {
    return // Nothing saved yet.
  }
  for (const name of names) {
    const path = join(connectionResultsDir(), name)
    try {
      if (now - statSync(path).mtimeMs > DAY_MS) rmSync(path, { force: true })
    } catch (err) {
      log.warn('Could not sweep a saved tool image', { error: errorText(err) })
    }
  }
}

function saveImage(data: string, mimeType: string): string {
  const dir = connectionResultsDir()
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  sweepConnectionResults()
  const path = join(dir, `${randomUUID()}.${EXTENSIONS[mimeType] ?? 'bin'}`)
  writeFileSync(path, Buffer.from(data, 'base64'), { mode: 0o600 })
  return path
}

/**
 * What an agent reads from a connected app's answer: its text, the path of
 * each image (saved to a file, since a tool result here is text), and a note
 * for anything else that could not be carried.
 */
export function renderConnectionResult(content: Array<Record<string, unknown>>): string {
  const lines: string[] = []
  const leftOut: string[] = []
  for (const item of content) {
    if (item.type === 'text' && typeof item.text === 'string') {
      lines.push(item.text)
    } else if (item.type === 'image' && typeof item.data === 'string') {
      const path = saveImage(item.data, typeof item.mimeType === 'string' ? item.mimeType : '')
      lines.push(`Image saved to ${path}`)
    } else {
      leftOut.push(typeof item.type === 'string' ? item.type : 'unknown')
    }
  }
  if (leftOut.length > 0) lines.push(`(Part of the result could not be carried and was left out: ${leftOut.join(', ')}.)`)
  return lines.join('\n')
}
