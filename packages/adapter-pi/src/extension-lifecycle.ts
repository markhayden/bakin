/**
 * The session events pi's own CLI sends to extensions around a run. An SDK
 * host has to send them itself: without them an approved extension that sets
 * itself up in `session_start` loads and then does nothing.
 *
 * Bakin opens a session per turn, so extensions see a start and an end per
 * turn. An extension's failure or delay is logged and never fails the turn.
 */
import type { AgentSession } from '@earendil-works/pi-coding-agent'
import type { AdapterLogger } from '@bakin/core/adapters/runtime'

/** How long one event may hold a turn, or its thread, before Bakin goes on without it. */
export const EXTENSION_EVENT_LIMIT_MS = 10_000

type EventEnd = 'finished' | 'late' | 'cancelled'

async function bounded(event: string, work: Promise<unknown>, logger: AdapterLogger | undefined, limitMs: number, signal?: AbortSignal): Promise<EventEnd> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  const stop = new Promise<EventEnd>((resolve) => {
    timer = setTimeout(() => resolve('late'), limitMs)
    onAbort = () => resolve('cancelled')
    if (signal?.aborted) onAbort()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
  try {
    const end = await Promise.race([work.then((): EventEnd => 'finished'), stop])
    if (end === 'late') {
      logger?.warn('adapter-pi: extensions are still handling an event; going on without them', { event, limitMs })
    }
    return end
  } catch (err) {
    logger?.warn('adapter-pi: sending an event to extensions failed', { event, error: String(err) })
    return 'finished'
  } finally {
    clearTimeout(timer)
    if (onAbort) signal?.removeEventListener('abort', onAbort)
  }
}

export interface ExtensionStart {
  /** Set when the start outlived its limit, or its turn's cancellation. In an object, so awaiting the start doesn't await this. */
  unfinished?: Promise<unknown>
}

export async function startExtensions(
  session: AgentSession,
  logger: AdapterLogger | undefined,
  { signal, limitMs = EXTENSION_EVENT_LIMIT_MS }: { signal?: AbortSignal; limitMs?: number } = {},
): Promise<ExtensionStart> {
  const work = session.bindExtensions({
    mode: 'print',
    onError: ({ extensionPath, event, error }) => {
      logger?.warn('adapter-pi: an extension failed handling an event', { extensionPath, event, error })
    },
  })
  return await bounded('session_start', work, logger, limitMs, signal) === 'finished'
    ? {}
    : { unfinished: work.catch(() => undefined) }
}

/** Handlers run one after another, so the end waits for an unfinished start: no extension hears its end first. */
export async function endExtensions(
  session: AgentSession,
  logger: AdapterLogger | undefined,
  { start, limitMs = EXTENSION_EVENT_LIMIT_MS }: { start?: ExtensionStart; limitMs?: number } = {},
): Promise<void> {
  const runner = session.extensionRunner
  if (!runner.hasHandlers('session_shutdown')) return
  const work = (async () => {
    await start?.unfinished
    await runner.emit({ type: 'session_shutdown', reason: 'quit' })
  })()
  await bounded('session_shutdown', work, logger, limitMs)
}
