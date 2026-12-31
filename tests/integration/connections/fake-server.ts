/**
 * A canned outside tool server (MCP over HTTP, JSON answers) for connection
 * tests, the way fake-provider.ts stands in for a model provider. It speaks
 * just enough of the protocol for the SDK's client: initialize, tools/list,
 * tools/call. Everything it was sent is recorded.
 */
const nativeFetch = (Bun as unknown as { fetch: typeof fetch }).fetch
const bunServe = (Bun as unknown as {
  serve: (opts: {
    port: number
    hostname: string
    fetch: (req: Request) => Promise<Response>
    error?: (err: Error) => Response
  }) => { port: number; stop: (force?: boolean) => void }
}).serve
// The happy-dom preload replaces global Response; Bun.serve needs the native one.
const NativeResponse = (await nativeFetch('data:text/plain,x')).constructor as typeof Response

export { nativeFetch }

export interface FakeTool {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
  /** What a call answers. Defaults to echoing its inputs as text. */
  result?: (args: Record<string, unknown>) => { content: Array<Record<string, unknown>>; isError?: boolean }
}

export interface FakeServerRequest {
  method: string
  headers: Record<string, string>
  rpc?: string
  params?: Record<string, unknown>
}

export interface FakeServer {
  url: string
  port: number
  token: string
  requests: FakeServerRequest[]
  /** Calls to tools/call, in order. */
  calls: Array<{ name: string; args: Record<string, unknown> }>
  tools: FakeTool[]
  /** When set, every POST is answered with this status and JSON body. */
  refuse: { status: number; body: Record<string, unknown> } | null
  /** When set, a tools/call POST is accepted and then answered by this instead. */
  onCall: ((req: Request) => Response | Promise<Response>) | null
  /** While set, `tools/list` waits for it before answering. */
  holdList: Promise<void> | null
  stop: () => void
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new NativeResponse(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } })
}

export const ECHO_TOOL: FakeTool = {
  name: 'echo',
  description: 'Says back what it was given.',
  inputSchema: { type: 'object', properties: { text: { type: 'string', description: 'What to say back.' } }, required: ['text'] },
}

export function startFakeServer(opts: { tools?: FakeTool[]; token?: string; port?: number } = {}): FakeServer {
  const state: FakeServer = {
    url: '',
    port: 0,
    token: opts.token ?? 'fake-token-do-not-log',
    requests: [],
    calls: [],
    tools: opts.tools ?? [ECHO_TOOL],
    refuse: null,
    onCall: null,
    holdList: null,
    stop: () => undefined,
  }
  const server = bunServe({
    port: opts.port ?? 0,
    hostname: '127.0.0.1',
    // A test may end a response on purpose; that is not this server failing.
    error: () => new NativeResponse(null, { status: 500 }),
    async fetch(req: Request) {
      const headers: Record<string, string> = {}
      req.headers.forEach((value, key) => { headers[key.toLowerCase()] = value })
      if (req.method !== 'POST') {
        state.requests.push({ method: req.method, headers })
        return new NativeResponse(null, { status: 405 })
      }
      const body = (await req.clone().json()) as { id?: number; method?: string; params?: Record<string, unknown> }
      state.requests.push({ method: req.method, headers, rpc: body.method, params: body.params })
      if (state.refuse) return json(state.refuse.body, state.refuse.status)
      if (headers.authorization !== `Bearer ${state.token}`) return json({ code: 'not_connected', message: 'This agent is not connected.' }, 401)
      const answer = (result: unknown) => json({ jsonrpc: '2.0', id: body.id, result })
      switch (body.method) {
        case 'initialize':
          return answer({
            protocolVersion: (body.params?.protocolVersion as string) ?? '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'fake', version: '0.0.0' },
          })
        case 'tools/list':
          if (state.holdList) await state.holdList
          return answer({
            tools: state.tools.map((t) => ({
              name: t.name,
              description: t.description,
              inputSchema: 'inputSchema' in t ? t.inputSchema : { type: 'object', properties: {} },
            })),
          })
        case 'tools/call': {
          const name = String(body.params?.name)
          const args = (body.params?.arguments ?? {}) as Record<string, unknown>
          state.calls.push({ name, args })
          if (state.onCall) return state.onCall(req)
          const tool = state.tools.find((t) => t.name === name)
          if (!tool) return json({ jsonrpc: '2.0', id: body.id, error: { code: -32602, message: `Unknown tool: ${name}` } })
          return answer(tool.result ? tool.result(args) : { content: [{ type: 'text', text: JSON.stringify(args) }] })
        }
        default:
          // Notifications and anything else: accepted, nothing to say.
          return new NativeResponse(null, { status: 202 })
      }
    },
  })
  state.port = server.port
  state.url = `http://127.0.0.1:${server.port}/mcp`
  state.stop = () => server.stop(true)
  return state
}

export { NativeResponse }
