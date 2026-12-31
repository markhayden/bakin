/**
 * /api/connections — connected apps (outside tool servers an app connected
 * to Bakin) and which agents each one is on for.
 *
 *   GET  /api/connections                  what Settings shows. Never a token.
 *   POST /api/connections/check            look again now (Settings asks on open).
 *   PUT  /api/connections/:name/agents     { agentId, on } — the operator's switch.
 *
 * The switch is the operator's alone: the write goes through the same policy
 * as an approval decision, so an agent, an agent's tool call and a caller
 * that does not declare the operator are each refused before anything changes.
 */
import { z } from 'zod'
import { approvalProvenanceFromRequest } from '@bakin/core/approvals/provenance'
import { selectRuntimeMainAgent } from '@bakin/core/adapters/runtime/helpers'
import { ApprovalRefusedError } from '@/core/approvals/errors'
import { assertOperatorDecision } from '@/core/approvals/service'
import { getAppServices } from '@/core/app-services-store'
import { announceConnections, refreshConnectionsNow } from '@/core/connections/runner'
import { UnknownConnectionError, listConnections, setConnectionAgent } from '@/core/connections/service'

const switchBody = z.object({ agentId: z.string().min(1).max(128), on: z.boolean() })

export interface ConnectionsResponse {
  connections: Array<{
    name: string
    url?: string
    state: 'connected' | 'not_answering' | 'refused' | 'unusable'
    message?: string
    toolCount: number
    leftOut: Array<{ name: string; reason: string }>
    seenAt?: string
    /** The agents this connection is on for. */
    agents: string[]
    skillNotes: Array<{ agentId: string; reason: 'not_placed_by_bakin' | 'edited' }>
  }>
  /** Every agent, main agent first. */
  agents: Array<{ id: string; name: string; role?: string; main: boolean }>
}

async function roster(): Promise<ConnectionsResponse['agents']> {
  const agents = await getAppServices().runtime.agents.list()
  const mainId = selectRuntimeMainAgent(agents)?.id
  return agents
    .map((agent) => ({ id: agent.id, name: agent.name, ...(agent.role ? { role: agent.role } : {}), main: agent.id === mainId }))
    .sort((a, b) => Number(b.main) - Number(a.main) || a.name.localeCompare(b.name))
}

async function snapshot(): Promise<ConnectionsResponse> {
  return {
    connections: listConnections().map(({ tools, ...rest }) => ({ ...rest, toolCount: tools.length })),
    agents: await roster(),
  }
}

function fail(status: number, error: string): Response {
  return Response.json({ ok: false, error }, { status })
}

export async function handler(req: Request, url: URL): Promise<Response> {
  const [, , , name, action, ...extra] = url.pathname.split('/')
  if (!name && req.method === 'GET') return Response.json(await snapshot())
  if (name === 'check' && !action && req.method === 'POST') {
    await refreshConnectionsNow()
    return Response.json(await snapshot())
  }
  if (name && action === 'agents' && extra.length === 0 && req.method === 'PUT') {
    try {
      assertOperatorDecision(approvalProvenanceFromRequest(req))
    } catch (err) {
      if (err instanceof ApprovalRefusedError) return fail(403, err.message)
      throw err
    }
    const parsed = switchBody.safeParse(await req.json().catch(() => null))
    if (!parsed.success) return fail(400, parsed.error.issues[0]?.message ?? 'invalid request')
    let connection: string
    try {
      connection = decodeURIComponent(name)
    } catch {
      return fail(400, 'invalid connection name')
    }
    if (!(await roster()).some((agent) => agent.id === parsed.data.agentId)) return fail(404, `No agent with the id ${parsed.data.agentId}`)
    try {
      await setConnectionAgent(connection, parsed.data.agentId, parsed.data.on)
    } catch (err) {
      if (err instanceof UnknownConnectionError) return fail(404, err.message)
      throw err
    }
    announceConnections()
    return Response.json(await snapshot())
  }
  return fail(404, 'Not found')
}
