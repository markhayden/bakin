/**
 * The concurrent-dispatch engine: budget gating, run claiming, the in-flight
 * turn registry + concurrency caps, the ladder-redispatch counter, and
 * fireDispatchTurn (fire a send + reconcile on settle). Extracted from
 * dispatch.ts.
 *
 * Owns turn REGISTRATION (the registry map itself lives in the leaf module
 * `dispatch-registry.ts` so task-store/watchdog can reach the abort surface
 * without importing this fire-core) and the `pendingLadderRedispatches`
 * counter — the counter is mutated ONLY here, via scheduleLadderRedispatch().
 * fireDispatchTurn's settle handlers serialize on the single withStateLock from
 * dispatch-state. turns ↔ session-death is an intentional runtime-only cycle
 * (fireDispatchTurn calls reconcileRejectedDispatch; handleSessionDeath calls
 * scheduleLadderRedispatch) — all accesses are inside function bodies.
 */
import { createLogger } from './logger'
import { getSettings } from './settings'
import { appendAudit } from './audit'
import { getAppServices } from './app-services-store'
import { RuntimeError, RuntimeTurnError, type AgentRuntimeAdapter, type ChatChunk, type MessageResult } from '@bakin/core/adapters/runtime'
import { claimNextRun, getLiveRun, loseRun, settleRun, openBudgetIncident, resolveExpiredBudgetIncidents, findOpenCapIncident, type ClaimNextRunResult } from './execution-ledger'
import { bumpRunHeartbeat, stepExecKey } from './task-liveness'
import { meterAgentTurn } from './agent-cost'
import { classifyDispatchWorkClass, resolveTurnModel, type DispatchWorkClass, type ResolvedTurn, type RouteSource, type RoutingConfig, type WorkClass } from './model-routing'
import { getModelEligibility, resolveCatalogId, type EligibilityReport, type IneligibleReason } from './model-eligibility'
import { mapModelToCatalog } from './model-selections'
import { evaluateBudget, ruleMatchesTurn, dayStartMs, monthStartMs, type BudgetPolicy, type BudgetDecision, type TurnBillingContext } from './budget'
import { assembleBudgetSpend, type BudgetSpendFacets } from './budget-spend'
import { getBootId } from './boot-id'
import { getHookRegistry } from '@bakin/core/hooks/hook-registry-singleton'
import { clearDependency as clearStoredDependency, moveTask as moveStoredTask } from './task-store'
import { formatDispatchError } from './dispatch-failures'
import type { DispatchTask, ConcurrencyGate } from './dispatch-types'
import { withStateLock, loadDispatchState, saveDispatchState } from './dispatch-state'
import { findDispatchTaskSnapshot, isCompleteColumn, tryAddTaskLog } from './dispatch-board'
import { reconcileRejectedDispatch } from './dispatch-session-death'
import { allocateRunWorkspace, readRunSidecar, removeRunWorkspace, setRunWorkspaceRepo, settleRunWorkspace } from './run-workspace'
import { addRunWorktree, removeRunWorktree } from './git-worktree'
import { resolveRepoBinding } from './repo-binding'

/** Stream chunks bump the run heartbeat at most once per window (one ledger write, not one per token). */
const STREAM_HEARTBEAT_INTERVAL_MS = 30_000

const log = createLogger('dispatch-turns')
const hooks = () => getHookRegistry()

/**
 * Task-work sends get a per-dispatch session: a fresh, deterministic
 * threadId per attempt so context can't accumulate across tasks, forensics
 * knows exactly which provider session to inspect, and a corrective
 * re-dispatch never replays a dead session's bloated context. Notification
 * sends (orchestrator/watchdog/doctor) deliberately stay in the agent's
 * default session and don't go through here.
 */
async function sendDispatchMessage(agentId: string, content: string, threadId: string, routing?: ResolvedTurn, signal?: AbortSignal, onActivity?: (chunk: ChatChunk) => void, runWorkspace?: string): Promise<MessageResult> {
  return getAppServices().runtime.messaging.send({
    agentId,
    content,
    threadId,
    ...(routing?.model ? { model: routing.model } : {}),
    ...(routing?.thinking ? { thinking: routing.thinking } : {}),
    ...(signal ? { signal } : {}),
    ...(onActivity ? { onActivity } : {}),
    // Per-run isolation cwd — set ONLY here, only for dispatch turns on
    // isolated runtimes (same-agent-concurrency D2). Chat and system sends
    // never carry it.
    ...(runWorkspace ? { runWorkspace } : {}),
    // Typed contract field (T29) — core policy never rides the metadata bag.
    oversizedOutputBytes: getSettings().dispatch.oversizedOutputBytes,
  })
}

/**
 * The active runtime's same-agent concurrency mode, cached per process:
 * capability declarations are static per adapter, and a completed runtime
 * switch requires a server restart anyway. Unreachable/undeclared reads
 * fail SAFE to 'serialized' (per-agent cap clamps to 1) without caching,
 * so a late-initializing runtime is re-probed next dispatch.
 */
let sameAgentTurnsModeCache: 'isolated' | 'serialized' | undefined
export function resetSameAgentTurnsModeCache(): void {
  sameAgentTurnsModeCache = undefined
  concurrencyClampAudited = false
}
export async function getSameAgentTurnsMode(): Promise<'isolated' | 'serialized'> {
  if (sameAgentTurnsModeCache) return sameAgentTurnsModeCache
  try {
    sameAgentTurnsModeCache = (await getAppServices().runtime.capabilities()).concurrency.sameAgentTurns
    return sameAgentTurnsModeCache
  } catch {
    return 'serialized'
  }
}

/**
 * Clamp-and-warn (thinking-level precedent, never a silent drop): when
 * settings ask for per-agent parallelism a serialized runtime can't isolate,
 * audit it — once per boot, not per turn (the clamp is a standing condition,
 * not an event stream).
 */
let concurrencyClampAudited = false
export function auditConcurrencyClampIfNeeded(contentDir: string, mode: 'isolated' | 'serialized'): void {
  if (concurrencyClampAudited || mode === 'isolated') return
  if (getSettings().dispatch.maxTurnsPerAgent <= 1) return
  concurrencyClampAudited = true
  appendAudit(contentDir, 'dispatch.concurrency_clamped', 'dispatch', {
    requested: getSettings().dispatch.maxTurnsPerAgent,
    effective: 1,
    reason: 'runtime declares concurrency.sameAgentTurns: serialized — per-run isolation unavailable',
  })
  log.warn('Per-agent concurrency clamped to 1: active runtime cannot isolate same-agent turns', {
    requested: getSettings().dispatch.maxTurnsPerAgent,
  })
}

/**
 * Live turn activity: the adapter's best-effort onActivity tap (tool/status
 * chunks, T8) broadcast straight to SSE — EPHEMERAL by design. Never
 * persisted: no task log, no audit, no heartbeat bump — the durable record
 * of a turn stays the ledger run + the agent's own progress logs. Rides the
 * ephemeral broadcast (no replay buffer, no event id) so a long turn can
 * never evict durable events from the reconnect window. Chunks arrive
 * classified, with previews redacted by BOTH adapters (redactSensitiveText),
 * and sparse upstream (tool phases + a once-per-turn thinking status), so no
 * additional throttling here.
 */
export interface TurnActivityEvent extends Record<string, unknown> {
  type: 'turn-activity'
  taskId: string
  /** Nested-workflow child board task the step turn serves, when present. */
  childTaskId?: string
  agentId: string
  /** The ledger run id (== threadId) of the turn producing the activity. */
  runId: string
  chunk: { type: ChatChunk['type']; content?: string; data?: unknown }
  ts: string
}

function broadcastTurnActivity(event: TurnActivityEvent): void {
  const fn = (globalThis as { __bakinBroadcastEphemeral?: (data: Record<string, unknown>) => void }).__bakinBroadcastEphemeral
  if (fn) fn(event)
}

// Fail-closed (ledger unreadable) can't write a durable incident — the
// ledger IS the incident store — so its audit keeps a small in-memory
// once-per-window latch to avoid per-task spam. Every readable-ledger breach
// debounces durably via the budget_incidents UNIQUE instead.
const failClosedAuditedWindows = new Set<number>()

// Kill-switch audit latch: one `dispatch.paused` row per activation (the
// transition matters, not every deferred task). Re-arms on unpause; a
// restart re-audits an active switch — harmless and honest.
let killSwitchAudited = false

/**
 * The global kill switch (settings.dispatch.paused): pauses ALL Bakin-
 * initiated task dispatch (and billed media via gateBilledMediaCall). The
 * operator's break-glass control — independent of budget caps. Watchdog/
 * doctor health probes stay allowed (documented boundary).
 */
export function dispatchPaused(contentDir: string): boolean {
  const paused = getSettings().dispatch.paused
  if (paused && !killSwitchAudited) {
    killSwitchAudited = true
    appendAudit(contentDir, 'dispatch.paused', 'system', { reason: 'dispatch_paused' })
  }
  if (!paused) killSwitchAudited = false
  return paused
}

// Per-agent pause audit latch: one `dispatch.agent_paused` row per activation per agent.
const agentPauseAudited = new Set<string>()

/**
 * Per-agent containment (settings.dispatch.pausedAgents, self-healing 1.4b
 * row 50): holds Bakin-initiated dispatch for ONE agent while the others
 * run on — the runaway-usage card's "Pause dispatch for this agent". Health
 * probes and the operator's own chats are not dispatch and stay allowed.
 */
export function agentDispatchPaused(agentId: string, contentDir: string): boolean {
  const paused = (getSettings().dispatch.pausedAgents ?? []).includes(agentId)
  if (paused && !agentPauseAudited.has(agentId)) {
    agentPauseAudited.add(agentId)
    appendAudit(contentDir, 'dispatch.agent_paused', agentId, { reason: 'agent_paused', agentId })
  }
  if (!paused) agentPauseAudited.delete(agentId)
  return paused
}

/**
 * Per-cycle memo for the spend engine: the facets are identical for every
 * task evaluated in one dispatch cycle (costs are only recorded on settle,
 * after the loop), so one assembly serves the whole cycle.
 */
export interface BudgetSpendMemo {
  facets?: Promise<BudgetSpendFacets>
  /** Local day-start the memoized facets were assembled in — a cycle that
   *  straddles midnight must NOT gate post-midnight tasks on pre-midnight
   *  windows (the old spendCache keyed on window start for the same reason). */
  dayStartMs?: number
}

/**
 * Consult the budget policy before a dispatch claims a run. allow / warn /
 * defer; warn and defer are audited (debounced per window). Spend comes from
 * the shared engine (assembleBudgetSpend) — attributed run_costs PLUS the
 * unattributed usage.db delta (total-observed basis, spec V4). FAIL-CLOSED:
 * if the spend ledger can't be read, defer — consistent with the ledger's
 * existing posture. No policy (plugin absent / empty) → allow.
 */
/** The fail-closed pseudo-rule when the spend ledger is unreadable. */
const FAIL_CLOSED_DECISION: BudgetDecision = {
  action: 'defer',
  cause: 'spend_evidence_unavailable',
  rule: { scope: 'global', lane: 'metered' },
  window: 'daily',
  unit: 'usd_micros',
  spentValue: 0,
  capValue: 0,
}

/** The limits policy itself is unreadable — fail closed, name the cause (S13). */
const POLICY_UNAVAILABLE_DECISION: BudgetDecision = { action: 'defer', cause: 'budget_policy_unavailable' }

// The missing-policy fail-closed state is a standing condition, not an event
// stream: ONE `budget.policy_unavailable` audit row per local day window
// (the same latch discipline as the ledger-unavailable case above).
const policyUnavailableAuditedWindows = new Set<number>()
function auditPolicyUnavailableOnce(contentDir: string, agentId: string, reason: string): void {
  const windowStart = dayStartMs(Date.now())
  if (policyUnavailableAuditedWindows.has(windowStart)) return
  policyUnavailableAuditedWindows.add(windowStart)
  appendAudit(contentDir, 'budget.policy_unavailable', agentId, { reason, window: 'daily' })
}

export async function budgetGate(
  agentId: string,
  contentDir: string,
  spendMemo?: BudgetSpendMemo,
  /** Model the turn is routed to (explicit override); omit = agent default.
   *  `billedMedia` marks a billed media call: its lane resolves from
   *  provider-level overrides, then `lane` (what the runtime says about the
   *  provider serving it) — the agent's CHAT auth (subscription) must never
   *  reclassify image dollars. */
  prospect?: { model?: string; billedMedia?: boolean; lane?: 'metered' | 'subscription' },
): Promise<BudgetDecision> {
  // The limits policy is the spend plugin's. An absent or throwing hook is
  // NOT "no limits" — it is "we cannot know", and money fails closed (S13):
  // a crash mid-upgrade or a plugin that failed to activate never runs
  // uncapped. The health-owned spend.policy-available check names it.
  let policy: BudgetPolicy | undefined
  try {
    if (!hooks().has('spend.getBudgetPolicy')) {
      log.error('Budget policy hook is not registered; deferring (fail-closed)', undefined, { agentId })
      auditPolicyUnavailableOnce(contentDir, agentId, 'hook_unregistered')
      return POLICY_UNAVAILABLE_DECISION
    }
    policy = (await hooks().invoke<BudgetPolicy>('spend.getBudgetPolicy', {})) ?? undefined
  } catch (err) {
    log.error('Budget policy read failed; deferring (fail-closed)', err, { agentId })
    auditPolicyUnavailableOnce(contentDir, agentId, err instanceof Error ? err.message : String(err))
    return POLICY_UNAVAILABLE_DECISION
  }
  const now = Date.now()

  // Lazy window rollover runs even with NO rules — deleting every rule must
  // not strand yesterday's open defer-mode incidents in the banner forever.
  try {
    resolveExpiredBudgetIncidents({ dailyWindowStartMs: dayStartMs(now), monthlyWindowStartMs: monthStartMs(now), now })
  } catch (err) {
    log.warn('Budget incident rollover sweep failed', { err: err instanceof Error ? err.message : String(err) })
  }

  if (!policy?.rules?.length) return { action: 'allow' }

  // Billing context of the prospective turn — provider + lane let provider-
  // scoped and subscription-lane rules match. Unresolvable (plugin absent /
  // hook error) → metered lane, no provider: dollar rules still gate.
  const turn: TurnBillingContext = { agent: agentId, model: prospect?.model }
  try {
    const billing = await hooks().invoke<{ provider?: string; lane?: 'metered' | 'subscription'; model?: string | null }>(
      'spend.resolveBilling',
      {
        // Billed media: provider-keyed lane only — omit agentId so the
        // agent's chat-auth detection can't reclassify image dollars.
        ...(prospect?.billedMedia ? {} : { agentId }),
        ...(prospect?.model ? { model: prospect.model } : {}),
        ...(prospect?.lane ? { lane: prospect.lane } : {}),
      },
    )
    if (billing) {
      turn.provider = billing.provider
      turn.lane = billing.lane
      turn.model = billing.model ?? turn.model
    }
  } catch (err) {
    log.warn('Billing resolution failed; gating as metered', { agentId, err: err instanceof Error ? err.message : String(err) })
  }

  // PAUSE mode: a matching rule whose cap incident is still live blocks the
  // turn regardless of current spend — the rollover sweep above never
  // touches pause-mode rows, so this holds past the window until a human
  // resolves (raise / resume). Checked before the spend assembly: post-
  // rollover spend is under cap by definition.
  for (const rule of policy.rules) {
    if (rule.atCap !== 'pause' || !ruleMatchesTurn(rule, turn)) continue
    try {
      const blocking = findOpenCapIncident({ scope: rule.scope, scopeId: rule.scopeId, lane: rule.lane })
      if (blocking) {
        return {
          action: 'defer',
          cause: 'open_pause_incident',
          rule,
          window: blocking.window,
          unit: blocking.unit,
          spentValue: blocking.spentValue,
          capValue: blocking.capValue,
        }
      }
    } catch (err) {
      log.error('Pause-incident probe failed; deferring (fail-closed)', err, { agentId })
      return FAIL_CLOSED_DECISION
    }
  }

  let facets: BudgetSpendFacets
  try {
    const windowStart = dayStartMs(now)
    const memoValid = spendMemo?.facets !== undefined && spendMemo.dayStartMs === windowStart
    const pending = memoValid ? spendMemo!.facets! : assembleBudgetSpend(now)
    if (spendMemo) {
      spendMemo.facets = pending
      spendMemo.dayStartMs = windowStart
    }
    facets = await pending
  } catch (err) {
    log.error('Budget spend read failed; deferring (fail-closed)', err, { agentId })
    const windowStart = dayStartMs(now)
    if (!failClosedAuditedWindows.has(windowStart)) {
      failClosedAuditedWindows.add(windowStart)
      appendAudit(contentDir, 'budget.deferred', agentId, { scope: 'global', window: 'daily', reason: 'ledger-unavailable' })
    }
    return FAIL_CLOSED_DECISION
  }

  const decision = evaluateBudget({ policy, turn, facets })
  if (decision.action !== 'allow') {
    if (decision.cause === 'spend_evidence_incomplete' || decision.cause === 'spend_evidence_unavailable') {
      recordSpendEvidenceDeferral(contentDir, agentId, decision, facets)
    } else if (decision.cause === 'threshold') {
      recordBudgetBreach(contentDir, agentId, decision, facets)
    }
  }
  return decision
}

// Evidence gaps can heal as soon as a later runtime result reports usage, so
// unlike a real cap breach they must not open a durable "cap reached"
// incident. They are still audited once per rule/window for observability.
const incompleteSpendEvidenceAudits = new Set<string>()

function recordSpendEvidenceDeferral(
  contentDir: string,
  agentId: string,
  decision:
    | Extract<BudgetDecision, { cause: 'spend_evidence_incomplete' }>
    | Extract<BudgetDecision, { cause: 'spend_evidence_unavailable' }>,
  facets: BudgetSpendFacets,
): void {
  const windowStart = decision.window === 'monthly' ? facets.monthly.startMs : facets.daily.startMs
  const key = JSON.stringify([
    contentDir,
    windowStart,
    decision.window,
    decision.rule.scope,
    decision.rule.scopeId ?? '',
    decision.rule.lane,
  ])
  if (incompleteSpendEvidenceAudits.has(key)) return
  try {
    appendAudit(contentDir, 'budget.deferred', agentId, {
      scope: decision.rule.scope,
      ...(decision.rule.scopeId ? { scopeId: decision.rule.scopeId } : {}),
      lane: decision.rule.lane,
      window: decision.window,
      unit: decision.unit,
      reason: decision.cause === 'spend_evidence_unavailable'
        ? 'spend-evidence-unavailable'
        : 'spend-evidence-incomplete',
      knownSpentValue: decision.spentValue,
      capValue: decision.capValue,
      ...(decision.cause === 'spend_evidence_incomplete'
        ? { unknownEvidenceCount: decision.unknownEvidenceCount }
        : {}),
    })
    incompleteSpendEvidenceAudits.add(key)
  } catch (err) {
    log.error('Failed to audit incomplete spend evidence deferral', err, { agentId })
  }
}

/**
 * Open (idempotently) the durable cap incident for a breach and audit it
 * exactly once per (rule identity, window) — the budget_incidents UNIQUE is
 * the restart-safe debounce. Delivery is NOT done here: the row lands with
 * notified_at NULL and the one delivery worker (spend-observer
 * deliverPending) sends it, so a crash between open and send is recovered
 * and the observer's own open of the same incident cannot double-alert.
 * Never throws into the gate.
 */
function recordBudgetBreach(
  contentDir: string,
  agentId: string,
  decision: Extract<BudgetDecision, { cause: 'threshold' }>,
  facets: BudgetSpendFacets,
): void {
  try {
    const windowStart = decision.window === 'monthly' ? facets.monthly.startMs : facets.daily.startMs
    const incident = openBudgetIncident({
      scope: decision.rule.scope,
      scopeId: decision.rule.scopeId,
      lane: decision.rule.lane,
      window: decision.window,
      windowStartMs: windowStart,
      kind: 'cap',
      unit: decision.unit,
      capValue: decision.capValue,
      spentValue: decision.spentValue,
      atCap: decision.rule.atCap ?? 'defer',
      openedAt: Date.now(),
    })
    if (!incident.opened) return
    // The lifecycle audit (`budget.incident_opened`) is the same row the
    // observer writes when IT opens one — history does not depend on which
    // path saw the threshold first; `budget.deferred` below is the turn hold.
    void import('./spend-observer').then((m) => m.auditIncidentOpened({
      incidentId: incident.id, source: 'gate', scope: decision.rule.scope, scopeId: decision.rule.scopeId, lane: decision.rule.lane,
      window: decision.window, unit: decision.unit, spentValue: decision.spentValue, capValue: decision.capValue, atCap: decision.rule.atCap ?? 'defer',
    })).catch((err: unknown) => log.warn('incident_opened audit failed', { err: err instanceof Error ? err.message : String(err) }))
    appendAudit(contentDir, 'budget.deferred', agentId, {
      incidentId: incident.id,
      scope: decision.rule.scope,
      ...(decision.rule.scopeId ? { scopeId: decision.rule.scopeId } : {}),
      lane: decision.rule.lane,
      window: decision.window,
      unit: decision.unit,
      spentValue: decision.spentValue,
      capValue: decision.capValue,
    })
    // Deliver now rather than at the next tick — detached, from durable rows.
    void import('./spend-observer').then((m) => m.deliverPending()).catch((err: unknown) => {
      log.error('Budget incident delivery kick failed', err, { incidentId: incident.id })
    })
  } catch (err) {
    log.error('Failed to record budget breach incident', err, { agentId })
  }
}

/** Why a turn was held before the claim (D31). */
export type PreDispatchHold =
  | { reason: 'kill_switch' }
  | { reason: 'agent_paused'; agentId: string }
  | { reason: 'budget'; decision: BudgetDecision }
  | { reason: 'model_not_eligible'; ref: string; model: string; code: IneligibleReason; detail: string; /** Same model id under a credentialed provider, when one exists (the #907 fix). */ proposal: string | null }

export interface PreDispatchProspect {
  /** The routed per-turn model, when a route/tag applies (undefined = inherit). */
  model?: string
  /** Where the routed model came from — decides which selection ref a hold names. */
  routeSource?: RouteSource
  /** The work class the route was resolved for (ref `route:<class>` when source is 'class') — a dispatch class, or a system class such as `team-routing` whose turn the main agent fires. */
  workClass?: WorkClass
  /** For the audit row; holds are audited once per (task, model). */
  taskId?: string
}

const ELIGIBILITY_MEMO_MS = 15_000
const eligibilityMemo = new Map<string, { at: number; report: Promise<EligibilityReport> }>()
const modelHoldAudits = new Set<string>()

/** Test-only: drop the per-agent eligibility memo. */
export function _resetModelHoldMemo(): void {
  eligibilityMemo.clear()
  modelHoldAudits.clear()
}

/**
 * The EFFECTIVE model a turn would run on — route/tag → agent pin → runtime
 * default — evaluated for eligibility in the agent's credential context
 * (#907, S15). Returns the hold naming the selection ref that is dead, or
 * null. Missing evidence (unknown) is never a hold; an engine failure is
 * logged and fails OPEN — this gate refuses what is known-dead, nothing else.
 */
export async function modelHoldFor(
  agentId: string,
  prospect: PreDispatchProspect = {},
  runtime: AgentRuntimeAdapter = getAppServices().runtime,
): Promise<PreDispatchHold | null> {
  try {
    let model = prospect.model
    let ref: string
    if (model) {
      ref = prospect.routeSource?.startsWith('tag:')
        ? prospect.routeSource
        : `route:${prospect.workClass ?? 'adhoc'}`
    } else {
      const agent = await runtime.agents.get(agentId)
      if (agent?.model) {
        model = agent.model
        ref = `agent:${agentId}:model`
      } else {
        model = (await runtime.models.routingPolicy()).defaultModel || undefined
        ref = 'policy:defaultModel'
      }
    }
    if (!model) return null

    const now = Date.now()
    const hit = eligibilityMemo.get(agentId)
    const report = hit && now - hit.at < ELIGIBILITY_MEMO_MS
      ? await hit.report
      : await (() => {
          const report = getModelEligibility(runtime, { agentId })
          eligibilityMemo.set(agentId, { at: now, report })
          return report
        })()
    // The report is keyed by catalog id; a non-verbatim id maps onto the row
    // the RUNTIME resolves it to (Pi accepts bare ids) — the same adapter
    // rule the engine applies, never a hold on a model the runtime would run.
    const entry = report.byModel.get(model) ?? await (async () => {
      const resolved = await resolveCatalogId(runtime, model)
      return resolved ? report.byModel.get(resolved) : undefined
    })()
    const verdict = entry?.eligibility
      ?? (report.evidence.catalog === 'ok'
        ? { status: 'ineligible' as const, reason: 'not_in_catalog' as const, detail: `${model} is not in the runtime's model catalog` }
        : { status: 'unknown' as const, detail: 'catalog unavailable' })
    if (verdict.status !== 'ineligible') return null
    const eligibleIds = [...report.byModel.entries()].filter(([, e]) => e.eligibility.status === 'eligible').map(([id]) => id)
    const sameId = mapModelToCatalog(model, eligibleIds)
    return { reason: 'model_not_eligible', ref, model, code: verdict.reason, detail: verdict.detail, proposal: sameId && sameId !== model ? sameId : null }
  } catch (err) {
    log.warn('Model eligibility gate unavailable; not holding', { agentId, error: String(err) })
    return null
  }
}

/**
 * Translate a provider failure into the TRUE remediation when the turn's
 * effective selection is dead (#907): Pi's "No API key found for openai.
 * Use /login…" sends the operator to add a key they do not need; the real
 * fix is that the selection points at a provider this install has no
 * credentials for. Classification by structured fields only. Returns null
 * for any other failure — callers keep their existing message.
 */
export async function explainDeadSelectionFailure(
  err: unknown,
  agentId: string,
  runtime: AgentRuntimeAdapter = getAppServices().runtime,
): Promise<{ message: string; ref: string; model: string; proposal: string | null; href: string } | null> {
  if (!(err instanceof RuntimeError)) return null
  const authless = err.kind === 'provider_cooldown' && err.providerInfo?.authProfileUnavailable === true
  if (!authless && err.kind !== 'model_not_supported') return null
  const hold = await modelHoldFor(agentId, {}, runtime)
  if (!hold || hold.reason !== 'model_not_eligible') return null
  const href = `/models?ref=${encodeURIComponent(hold.ref)}`
  const label = hold.ref.startsWith('agent:') ? `The '${agentId}' agent` : hold.ref.startsWith('route:') || hold.ref.startsWith('tag:') ? `The '${hold.ref}' route` : 'The default model'
  const because = hold.code === 'no_credentials'
    ? `this install has ${hold.detail}`
    : hold.code === 'account_rejected'
      ? `it was ${hold.detail}`
      : hold.code === 'not_in_catalog'
        ? 'it is not in the runtime\'s model catalog'
        : hold.detail
  const message = `${label} uses ${hold.model}, but ${because}.${hold.proposal ? ` Use ${hold.proposal} instead?` : ''} Fix in Models.`
  return { message, ref: hold.ref, model: hold.model, proposal: hold.proposal, href }
}

/**
 * The pre-claim gate every dispatch path runs: kill switch → effective-model
 * eligibility → budget. Returns the hold (or null) so callers can log, badge
 * and audit the REASON rather than a bare boolean.
 */
export async function preDispatchGate(
  agentId: string,
  contentDir: string,
  spendMemo?: BudgetSpendMemo,
  prospect: PreDispatchProspect = {},
): Promise<PreDispatchHold | null> {
  if (dispatchPaused(contentDir)) return { reason: 'kill_switch' }
  if (agentDispatchPaused(agentId, contentDir)) return { reason: 'agent_paused', agentId }
  const modelHold = await modelHoldFor(agentId, prospect)
  if (modelHold && modelHold.reason === 'model_not_eligible') {
    const key = `${prospect.taskId ?? agentId}:${modelHold.model}`
    if (prospect.taskId && !modelHoldAudits.has(key)) {
      modelHoldAudits.add(key)
      appendAudit(contentDir, 'task.deferred', agentId, { taskId: prospect.taskId, reason: 'model_not_eligible', ref: modelHold.ref, model: modelHold.model, detail: modelHold.detail })
    }
    return modelHold
  }
  const decision = await budgetGate(agentId, contentDir, spendMemo, prospect.model ? { model: prospect.model } : undefined)
  return decision.action === 'defer' ? { reason: 'budget', decision } : null
}

/**
 * Resolve the per-turn model/thinking for a dispatch from the Bakin-owned
 * routing policy (stored in the models plugin; read via hook). Returns {} —
 * inherit, unchanged dispatch — when no plugin/config/match applies or the
 * read fails. Never throws into the dispatch path.
 */
export async function resolveDispatchRouting(task: DispatchTask, isRecovery: boolean): Promise<ResolvedTurn> {
  try {
    const config = await hooks().invoke<RoutingConfig>('models.getRoutingConfig', {})
    if (!config) return { source: 'inherit' }
    const resolved = resolveTurnModel({
      task: { tags: task.tags, scheduleJobId: task.scheduleJobId, workflowId: task.workflowId, parentId: task.parentId },
      isRecovery,
      config,
    })
    const { applyRoutingCapabilities } = await import('./system-route')
    const workClass = classifyDispatchWorkClass(task, isRecovery)
    return { ...(await applyRoutingCapabilities(resolved, workClass)), workClass }
  } catch (err) {
    log.error('Routing resolve failed; using agent default', err, { id: task.id })
    return { source: 'inherit' }
  }
}

/**
 * Record the cost of a settled turn. The threadId IS the ledger run id, so
 * the row is first-write-wins idempotent. Pricing is delegated to the models
 * plugin via the `spend.priceTurn` hook (core stays pricing-agnostic);
 * absent plugin → null model/cost, tokens still recorded ("unmetered"). The
 * same data also feeds the live usage recorder. Never throws into the settle
 * path — a metering failure must not fail a successful turn.
 */
function recordTurnCost(runId: string, taskId: string, agent: string, result: MessageResult, workClass: DispatchWorkClass, routeSource: string, resolvedModel?: string): Promise<void> {
  return meterAgentTurn({ runId, taskId, agent, activityClass: 'user', result, resolvedModel, workClass, routeSource })
}

/**
 * Atomically mint the next per-attempt session key AND claim the live-run
 * slot in the execution ledger. The runs table's partial unique index (one
 * running row per exec key) is the correctness mechanism: a duplicate
 * dispatch (overlapping cycle, manual kick racing the cycle, second server
 * process) fails the INSERT instead of racing in-memory markers.
 *
 * `seq` stays a monotonic per-task counter (now ledger-owned, seeded from
 * the legacy .dispatch-state.json watermarks) — it must never be derived
 * from the failure count and reusing one could re-enter a live provider
 * session. Workflow steps carry the stepId so parallel step agents can't
 * collide: their exec key is `${taskId}:${stepId}`.
 *
 * Callers MUST settle the claim on every outcome (fireDispatchTurn's settle
 * handlers do) or release it via loseRun when the turn never fires.
 */
export function claimDispatchRun(taskId: string, targetAgent: string, stepId?: string): ClaimNextRunResult {
  return claimNextRun({
    taskId,
    execKey: stepId ? stepExecKey(taskId, stepId) : taskId,
    agent: targetAgent,
    bootId: getBootId(),
    runIdFor: (seq) => (stepId ? `task:${taskId}:step:${stepId}:d${seq}` : `task:${taskId}:d${seq}`),
  })
}

/** Suppressed-duplicate bookkeeping shared by all three dispatch paths. */
export function auditDispatchSuppressed(contentDir: string, task: { id: string; title: string }, targetAgent: string, liveRunId: string | undefined, path: 'cycle' | 'single' | 'workflow'): void {
  appendAudit(contentDir, 'task.dispatch_suppressed', targetAgent, {
    id: task.id,
    title: task.title,
    liveRunId: liveRunId ?? null,
    path,
  })
  log.warn('Dispatch suppressed — live run already exists', { id: task.id, liveRunId, path })
}

// ─── In-flight turn registry (concurrent dispatch) ─────────────────────────
//
// The registry itself lives in `dispatch-registry.ts` — a LEAF module so
// task-store.deleteTask and the watchdog sweep can reach the abort surface
// without importing the dispatch fire-core (task-store → dispatch-turns
// would cycle). This module OWNS registration: only fireDispatchTurn
// registers/unregisters turns. getInFlightTurnCount is re-exported for the
// public dispatch barrel.

export { getInFlightTurnCount } from './dispatch-registry'
import { getInFlightTurnCount, getInFlightSettledPromises, getInFlightTurn, registerTurn, unregisterTurn } from './dispatch-registry'

/** Why a dispatch can't fire right now, or null when a slot is free. */
export function concurrencyGate(
  agentId: string,
  settings: { dispatch: { maxConcurrentTurns: number; maxTurnsPerAgent: number } },
  // Slots reserved by collected-but-not-yet-fired turns in the current
  // two-phase cycle — invisible to the in-flight registry until phase 2.
  reserved?: { total: number; forAgent: number },
  // The active runtime's concurrency declaration (getSameAgentTurnsMode).
  // Omitted/serialized ⇒ per-agent cap clamps to 1 regardless of settings:
  // without per-run isolation, two same-agent turns share one workspace.
  sameAgentTurns: 'isolated' | 'serialized' = 'serialized',
): ConcurrencyGate {
  const perAgentCap = sameAgentTurns === 'isolated' ? settings.dispatch.maxTurnsPerAgent : Math.min(settings.dispatch.maxTurnsPerAgent, 1)
  if (getInFlightTurnCount() + (reserved?.total ?? 0) >= settings.dispatch.maxConcurrentTurns) return 'concurrency_cap'
  if (getInFlightTurnCount(agentId) + (reserved?.forAgent ?? 0) >= perAgentCap) return 'agent_busy'
  return null
}

// Ladder re-dispatches scheduled via the post-lock timer but not yet fired —
// without counting these, awaitDispatchIdle() would report idle during the
// window between a dying turn settling and its recovery turn firing.
let pendingLadderRedispatches = 0

/**
 * Schedule a ladder re-dispatch after `delayMs`, tracking it in the idle
 * counter until it settles. The counter is mutated ONLY here so awaitDispatchIdle
 * has a single source of truth (session-death calls this rather than touching
 * the counter directly). `run` owns its own error handling.
 */
export function scheduleLadderRedispatch(run: () => Promise<unknown>, delayMs: number): void {
  pendingLadderRedispatches += 1
  const timer = setTimeout(() => {
    void Promise.resolve()
      .then(run)
      .finally(() => {
        pendingLadderRedispatches -= 1
      })
  }, delayMs)
  timer.unref?.()
}

/**
 * Wait until every tracked turn (including its settle-time reconciliation)
 * and every scheduled ladder re-dispatch has finished. Deterministic
 * synchronization point for tests and shutdown.
 */
export async function awaitDispatchIdle(): Promise<void> {
  while (getInFlightTurnCount() > 0 || pendingLadderRedispatches > 0) {
    const settled = getInFlightSettledPromises()
    if (settled.length > 0) {
      await Promise.allSettled(settled)
    } else {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }
}

/**
 * Fire a dispatch send and reconcile on settle. Returns immediately. The
 * settle handlers re-load state under the lock — the firing cycle's state
 * object must not be touched after the cycle's own save.
 */
export function fireDispatchTurn(opts: {
  marker: string
  task: DispatchTask
  targetAgent: string
  threadId: string
  message: string
  contentDir: string
  port: number
  initialLogCount: number
  logPrefix: string
  dispatchKind: 'regular' | 'workflow'
  /** Nested-workflow child board task this step turn serves — deleting it
   *  must abort the turn even though `task` is the parent (#604 review). */
  childTaskId?: string
  /** Workflow step id (recorded on the run-workspace sidecar so the sweep's
   *  failed-retention and salvage can attribute per step). */
  stepId?: string
  /** True when this is a recovery-ladder re-dispatch (routes to the
   *  'recovery' origin policy regardless of the task's shape). */
  isRecovery?: boolean
  /** Routing pre-resolved by the caller (also consulted by the budget gate);
   *  when present the fire path reuses it instead of re-resolving — one
   *  resolution per dispatch, so the gated model IS the fired model. */
  routing?: ResolvedTurn
  onSettled?: (outcome: 'ok' | 'error', err?: unknown) => void
}): void {
  // The registry entry is released only AFTER settle reconciliation
  // completes — awaitDispatchIdle() must mean "all bookkeeping done", and a
  // turn's slot shouldn't free until its outcome has been recorded.
  const abort = new AbortController()
  // Allocated inside the settle chain (isolated runtimes only); shared with
  // the catch branches so every settle path stamps the sidecar. For bound
  // tasks the execution cwd is the worktree CHECKOUT inside the run dir.
  let runWorkspace: string | undefined
  let executionWorkspace: string | undefined
  const settled = (opts.routing ? Promise.resolve(opts.routing) : resolveDispatchRouting(opts.task, opts.isRecovery ?? false))
    .then(async (routing) => {
      // Fire-time existence check: a delete can interleave between the
      // cycle's phase-1 claim and this fire (the turn is only registered —
      // and thus abortable — below). If the task vanished, surface it as an
      // abort instead of sending a turn for a deleted task (#604 review F3).
      if (!findDispatchTaskSnapshot(opts.task.id) || (opts.childTaskId && !findDispatchTaskSnapshot(opts.childTaskId))) {
        abort.abort('task-deleted')
        throw new RuntimeError('Task deleted before dispatch turn fired', { kind: 'aborted' })
      }
      // Per-run isolation (same-agent-concurrency D2/D4): allocate AFTER the
      // existence check (a deleted task never mints a dir) and inside the
      // settle chain — post-claim, outside withStateLock (the chain runs
      // after the lock releases). Serialized runtimes never get a dir.
      if ((await getSameAgentTurnsMode()) === 'isolated') {
        runWorkspace = allocateRunWorkspace({
          threadId: opts.threadId,
          taskId: opts.task.id,
          ...(opts.stepId ? { stepId: opts.stepId } : {}),
          agentId: opts.targetAgent,
        })
        // Repo-bound task (D6): materialize the worktree at <runDir>/repo on
        // branch-per-run and make the CHECKOUT the turn's cwd (the agent
        // starts where the code is; scratch is one level up; the adapter's
        // .git guard keeps seeding out of the checkout). Multi-second git
        // adds run here in the settle chain — this turn waits, dispatch
        // doesn't. Failure removes the dir and takes the failure ladder —
        // a bound task never fires without its checkout.
        try {
          const binding = await resolveRepoBinding(opts.task as { id: string; repoPath?: unknown; projectId?: unknown })
          if (binding) {
            const { checkoutDir, branch } = await addRunWorktree(binding.repoPath, runWorkspace, opts.threadId)
            setRunWorkspaceRepo(opts.targetAgent, opts.threadId, binding.repoPath)
            executionWorkspace = checkoutDir
            appendAudit(opts.contentDir, 'task.worktree_materialized', opts.targetAgent, {
              id: opts.task.id,
              runId: opts.threadId,
              repoPath: binding.repoPath,
              branch,
              source: binding.source,
            })
            // The BRANCH is the deliverable and the checkout dies at settle —
            // the task log is where the user learns which branch holds the
            // work (UI review #2).
            await tryAddTaskLog(opts.task.id, 'system', `Working in an isolated worktree of ${binding.repoPath} on branch ${branch}. The checkout is removed when the task settles; the branch (and its commits) survive for your review.`)
          }
        } catch (err) {
          removeRunWorkspace(runWorkspace)
          runWorkspace = undefined
          throw err
        }
      }
      if (routing.model || routing.thinking || routing.thinkingClamp || routing.modelClamp) {
        appendAudit(opts.contentDir, 'task.routed', opts.targetAgent, {
          source: routing.source,
          ...(routing.thinkingClamp ? { requestedThinking: routing.thinkingClamp.requested, clamped: true } : {}),
          // #880: the routed model was dropped because the runtime refuses
          // per-turn overrides — the turn ran on the agent default.
          ...(routing.modelClamp ? { requestedModel: routing.modelClamp.requested, modelClamped: true } : {}),
          id: opts.task.id,
          ...(routing.model ? { model: routing.model } : {}),
          ...(routing.thinking ? { thinking: routing.thinking } : {}),
        })
      }
      // Drop-after-settle guard: the tap can rarely fire after the turn
      // settles (late gateway frames) — once the registry entry is gone,
      // nothing broadcasts. The registry is threadId-keyed, so this lookup
      // is structurally this attempt's own entry: a retry under the same
      // marker can never broadcast a zombie chunk under a stale runId.
      let lastHeartbeatBumpAt = 0
      const onActivity = (chunk: ChatChunk): void => {
        if (chunk.type === 'done' || chunk.type === 'error') return
        if (!getInFlightTurn(opts.threadId)) return
        // Streamed output is live activity. Bump the exact run's heartbeat
        // (the threadId IS the run id), throttled so a chatty stream is one
        // ledger write per window instead of one per token.
        const now = Date.now()
        if (now - lastHeartbeatBumpAt >= STREAM_HEARTBEAT_INTERVAL_MS) {
          lastHeartbeatBumpAt = now
          bumpRunHeartbeat(opts.threadId, now)
        }
        broadcastTurnActivity({
          type: 'turn-activity',
          taskId: opts.task.id,
          ...(opts.childTaskId ? { childTaskId: opts.childTaskId } : {}),
          agentId: opts.targetAgent,
          runId: opts.threadId,
          chunk: { type: chunk.type, ...(chunk.content !== undefined ? { content: chunk.content } : {}), ...(chunk.data !== undefined ? { data: chunk.data } : {}) },
          ts: new Date().toISOString(),
        })
      }
      const result = await sendDispatchMessage(opts.targetAgent, opts.message, opts.threadId, routing, abort.signal, onActivity, executionWorkspace ?? runWorkspace)
      // Free the live-run slot FIRST — the settle reconciliation below (and
      // any ladder re-dispatch it schedules) must be able to claim anew.
      // `ownedRun` is this attempt's proof of ownership: false means the row
      // was already superseded/lost (the watchdog refired the task) and this
      // is a late settle that must not touch task state (review P2). A
      // ledger error leaves ownership unknown — fail closed, no mutation.
      let ownedRun = false
      try {
        ownedRun = settleRun(opts.threadId, 'ok')
      } catch (err) {
        log.error('Failed to settle run in ledger', err, { threadId: opts.threadId })
      }
      if (runWorkspace) {
        settleRunWorkspace(opts.targetAgent, opts.threadId, 'ok')
        // Worktrees die at successful settle — the BRANCH is the deliverable,
        // the checkout is reproducible scratch (spec r4; unbounded retained
        // checkouts were the audited machine-killer). Failed/aborted runs
        // keep theirs for the 48h salvage window (sweep-owned).
        if (executionWorkspace) {
          const sidecar = readRunSidecar(runWorkspace)
          if (sidecar?.repoPath && (await removeRunWorktree(sidecar.repoPath, executionWorkspace))) {
            setRunWorkspaceRepo(opts.targetAgent, opts.threadId, null)
          }
        }
      }
      // Attribute the turn's token/dollar cost (run_id == threadId). The
      // resolved routing model is what actually ran — price against it.
      const workClass = classifyDispatchWorkClass(opts.task, opts.isRecovery ?? false)
      await recordTurnCost(opts.threadId, opts.task.id, opts.targetAgent, result, workClass, routing.source ?? 'inherit', routing.model)
      let completedDecomposition = false
      await withStateLock(() => {
        const state = loadDispatchState(opts.contentDir)
        const record = state.failedDispatches?.[opts.task.id]
        if (record) {
          completedDecomposition = record.sessionDeath?.stage === 'decomposition'
          delete state.failedDispatches![opts.task.id]
          saveDispatchState(opts.contentDir, state)
        }
      })
      // Park-in-todo at settle (regular turns only — a workflow step turn
      // legitimately runs under an agent that differs from the card owner,
      // see dispatch-workflow.ts). ONE action, three triggers (spec D2):
      //   • REGISTERED DEPENDENCY: the turn ended with dependsOn set — the
      //     agent registered a wait and stopped (margo task 12939a37 idled
      //     in progress for 30 min per cycle until the watchdog noticed).
      //     An open target parks the task until continuation fires; a target
      //     that completed DURING the turn (continuation leaves dependsOn to
      //     this park on live runs) or no longer exists is satisfied, so the
      //     dependency is cleared and the next dispatch cycle picks it up.
      //   • DECOMPOSITION: the recovery turn ends with the agent creating the
      //     subtask chain and STOPPING (no tasks_complete, by design); kept
      //     as its own trigger because the chain's last child may finish
      //     before the parent registers — the validator then refuses the
      //     registration and no dependsOn is left to see.
      //   • HAND-OFF: triage (or the agent) re-assigned the task to another
      //     agent or to a team mid-turn; nothing is executing it any more, so
      //     it queues for the new owner (found live on margo: 35-minute stalls).
      // Only an attempt that still owned its run may move the task, and only
      // while no replacement run is live — a superseded turn whose send
      // resolved late must never park the task its replacement is executing
      // (review P2). Checked and applied under the state lock, where claims,
      // continuation and the other settle reconciliations serialize.
      if (opts.dispatchKind === 'regular' && ownedRun) {
        await withStateLock(async () => {
          const fresh = findDispatchTaskSnapshot(opts.task.id)
          if (fresh?.column !== 'inProgress') return
          const owner = fresh.task.agent
          const handedOffTo = owner && owner !== opts.targetAgent
            ? owner
            : !owner && fresh.task.team ? `team ${fresh.task.team}` : null
          const dependsOn = fresh.task.dependsOn
          if (!dependsOn && !completedDecomposition && !handedOffTo) return
          try {
            if (getLiveRun(opts.task.id)) {
              log.debug('Skipping park at settle: a replacement run is live', { id: opts.task.id })
              return
            }
            await moveStoredTask(opts.task.id, 'todo', 'inProgress')
            if (dependsOn) {
              const target = findDispatchTaskSnapshot(dependsOn)
              if (!target || isCompleteColumn(target.column)) {
                // Clears only the dependency this settle saw satisfied: the
                // dependency route takes no dispatch lock, so a replacement
                // target registered since the snapshot stays recorded and
                // the task keeps waiting on it (code review round 3).
                if (await clearStoredDependency(opts.task.id, dependsOn)) {
                  await tryAddTaskLog(opts.task.id, 'system', `Dependency ${dependsOn} already complete — re-queued for dispatch.`)
                } else {
                  log.debug('Settle park: dependency replaced since the snapshot — left waiting', { id: opts.task.id, dependsOn })
                }
              } else {
                await tryAddTaskLog(opts.task.id, 'system', `Waiting on ${dependsOn} — parked in Todo; re-dispatched when it completes.`)
              }
            } else if (completedDecomposition) {
              await tryAddTaskLog(opts.task.id, 'system', 'Decomposition complete — parked in Todo until the subtask chain finishes (dependency gate), then re-dispatched for final assembly.')
            } else {
              await tryAddTaskLog(opts.task.id, 'system', `Handed off to ${handedOffTo}; queued for dispatch.`)
            }
            if (handedOffTo) {
              appendAudit(opts.contentDir, 'task.handed_off', 'system', { id: opts.task.id, title: opts.task.title, from: opts.targetAgent, to: handedOffTo })
            }
          } catch (err) {
            log.warn('Failed to park task in todo at settle', err, { id: opts.task.id, dependsOn, decomposition: completedDecomposition, handedOffTo })
          }
        })
      } else if (opts.dispatchKind === 'regular' && !ownedRun) {
        log.debug('Late settle: this attempt no longer owns its run — no task mutation', { id: opts.task.id, threadId: opts.threadId })
      }
      opts.onSettled?.('ok')
    })
    .catch(async (err) => {
      // Intentional cancellation (task deleted / orphan sweep): clean exit.
      // No recovery ladder — a corrective re-dispatch would resurrect work
      // for a task that no longer exists — and no reconcile fail-noise. The
      // ledger row is usually already purged by deleteTask; settleRun on a
      // missing/settled row is a first-write-wins no-op by design.
      if (err instanceof RuntimeError && err.kind === 'aborted') {
        // The reason rides the closure-captured signal (abort.abort(reason)),
        // which survives a force-released registry entry.
        const reason = typeof abort.signal.reason === 'string' ? abort.signal.reason : 'unknown'
        try {
          settleRun(opts.threadId, `aborted: ${reason}`)
        } catch (ledgerErr) {
          log.debug('Ledger settle after abort was a no-op', { threadId: opts.threadId, err: ledgerErr instanceof Error ? ledgerErr.message : String(ledgerErr) })
        }
        if (runWorkspace) settleRunWorkspace(opts.targetAgent, opts.threadId, `aborted: ${reason}`)
        appendAudit(opts.contentDir, 'task.turn_aborted', opts.targetAgent, {
          id: opts.task.id,
          title: opts.task.title,
          runId: opts.threadId,
          reason,
        })
        log.info(`Turn aborted for "${opts.task.title}" → ${opts.targetAgent}`, { id: opts.task.id, reason })
        opts.onSettled?.('error', err)
        return
      }
      log.error(`${opts.logPrefix}: turn failed for "${opts.task.title}" → ${opts.targetAgent}`, err)
      // Free the slot before reconciliation — the recovery ladder's
      // re-dispatch claims a fresh run and must not be suppressed by the
      // dead one. Session deaths are 'lost'; other failures 'settled'.
      try {
        if (err instanceof RuntimeTurnError) loseRun(opts.threadId, 'session-death')
        else settleRun(opts.threadId, `failed: ${formatDispatchError(err).slice(0, 120)}`)
      } catch (ledgerErr) {
        log.error('Failed to settle failed run in ledger', ledgerErr, { threadId: opts.threadId })
      }
      // Failed/lost runs KEEP their dir (salvage window — sweep owns aging).
      if (runWorkspace) {
        settleRunWorkspace(opts.targetAgent, opts.threadId, err instanceof RuntimeTurnError ? 'lost: session-death' : `failed: ${formatDispatchError(err).slice(0, 80)}`)
        // Tell the USER where the attempt's scratch lives — files that used
        // to be findable in the agent workspace now live here (UI review #7).
        await tryAddTaskLog(opts.task.id, 'system', `The failed attempt's working files are retained for review at ${runWorkspace} (kept up to 30 days${executionWorkspace ? '; its repo checkout is kept 48 hours' : ''}).`)
      }
      try {
        await withStateLock(async () => {
          const state = loadDispatchState(opts.contentDir)
          await reconcileRejectedDispatch({
            contentDir: opts.contentDir,
            port: opts.port,
            state,
            dispatchedSet: null,
            task: opts.task,
            targetAgent: opts.targetAgent,
            err,
            initialLogCount: opts.initialLogCount,
            logPrefix: opts.logPrefix,
            dispatchKind: opts.dispatchKind,
            threadId: opts.threadId,
          })
          saveDispatchState(opts.contentDir, state)
        })
      } catch (reconcileErr) {
        log.error('Dispatch settle reconciliation failed', reconcileErr, { id: opts.task.id })
      }
      opts.onSettled?.('error', err)
    })
    .finally(() => {
      unregisterTurn(opts.threadId)
    })

  // A live entry under this threadId is a bug: the ledger mints seq
  // atomically, so two fires can only share a threadId if a dispatch path
  // double-fired one claim. Register-over audits loudly and proceeds (the
  // newer settle chain wins the entry; both settles are idempotent).
  if (getInFlightTurn(opts.threadId)) {
    appendAudit(opts.contentDir, 'dispatch.registry_clobber', opts.targetAgent, {
      id: opts.task.id,
      runId: opts.threadId,
      marker: opts.marker,
    })
    log.error('Registry clobber: threadId already live at register', { threadId: opts.threadId, marker: opts.marker })
  }
  registerTurn({
    marker: opts.marker,
    agentId: opts.targetAgent,
    taskId: opts.task.id,
    ...(opts.childTaskId ? { childTaskId: opts.childTaskId } : {}),
    threadId: opts.threadId,
    startedAt: Date.now(),
    settled,
    abort,
  })
}
