/**
 * One recursive OS watch per source folder. chokidar adds a watch per file and
 * folder, and on macOS Bun registers each with the system's file-event service.
 * With ~1,000 source files and that service busy (~0.25 s a watch), `bun run dev`
 * froze for minutes before its server started.
 */
import { watch, type FSWatcher } from 'node:fs'
import { join } from 'node:path'

const IGNORED_RE = /(^|[\\/])(node_modules|\.git|dist)([\\/]|$)/

export interface WatchTreeOptions {
  recursive?: boolean
  onError?: (err: Error) => void
}

/** Calls `onPath` with the absolute path of anything added, changed, or removed under `root`. */
export function watchTree(root: string, onPath: (path: string) => void, { recursive = true, onError }: WatchTreeOptions = {}): FSWatcher {
  const watcher = watch(root, { recursive }, (_event, name) => {
    if (!name || IGNORED_RE.test(name)) return
    onPath(join(root, name))
  })
  if (onError) watcher.on('error', onError)
  return watcher
}
