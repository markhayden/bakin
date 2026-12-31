import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { z } from 'zod'

import { ConnectionError, type ConnectionEntry, type ConnectionListing, type ConnectionTool, type FetchLike, type LeftOutTool, type ToolInputShape } from './types'

const LIST_TIMEOUT_MS = 5_000
const CALL_TIMEOUT_MS = 5 * 60_000
const TOOL_NAME_RE = /^[A-Za-z0-9_-]+$/
const MAX_TOOL_NAME = 64
/** What Bun and Node report when nothing is listening at the address. */
const NOT_LISTENING_CODES = new Set(['ConnectionRefused', 'ECONNREFUSED', 'ECONNRESET_BEFORE_CONNECT'])

const ToolsPageSchema = z.object({
  // Each read by itself below: one that makes no sense leaves that tool out, not the page.
  tools: z.array(z.unknown()),
  nextCursor: z.string().optional(),
})

const ToolSchema = z.object({
  name: z.string().min(1),
  description: z.string().nullish(),
  inputSchema: z.unknown().optional(),
})

function nameOf(raw: unknown): string {
  const name = (raw as { name?: unknown } | null)?.name
  return typeof name === 'string' && name ? name : '(no name)'
}

export interface ConnectionClientOptions {
  fetch?: FetchLike
}

export interface ConnectionCallResult {
  isError: boolean
  content: Array<Record<string, unknown>>
}

function notListening(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code
  const cause = (err as { cause?: { code?: unknown } } | null)?.cause?.code
  return [code, cause].some((c) => typeof c === 'string' && NOT_LISTENING_CODES.has(c))
}

const RefusalSchema = z.object({
  message: z.string().optional(),
  error: z.object({ message: z.string().optional() }).optional(),
})

/** The server's own words for why it refused, shown as sent. */
async function refusalMessage(res: Response): Promise<string> {
  const text = await res.text().catch(() => '')
  let words: string | undefined
  try {
    const body = RefusalSchema.safeParse(JSON.parse(text))
    words = body.success ? [body.data.message, body.data.error?.message].map((said) => said?.trim()).find(Boolean) : undefined
  } catch {
    // Not JSON: the plain status says it.
  }
  return words || `The app refused the request (HTTP ${res.status}).`
}

/**
 * The fetch every request to a connected app goes through. It never follows a
 * redirect (the transport would send a call again), never adds a browser
 * origin, and turns what the server did into one typed failure.
 */
function guardedFetch(base: FetchLike): FetchLike {
  return async (input, init) => {
    let res: Response
    try {
      res = await base(input, { ...init, redirect: 'manual' })
    } catch (err) {
      if (err instanceof ConnectionError) throw err
      if (notListening(err)) throw new ConnectionError('not_answering', 'Nothing is answering at its address.')
      throw new ConnectionError('failed', err instanceof Error ? err.message : String(err))
    }
    const method = (init?.method ?? 'GET').toUpperCase()
    if (method !== 'POST') return res
    if (res.status === 401 || res.status === 403) throw new ConnectionError('refused', await refusalMessage(res))
    if (res.status >= 300 && res.status < 400) throw new ConnectionError('failed', 'The app answered with a redirect, which Bakin does not follow.')
    return res
  }
}

async function withClient<T>(entry: ConnectionEntry, opts: ConnectionClientOptions, run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ name: 'bakin', version: '1.0.0' })
  const transport = new StreamableHTTPClientTransport(new URL(entry.url), {
    fetch: guardedFetch(opts.fetch ?? (globalThis.fetch as FetchLike)) as typeof fetch,
    requestInit: { headers: { Authorization: `Bearer ${entry.token}` } },
  })
  try {
    await client.connect(transport, { timeout: LIST_TIMEOUT_MS })
    return await run(client)
  } catch (err) {
    if (err instanceof ConnectionError) throw err
    throw new ConnectionError('failed', err instanceof Error ? err.message : String(err))
  } finally {
    await client.close().catch(() => undefined)
  }
}

/** The zod shape of a tool's inputs, or null when they are not a plain object of named inputs. */
export function toolInputShape(inputSchema: Record<string, unknown>): ToolInputShape | null {
  if (inputSchema.type !== 'object') return null
  try {
    const schema = z.fromJSONSchema(inputSchema as Parameters<typeof z.fromJSONSchema>[0])
    return schema instanceof z.ZodObject ? (schema.shape as ToolInputShape) : null
  } catch {
    return null
  }
}

export function connectionToolName(connection: string, tool: string): string {
  return `mcp__${connection}__${tool}`
}

function sortTool(connection: string, tool: { name: string; description?: string | null; inputSchema?: unknown }): ConnectionTool | LeftOutTool {
  const name = connectionToolName(connection, tool.name)
  if (!TOOL_NAME_RE.test(tool.name)) return { name: tool.name, reason: 'Its name has characters a model provider rejects.' }
  if (name.length > MAX_TOOL_NAME) return { name: tool.name, reason: `Its name is over ${MAX_TOOL_NAME} characters once prefixed.` }
  const inputs = tool.inputSchema
  if (typeof inputs !== 'object' || inputs === null || Array.isArray(inputs) || !toolInputShape(inputs as Record<string, unknown>)) {
    return { name: tool.name, reason: 'Its inputs are not a plain list of named inputs.' }
  }
  return { name, remoteName: tool.name, description: tool.description ?? '', inputSchema: inputs as Record<string, unknown> }
}

/** Ask a connected app which tools it offers. Throws a ConnectionError when it doesn't answer. */
export async function listConnectionTools(entry: ConnectionEntry, opts: ConnectionClientOptions = {}): Promise<ConnectionListing> {
  return withClient(entry, opts, async (client) => {
    const listing: ConnectionListing = { tools: [], leftOut: [] }
    let cursor: string | undefined
    do {
      // Asked through `request` with a loose shape: the SDK's own listTools
      // rejects the whole page when one tool's inputs are not an object, and
      // one odd tool must not hide the rest.
      const page = await client.request(
        { method: 'tools/list', ...(cursor ? { params: { cursor } } : {}) },
        ToolsPageSchema,
        { timeout: LIST_TIMEOUT_MS },
      )
      for (const raw of page.tools) {
        const tool = ToolSchema.safeParse(raw)
        if (!tool.success) {
          listing.leftOut.push({ name: nameOf(raw), reason: 'It is not described the way a tool is.' })
          continue
        }
        const sorted = sortTool(entry.name, tool.data)
        if ('reason' in sorted) listing.leftOut.push(sorted)
        else listing.tools.push(sorted)
      }
      cursor = page.nextCursor
    } while (cursor)
    return listing
  })
}

/** Call one tool. Never retried here: only the caller knows whether nothing was sent. */
export async function callConnectionTool(
  entry: ConnectionEntry,
  remoteName: string,
  args: Record<string, unknown>,
  opts: ConnectionClientOptions = {},
): Promise<ConnectionCallResult> {
  return withClient(entry, opts, async (client) => {
    const result = await client.callTool({ name: remoteName, arguments: args }, undefined, { timeout: CALL_TIMEOUT_MS })
    return {
      isError: result.isError === true,
      content: Array.isArray(result.content) ? (result.content as Array<Record<string, unknown>>) : [],
    }
  })
}
