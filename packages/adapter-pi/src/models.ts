/**
 * models.* + capabilities() over Pi's ModelRegistry.
 *
 * The registry is constructed against EXPLICIT paths under getPiHome()
 * (auth.json, models.json) — never Pi's own env/default resolution, so
 * tests and PI_HOME overrides behave. Model ids cross the boundary as
 * `provider/modelId` (matching Bakin's models-plugin convention).
 */
import { existsSync, readFileSync } from 'node:fs'

import type { CredentialStore, ModelsStore, ModelsStoreEntry } from '@earendil-works/pi-ai'
import { ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent'

import type { AgentRuntimeAdapter, ProviderCredentialInventory, RuntimeAvailableModel, RuntimeCapabilities, RuntimeRoutingPolicy, RuntimeRoutingSupport } from '@bakin/core/adapters/runtime'
import { RuntimeError } from '@bakin/core/adapters/runtime'
import { listAuthCredentials, readRoutingDefaultModel, writeRoutingDefaultModel } from './config'
import { toRuntimeError } from './errors'
import { getPiPath } from './home'

/** Probe hard ceiling — a probe is a verdict, never a hang. */
const PROBE_TIMEOUT_MS = 20_000

interface PiModelHandle {
  registry: ModelRegistry
  runtime: ModelRuntime
}

let handlePromise: Promise<PiModelHandle> | null = null
let resolvedHandle: PiModelHandle | null = null
let readOnly = false

/**
 * Read-only processes (`AdapterInitOpts.readOnly`): the SDK's own
 * file-backed catalog store creates `models-store.json` the first time it
 * is read, which a check must never do. This stand-in answers from the file
 * when one exists and drops writes; nothing refreshes the catalog in a
 * check anyway (no model network at create).
 */
function readOnlyModelsStore(path: string): ModelsStore {
  const load = (): Record<string, ModelsStoreEntry> => {
    if (!existsSync(path)) return {}
    try {
      const text = readFileSync(path, 'utf-8').replace(/^\uFEFF/, '')
      return text ? JSON.parse(text) as Record<string, ModelsStoreEntry> : {}
    } catch {
      return {} // an unreadable cache is no cache
    }
  }
  return {
    read: async (providerId) => {
      const entry = load()[providerId]
      return entry ? structuredClone(entry) : undefined
    },
    write: async () => {},
    delete: async () => {},
  }
}

/**
 * Read-only processes, and nobody has ever logged in: the SDK's file-backed
 * credential store creates an empty `auth.json` when it is constructed.
 * With no file there are no credentials, so this store says exactly that
 * and refuses writes. (An existing `auth.json` is read through the SDK's
 * own store, which does not touch it.)
 */
const NO_CREDENTIALS: CredentialStore = {
  read: async () => undefined,
  list: async () => [],
  modify: async () => { throw new Error('adapter-pi: a read-only process cannot store credentials') },
  delete: async () => { throw new Error('adapter-pi: a read-only process cannot delete credentials') },
}

/** Set by the adapter's initialize(); rebuilds the registry when it changes. */
export function setModelRegistryReadOnly(value: boolean): void {
  if (readOnly === value) return
  readOnly = value
  resetModelRegistry()
}

export function getModelRegistry(): Promise<PiModelHandle> {
  if (!handlePromise) {
    // 0.85.x: ModelRuntime is the canonical async model/auth facade;
    // ModelRegistry survives as its synchronous read facade. Paths stay
    // EXPLICIT under getPiHome() (never Pi's env/default resolution).
    // modelsStorePath wires in Pi's dynamically refreshed catalog
    // (models-store.json) so retired/added provider models reach Bakin
    // without an SDK re-pin. allowModelNetwork stays default-false: no
    // network at create (initialize() is write-free by conformance pin).
    const modelsStorePath = getPiPath('agent', 'models-store.json')
    const authPath = getPiPath('agent', 'auth.json')
    handlePromise = ModelRuntime.create({
      ...(readOnly && !existsSync(authPath) ? { credentials: NO_CREDENTIALS } : { authPath }),
      modelsPath: getPiPath('agent', 'models.json'),
      ...(readOnly ? { modelsStore: readOnlyModelsStore(modelsStorePath) } : { modelsStorePath }),
    }).then((runtime) => {
      resolvedHandle = { runtime, registry: new ModelRegistry(runtime) }
      return resolvedHandle
    })
  }
  return handlePromise
}

/**
 * Synchronous snapshot access for sync read paths (findPiModel /
 * context-stats). Null until the first getModelRegistry() resolves;
 * callers already treat an unresolvable model conservatively.
 */
function getResolvedHandle(): PiModelHandle | null {
  if (!handlePromise) void getModelRegistry().catch(() => { /* surfaced on the awaited path */ })
  return resolvedHandle
}

/** Reset cached registry (tests / restart()). */
export function resetModelRegistry(): void {
  handlePromise = null
  resolvedHandle = null
}

export function qualifiedModelId(provider: string, id: string): string {
  return `${provider}/${id}`
}

/**
 * Status-only provider inventory (#907 / #378 slice): every provider the
 * catalog knows, marked configured by the SAME auth resolution
 * `listAvailable` uses (`hasConfiguredAuth` on any of its models), plus
 * auth.json providers the catalog has no models for. Pi keys auth per
 * install, so the inventory is complete by construction — there is no
 * second source that can fail partially.
 */
export async function listProviderCredentialStatus(): Promise<ProviderCredentialInventory> {
  const { registry } = await getModelRegistry()
  await registry.refresh()
  const configured = new Map<string, boolean>()
  for (const m of registry.getAll()) {
    const provider = String(m.provider)
    configured.set(provider, (configured.get(provider) ?? false) || registry.hasConfiguredAuth(m))
  }
  for (const cred of listAuthCredentials()) {
    if (!configured.has(cred.provider)) configured.set(cred.provider, true)
  }
  return {
    providers: [...configured.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([providerId, isConfigured]) => ({ providerId, configured: isConfigured, source: 'runtime' as const })),
    evidence: 'complete',
  }
}

/** Find a Pi model by `provider/modelId`, or by its own id when the ref names
 *  no known provider. Gateways list ids like `openai/gpt-5`, so a model `openai`
 *  dropped must not resolve to a gateway's copy, on another account.
 *  Sync snapshot read — undefined until the runtime handle has resolved
 *  (turn paths await getModelRegistry() first, so they always see it). */
export function findPiModel(modelRef: string | undefined) {
  if (!modelRef) return undefined
  const handle = getResolvedHandle()
  if (!handle) return undefined
  const { registry } = handle
  const slash = modelRef.indexOf('/')
  if (slash > 0) {
    const found = registry.find(modelRef.slice(0, slash), modelRef.slice(slash + 1))
    if (found) return found
    const providerId = modelRef.slice(0, slash)
    if (registry.getAll().some((m) => String(m.provider) === providerId)) return undefined
  }
  return registry.getAll().find((m) => m.id === modelRef)
}

type PiModel = NonNullable<ReturnType<typeof findPiModel>>

/** What a turn will run, and why it isn't what was asked for. */
export interface ModelChoice {
  /** The model named for the turn; undefined when nothing names one. */
  ref: string | undefined
  /** The model to hand pi; undefined lets pi pick. */
  model: PiModel | undefined
  /** True when `ref` is not in the catalog, so something else runs. */
  substituted: boolean
}

/** The routing default, or undefined when unset or settings.json is unreadable. */
function routingDefaultRef(): string | undefined {
  try {
    return readRoutingDefaultModel() || undefined
  } catch {
    // An unreadable settings file must not take down a turn that may not
    // even need the default; the config surfaces report it.
    return undefined
  }
}

/**
 * THE model rule for a turn: the per-turn model, else the agent's, else the
 * routing default. When that one is not in the catalog, the routing default
 * stands in if it can run here, else pi picks.
 *
 * Listed but signed out is NOT missing: it is returned as chosen, so the turn
 * fails with the sign-in error instead of quietly moving to another provider.
 */
export async function chooseModel(turnModel: string | undefined, agentModel: string | undefined): Promise<ModelChoice> {
  const { registry } = await getModelRegistry()
  // The snapshot can predate a catalog or sign-in change made outside Bakin.
  await registry.refresh({ allowNetwork: false })
  const fallbackRef = routingDefaultRef()
  const ref = turnModel || agentModel || fallbackRef
  if (!ref) return { ref: undefined, model: undefined, substituted: false }
  const listed = findPiModel(ref)
  if (listed) return { ref, model: listed, substituted: false }
  const fallback = findPiModel(fallbackRef)
  return { ref, model: fallback && registry.hasConfiguredAuth(fallback) ? fallback : undefined, substituted: true }
}

export function createModelsSurface(): AgentRuntimeAdapter['models'] {
  return {
    async listAvailable(opts?: { includeUnavailable?: boolean }): Promise<RuntimeAvailableModel[]> {
      const { registry } = await getModelRegistry()
      // 0.85.x: refresh() is async (models.json/models-store reload) — await
      // it or the synchronous reads below race the reload.
      await registry.refresh()
      const models = opts?.includeUnavailable ? registry.getAll() : registry.getAvailable()
      return models.map((m) => {
        // Pi's `available` IS auth presence for the model's provider — say
        // so (#907), so the eligibility engine reports "no credentials for
        // <provider>" instead of inventing a catalog/retirement story.
        const available = registry.hasConfiguredAuth(m)
        return {
          id: qualifiedModelId(String(m.provider), m.id),
          name: m.name,
          input: m.input.join(','),
          contextWindow: m.contextWindow,
          local: false,
          available,
          ...(available ? {} : { unavailableReason: 'no_credentials' as const }),
          tags: m.reasoning ? ['reasoning'] : [],
          metadata: { maxTokens: m.maxTokens, api: String(m.api) },
        }
      })
    },

    /**
     * The catalog id a turn would RUN `ref` as — the SAME `findPiModel`
     * rule the turn path applies (exact `provider/id`; a ref that names no
     * known provider matches the first registry model with that id), qualified back to Bakin's
     * `provider/id` form. Null when no turn could resolve it.
     */
    async resolveId(ref: string): Promise<string | null> {
      const { registry } = await getModelRegistry()
      await registry.refresh()
      const model = findPiModel(ref)
      return model ? qualifiedModelId(String(model.provider), model.id) : null
    },

    /**
     * Account-callability probe (#852): a minimal direct completion via
     * ModelRuntime.completeSimple — no agent session, no workspace, no
     * history. The SDK resolves provider failures into the message
     * (stopReason 'error' + errorMessage) instead of throwing, so both
     * shapes funnel through toRuntimeError for the typed verdict.
     */
    async probe(modelId: string, opts?: { signal?: AbortSignal }): Promise<void> {
      const { runtime } = await getModelRegistry()
      const model = findPiModel(modelId)
      if (!model) {
        throw new RuntimeError(`adapter-pi: model '${modelId}' is not in the runtime catalog — nothing to probe`, {
          kind: 'runtime_failed',
        })
      }
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS)
      const onCallerAbort = () => controller.abort()
      opts?.signal?.addEventListener('abort', onCallerAbort, { once: true })
      try {
        const message = await runtime.completeSimple(
          model,
          { messages: [{ role: 'user', content: 'Reply with OK.', timestamp: Date.now() }] },
          { signal: controller.signal, maxTokens: 8 },
        )
        if (message.stopReason === 'error' || message.stopReason === 'aborted') {
          throw toRuntimeError(
            new Error(message.errorMessage ?? `probe ${message.stopReason} without detail`),
            { model: modelId, aborted: message.stopReason === 'aborted' },
          )
        }
      } catch (err) {
        throw toRuntimeError(err, { model: modelId, aborted: opts?.signal?.aborted })
      } finally {
        clearTimeout(timer)
        opts?.signal?.removeEventListener('abort', onCallerAbort)
      }
    },

    // Routing policy (P2.3): Pi honors defaultModel only (session build falls
    // back to it when an agent has no assignment). Fallbacks / aliases /
    // subagent models have no Pi semantics — declared unsupported, and a
    // patch carrying one is REJECTED, never silently stored.
    routingSupport: (): RuntimeRoutingSupport => ({
      defaultModel: true,
      fallbackModels: false,
      defaultSubagentModel: false,
      aliases: false,
      perAgentSubagentModel: false,
      // Pi sessions honor a bounded thinking ladder; 'adaptive'/'max' have
      // no Pi semantics — Bakin clamps before the send (never silent).
      supportedThinkingLevels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'],
      // In-process runtime: per-turn model refs are always honored (#880).
      perTurnModel: true,
    }),

    async routingPolicy(): Promise<RuntimeRoutingPolicy> {
      return {
        defaultModel: readRoutingDefaultModel(),
        fallbackModels: [],
        defaultSubagentModel: null,
        aliases: {},
      }
    },

    async setRoutingPolicy(patch: Partial<RuntimeRoutingPolicy>, _reason: string): Promise<void> {
      const unsupported = [
        ...(patch.fallbackModels !== undefined && patch.fallbackModels.length > 0 ? ['fallbackModels'] : []),
        ...(patch.defaultSubagentModel !== undefined && patch.defaultSubagentModel !== null ? ['defaultSubagentModel'] : []),
        ...(patch.aliases !== undefined && Object.keys(patch.aliases).length > 0 ? ['aliases'] : []),
      ]
      if (unsupported.length > 0) {
        throw new RuntimeError(
          `adapter-pi: routing policy field(s) not supported by the pi runtime: ${unsupported.join(', ')}`,
          { kind: 'runtime_failed' },
        )
      }
      if (patch.defaultModel !== undefined) writeRoutingDefaultModel(patch.defaultModel)
    },
  }
}

/**
 * Input-modality capabilities for the model an agent's next turn would run.
 * When pi would pick, the first available model is a best guess (pi may
 * resume a thread's earlier model); a wrong guess is refused at the turn,
 * never a dropped image. Pi models never declare audio input.
 */
export async function capabilitiesForAgentModel(agentModel: string | undefined): Promise<RuntimeCapabilities> {
  const { registry } = await getModelRegistry()
  const model = (await chooseModel(undefined, agentModel)).model ?? registry.getAvailable()[0]
  if (!model) return { imageInput: false, audioInput: false }
  return { imageInput: model.input.includes('image'), audioInput: false }
}
