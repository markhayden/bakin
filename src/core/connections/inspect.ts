import { listConnectionTools, type ConnectionClientOptions } from './client'
import { readConnectionsFile } from './file'
import { ConnectionError, type ConnectionEntry, type ConnectionReport } from './types'

/** Ask one connected app for its tools and say what state it is in. */
export async function inspectConnection(entry: ConnectionEntry, opts: ConnectionClientOptions = {}): Promise<ConnectionReport> {
  try {
    const listing = await listConnectionTools(entry, opts)
    return { name: entry.name, url: entry.url, state: 'connected', ...listing }
  } catch (err) {
    const failure = err instanceof ConnectionError ? err : new ConnectionError('failed', String(err))
    return {
      name: entry.name,
      url: entry.url,
      state: failure.kind === 'refused' ? 'refused' : 'not_answering',
      message: failure.message,
      tools: [],
      leftOut: [],
    }
  }
}

/** Every connection in the file, each asked once. Unusable ones are reported and never called. */
export async function inspectConnections(opts: ConnectionClientOptions = {}): Promise<ConnectionReport[]> {
  const { usable, unusable } = readConnectionsFile()
  const reports = await Promise.all(usable.map((entry) => inspectConnection(entry, opts)))
  return [
    ...reports,
    ...unusable.map((u): ConnectionReport => ({ name: u.name, state: 'unusable', message: u.reason, tools: [], leftOut: [] })),
  ]
}
