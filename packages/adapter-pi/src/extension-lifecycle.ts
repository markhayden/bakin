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

async function bounded(event: string, work: Promise<unknown>, logger: AdapterLogger | undefined, limitMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const limit = new Promise<'late'>((resolve) => {
    timer = setTimeout(() => resolve('late'), limitMs)
  })
  try {
    if (await Promise.race([work, limit]) === 'late') {
      logger?.warn('adapter-pi: extensions are still handling an event; going on without them', { event, limitMs })
    }
  } catch (err) {
    logger?.warn('adapter-pi: sending an event to extensions failed', { event, error: String(err) })
  } finally {
    clearTimeout(timer)
  }
}

export async function startExtensions(session: AgentSession, logger: AdapterLogger | undefined, limitMs = EXTENSION_EVENT_LIMIT_MS): Promise<void> {
  await bounded('session_start', session.bindExtensions({
    mode: 'print',
    onError: ({ extensionPath, event, error }) => {
      logger?.warn('adapter-pi: an extension failed handling an event', { extensionPath, event, error })
    },
  }), logger, limitMs)
}

export async function endExtensions(session: AgentSession, logger: AdapterLogger | undefined, limitMs = EXTENSION_EVENT_LIMIT_MS): Promise<void> {
  const runner = session.extensionRunner
  if (!runner.hasHandlers('session_shutdown')) return
  await bounded('session_shutdown', runner.emit({ type: 'session_shutdown', reason: 'quit' }), logger, limitMs)
}
