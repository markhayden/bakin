# Pi Runtime Adapter (`packages/adapter-pi`)

The second `AgentRuntimeAdapter` (after OpenClaw), driving the Pi coding agent (https://pi.dev) **in-process** via the pinned `@earendil-works/pi-coding-agent` SDK — no gateway, no subprocess, no MCP hop. Selected with `settings.runtime.adapter: 'pi'`. Spec + decision record: `.claude/specs/adapter-pi/`.

## Architecture in one paragraph

Pi is a minimal single-session coding harness — it has no agent roster, channels, cron, or daemon (its CLI has an MCP client, which Bakin turns never load). The adapter supplies the multi-agent layer itself: a zod registry (`<pi-home>/agent/bakin-agents.json`) with per-agent dirs (`agents/<id>/workspace/` = the session cwd, `agents/<id>/sessions/` = the session store). Every turn opens (or resumes) one Pi `AgentSession` in-process, runs it, and disposes it; the session JSONL file on disk carries conversation state across turns.

## Module map (`packages/adapter-pi/src/`)

| Module | Owns |
|---|---|
| `home.ts` | `getPiHome()`: `PI_HOME` env → `~/.pi` (Bakin-side convention; SDK constructors always get EXPLICIT paths, never env/defaults) |
| `registry.ts` | Agent roster CRUD, atomic serialized writes, path-safe ids, loud corrupt-file failure |
| `main-agent.ts` | Seeds `main` (orchestrator) at `provisionToolAccess()` when the registry is empty — a read-only `initialize()` (`readOnly: true`) is write-free by conformance pin (read-only consumers like `bakin check` and the switch dry-run initialize without mutating `~/.pi`; an ordinary initialize lets the Pi SDK create its empty `auth.json` and `models-store.json` when its stores first open, and is always followed by provisioning, #1048) |
| `agents.ts` | agents.* contract: identity, workspace file CRUD (traversal-guarded), `workspaceFileStats` (canonical/skill/memory) |
| `sessions.ts` | threadId → session-file map (`bakin-threads.json`), per-thread turn mutex, sessions.list/get/storeStats |
| `messaging.ts` | send/stream: session assembly, event→ChatChunk mapping, usage delta, abort, terminal-failure detection, Pi extension policy (#626) |
| `tool-bridge.ts` | Exec-tool seam descriptors → Pi `defineTool()` (native tools); per-turn policy + agent allowlist filtering |
| `system-prompt.ts` | Canonical workspace files (SOUL/IDENTITY/TOOLS/…) → `appendSystemPrompt` sections; AGENTS.md rides Pi's native cwd discovery |
| `errors.ts` | THE classification point → `RuntimeError` kinds + stream-death diagnoses with salvage. #852: narrow model-rejection shapes (the Codex retirement message, `code: model_not_found`, the OpenAI no-access shape) → `model_not_supported` with qualified `providerInfo.model` + derived provider; ambiguous 400s stay `runtime_failed` — a request bug must never mark a live model dead. Stream terminal error chunks carry `data: { kind, model }` (streams never throw, so providerInfo can't cross otherwise) |
| `memory.ts` | Tiers: `pi-session-jsonl` (`sourceKind: 'session_jsonl'`) + `pi-durable` (workspace files) |
| `extension-lifecycle.ts` | Sends approved extensions `session_start` / `session_shutdown` around each turn, time-limited |
| `models.ts` | Pi `ModelRegistry` → `provider/id` catalog; `chooseModel()`, which model a turn runs; `capabilities()` from model input modalities |
| `config.ts` | `<pi-home>/agent/settings.json` + onboarding raw-key synthesis (authProfiles presence-only, `channels` → `{}`) |
| `skills.ts` | Pi-native skill dirs: global `agent/skills/` + per-agent `<workspace>/.pi/skills/` |
| `images.ts` | route: codex-native primary; explicit keyed routes (openai/google) ride the shared shim with full generate/edit/multi-ref support (WS3) |
| `extensions.ts` | INERT extension discovery (dir entries + settings.json packages) statused by the SAME policy the loader applies; the trust surface behind `runtime.extensions` (WS4) |
| `codex-images.ts` | the codex image wire: OAuth token via Pi's ModelRegistry (refresh SDK-owned), account-id from the JWT claim, SSE `image_generation_call` → temp file; two-rung carrier ladder (#852): configured `images.carrierModel` → `DEFAULT_CARRIER_MODEL` (gpt-5.6-luna), falling through ONLY on typed `model_not_supported` (never 429/401/5xx — double-bill risk); `metadata.carrierModel` = the rung that ran, `metadata.rejectedCarriers` = the rung(s) that died (core records them as availability evidence); failures attribute to the CARRIER (qualified), not gpt-image-2 |
| `health-checks.ts` | Doctor: pi home/registry, agents-root writable, auth providers, models available |

## Load-bearing SDK facts (0.80.3, probed — do not trust docs over these; 1.12.0 and 1.0.2 deltas below)

### SDK 1.12.0 (bumped 2026-12-30)

Impact on plugins and MCP, and what was only read in the changelog: `.claude/specs/pi-1.12-upgrade/REPORT.md`.

- **Zero source changes to run.** pi-ai and undici (8.12.4) moved in lockstep; `bun-static-modules.ts` is still needed, but the unregistered failure
  now names `/$bunfs/root/openai-codex.ts`.
- **Tool arguments are repaired, not only checked** (pi-schema, 1.5.0): a lone value for an array parameter arrives as a one-item array. The
  exec-tool zod parse still runs afterwards and stays the authority.
- **pi's MCP client loads nothing here.** `mcp.json` in `<workspace>/.pi/` or `<pi-home>/agent/` starts no process in a Bakin turn;
  `tests/integration/pi/upgrade-guards.test.ts` pins it against a control that does start one.
- **An SDK host sends `session_start` and `session_shutdown` itself.** `extension-lifecycle.ts` does, around every turn (a session is per turn):
  `session.bindExtensions({ mode: 'print' })` after the session opens, `extensionRunner.emit(...)` before it is disposed, failed and cancelled
  turns included. Each is held to 10 s, and a throw or a delay is logged, never a failed turn. Cancelling ends the wait. A model
  an extension switches to is reported as a substitution. Binding also honours `resources_discover`; it does not
  load MCP. Until 2026-12-30 neither event was sent.
- **`PI_CODING_AGENT_DIR` matters for two lookups** the adapter can't pass a path to: pi's downloaded helper tools (`bin/`) and the MCP
  client's config. Set it to `<PI_HOME>/agent` whenever `PI_HOME` is overridden, as in the live checks.

### Which model a turn runs

`chooseModel()` in `models.ts` is the one rule; the session, image check, usage, errors, and `capabilities()` all follow it. Order: per-turn model →
the agent's → the routing default. If that model is **not in the catalog**, the routing default stands in when it is listed and signed
in, else pi picks. The catalog
is re-read from disk on every turn (no network). A ref whose prefix names a known provider matches only that provider: gateways list ids like
`openai/gpt-5`, on another account. A substituted turn reports `modelOverrideDenied: { requested }` (send metadata, stream `done` data), so core never counts it as
proof the missing model works. **Listed but signed out is not missing**: it fails with the sign-in error. Tasks don't get this far;
`preDispatchGate` holds them.

### SDK 1.0.2 (bumped 2026-10-04, #760 PR 13)

- **Lockstep is version AND peer context.** `@earendil-works/pi-ai` must resolve to the ONE module instance pi-coding-agent uses (the compiled-binary OAuth registration in `bun-static-modules.ts` lands in that instance). bun's isolated linker forks a package per peer-resolution context: pi 1.0 split pi-ai in two because openai's optional `undici` peer resolved to @discordjs/rest's 6.x at the root but to pi-coding-agent's own 8.x underneath it. `packages/adapter-pi/package.json` therefore declares the EXACT undici pi-coding-agent ships; `tests/adapter-pi/compiled-oauth-static.test.ts` pins one store entry + the lockstep. Bump pi-ai, pi-coding-agent and that undici together; never use a root `overrides` for it (it would move the live Discord bridge's undici).
- **Built-in extensions (`builtin:mcp`, llama.cpp provider, …) never load in Bakin turns.** They are `extensionFactories` the pi CLI wires (`package-manager-cli.js`); `createAgentSession` + Bakin's own `DefaultResourceLoader` get none, and the adapter passes `noExtensions: true` + policy-authorised `additionalExtensionPaths` only. The `piExtensions` policy is therefore unchanged by 1.0 — `none` still loads nothing; built-ins are not a fourth bucket.
- **The model registry stays chat-only.** `ModelRegistry.getAll()/getAvailable()` read `ModelRuntime`'s snapshot, built from pi-ai `Models.getModels()` (chat models); image/classifier models (schema v6 `type`) are reachable only via `findOfType`/`getAvailableOfType`. No filtering was needed in `models.ts`/`health-checks.ts`; image models never become chat options.
- **`openai-codex` is still the provider id** (catalog keys for chat, image and classifier models) — the CLI merely labels it "OpenAI Codex (legacy)" and offers Sign in with ChatGPT on the `openai` provider instead. `codex-images.ts` keeps reading the token through `getApiKeyForProvider('openai-codex')`; if the operator re-logs in through the new flow and the token lands under `openai`, image generation must follow that id (live check after every SDK bump).
- **Codemode in compiled binaries is unverified.** 1.0's own binary setup calls `setEmbeddedQuickJSWasmPath(quickjs.wasm)`; that setter is not exported from the package root, and Bakin loads no codemode factory, so the QuickJS VM is never reached from a Bakin turn. If codemode is ever enabled for agents, revisit this in the compile-and-run test.
- 0.86–1.0 breaking changes (`TranscriptContext` provider inputs, `ToolResultMessage` conditional type / readonly `JsonValue` arrays, `ContextEditEntry`, `finishTurn` replacing `shouldStopAfterTurn`, `TurnEndEvent` boundary fields, unified image models) touched no adapter surface — the bump typechecked clean with zero code changes.


- **`session.prompt()` RESOLVES on terminal provider failure.** Failure evidence is the final `agent_end` event: last assistant message `stopReason: 'error'` + `errorMessage`, `willRetry: false` after auto-retries exhaust. `TurnObserver` in messaging.ts reads this; without it every failed turn would look successful.
- **Pi extensions load in Bakin turns per policy** (`settings.runtime.settings.piExtensions: { mode: 'none'|'allowlist'|'all', allow?: [] }`, default `'allowlist'`, empty). Unapproved modules are never imported; see Extension trust lane below. Extensions are arbitrary code in the server process. Themes/prompt-templates stay TUI-only.
- No `systemPrompt` option on `createAgentSession` — system prompt goes through `DefaultResourceLoader` (`appendSystemPrompt`); **`await loader.reload()` before use**.
- No AbortSignal on `prompt()` — cancellation is `session.abort()`; the adapter wires `MessageArgs.signal` to it and maps to kind `'aborted'`.
- Tool failures are THROWN from `execute()` (no `isError` field on `AgentToolResult`; `details` is required — pass `undefined`).
- Pi's own env override is `PI_CODING_AGENT_DIR` (NOT `PI_HOME`). The adapter passes explicit paths to every constructor; the exceptions are listed under 1.12.0 above.
- Pi session JSONL **matches Bakin's session-usage parser contract 1:1** (`{type:'session'}` header; `{type:'message'}` with `message.usage.totalTokens` + `cost.total`) — the `pi-session-jsonl` tier serves raw file content and usage.db populates with zero core changes.
- Pi's inner auto-retry (3 attempts, exponential) is tunable via `settings.runtime.settings.retry` (`{ enabled, maxRetries, baseDelayMs }`) — Bakin's dispatch owns the outer ladder; tests disable it.
- **Auto-compaction is ON by default** (SDK settings default; long tasks compact, not die). The per-turn construction is `createTurnSettingsManager` (messaging.ts, exported) and `tests/adapter-pi/session-settings.test.ts` PINS the enabled default — an SDK flip fails the pin and forces an explicit override.

## Core seams added for Pi (adapter-neutral, OpenClaw unaffected)

- **`AdapterInitOpts.execTools: RuntimeExecToolProvider`** (`src/core/exec-tools/provider.ts`): core hands the live exec-tool registry across the boundary as JSON-Schema descriptors; `invoke()` carries the same usage-recording + `exec.*` audit the MCP path does. Pi registers them as first-class session tools; OpenClaw reaches the same registry over its native MCP client. `list(agentId)` leaves out a connected app's tools for an agent it is not switched on for (no agent named: none of them).
- **`describeToolAccess(): RuntimeToolAccess`**: dispatch prompts + the AGENTS.md tool-access section render tool calls per the active runtime — bare `bakin_exec_*` calls for Pi (`in-process`), `bakin-<agent>.`-prefixed native MCP calls for OpenClaw (`mcp`). `resolveToolAccess()` in `dispatch-prompts.ts` keeps measurement == production; everything renders through `src/core/tool-access.ts` (`renderToolCall`).
- **Onboarding gating**: `OnboardingComponent.supportedAdapters` — `openclaw-integration` is `['openclaw']`; everything else adapter-generic (Pi answers the credential checks via `credentialStatus()` — auth.json provider names, presence-only).

## Degradation matrix (MVP, per spec D3/AD6)

| Surface | Behavior on Pi |
|---|---|
| channels | Member ALWAYS PRESENT when a bridge handle is threaded (#908 D5 — the server always threads one): served by DELEGATION to the Discord delivery bridge (see `.claude/knowledge/delivery-bridge.md`). `delivery: 'shimmed'` iff the bridge is configured, `'unavailable'` otherwise; delivering members throw typed `DeliveryError`s (`not_configured` / `not_connected`) while the bridge is down, subscribe members stay always-safe, `credentialStatus().channels` lists enumerated channels while connected. Consumers read the ONE readiness snapshot (`getChannelReadiness()`) instead of probing `list()`. Pending workflow gates are NEVER silent either way: the workflows nav badge + toast/OS notification (`nav-badge-providers` slot) deliver approval attention in-app on every runtime |
| cron | omitted entirely (optional contract member — consumers feature-detect). Agents self-schedule via `bakin_exec_schedule_*` (Bakin-owned scheduler); a switch OFF a cron-bearing runtime can adopt its native jobs into Bakin schedules (`--adopt-cron`, opt-in) |
| images | **FULLY SUPPORTED, ZERO KEYS** (`images.ts` + `codex-images.ts`): the existing openai-codex OAuth drives the ChatGPT backend's hosted `image_generation` tool (gpt-image-2) — generation AND edits with input images (probed live 2026-07-07; full create/edit/multi-ref battery re-verified 2026-07-14, pi-ecosystem WS3). `providers()` reports `openai-codex` configured → plugin routes `servedBy: 'runtime'`. Explicit `provider: openai/google` routes ride the shared direct-provider shim with a Bakin key — since WS3 the shim takes input images too (OpenAI `/v1/images/edits` multipart, Gemini inline_data parts), so the keyed lane has FULL parity: generate, edit, multi-reference. `providers()` advertises only the `openai-codex` row (the plugin detects Bakin's own keys itself), declared `billingLane: 'subscription'` and `fallbackFor: ['openai']`, because a keyless `openai` request is drawn by the ChatGPT sign-in and must not be recorded as dollars; the plugin's reference gate accepts `servedBy: 'shim'`. Caveats: the hosted tool takes no size params (`sizingHonored: false` — plugin probes real dims, exports own geometry); the endpoint is reverse-engineered (`chatgpt.com/backend-api/codex/responses`), so failures classify typed and the shim remains the keyed escape hatch |
| media / createThread / editMessage | media absent — callers skip. createThread/editMessage ride the permanent bridge-served channels surface and throw typed `DeliveryError`s while the bridge is not connected |
| per-agent subagent models | `routingSupport().perAgentSubagentModel` stays FALSE (Pi has no native subagents) — but a switch onto Pi PRESERVES carried values in agent metadata (`carriedSubagentModel`, reconciler-owned) and restores them on the switch back; report line "preserved (not active on pi)" |
| web search / browser / per-turn capabilities | capability packs (skill-packs) via agent-packages — see `.claude/knowledge/capability-packs.md`; Bakin ships no tool wrappers |

Fast-follows on record: Discord bridge SHIPPED (#669 — `.claude/knowledge/delivery-bridge.md`; token = secret slot `discord.botToken` / `DISCORD_BOT_TOKEN`, hot-reconciled since #908); in-app approval channel still open.

## Codex image generation — burn + stability

The codex image path bills against the **ChatGPT subscription's rolling usage window**, and image turns burn it **~3-5x faster than chat turns**. Controls in place:

- **Cheap carrier by default, with a rejection ladder (#852).** Each image call is a carrier chat turn that only EMITS the `image_generation` tool call — the backend's gpt-image-2 does the rendering, so carrier quality is irrelevant to the image. Default carrier is `gpt-5.6-luna` (cheapest the ChatGPT account accepts after the ~2026-09-08 gpt-5.4-family retirement; probed 2026-09-18). Override: `settings.runtime.settings.images.carrierModel`. A rejected configured carrier (typed `model_not_supported`) silently falls back to the default with a truthful receipt (`metadata.carrierModel` / `metadata.rejectedCarriers`); both rungs dying fails typed and loudly — that's an SDK-repin event.
- **No double-bill.** The images plugin wraps every generate/edit in `runBilledImageCall` (execution-ledger dedup, first-write-wins, no TTL) ABOVE the adapter — a client timeout/retry with the same call key never re-bills, on any runtime.
- **Tight request.** `parallel_tool_calls: false`, `tool_choice: auto`, `text.verbosity: low`, no reasoning effort, instructions pinning "call the tool exactly once" — the carrier does no extra work.
- **No failed-retry loops.** Image exec tools ship a `surface` zod enum (valid ids in the schema) so the model can't guess a bad surface and retry; codex-primary routing removes the old keyless "no key" bounce.

**Stability caveat (no more official path exists — researched 2026-07-07):** the public OpenAI Images/Responses APIs are API-key-only (platform-billed); keyless subscription image gen is available ONLY through `chatgpt.com/backend-api/codex/responses` (the undocumented subscription mirror of the Responses API — the same path OpenAI's own Codex CLI, pi-codex-image-gen, and the codex-imagen skill all use). The `/codex` path segment is load-bearing: the legacy `/backend-api/responses` was retired ~2026-04 and now 403s. Failures classify typed (403 endpoint-moved → runtime_failed; 429 window-exhausted → provider_cooldown) and the keyed direct-provider shim is the escape hatch if the backend breaks. Do not power a public/multi-user image service off one subscription token — against OpenAI usage policy.

## Testing

- `tests/adapter-pi/*` — module suites under temp `PI_HOME` (set env vars BEFORE imports; call `resetPiHome()` + `resetModelRegistry()`).
- `tests/integration/pi/*` — REAL SDK sessions against `fake-provider.ts`, a ~130-line canned OpenAI-compatible streaming server (zero tokens). Gotchas baked in: restore `globalThis.fetch` from Bun (happy-dom preload breaks sockets) and use the captured NATIVE `Response` for `Bun.serve` (happy-dom's is rejected).
- Boundary: `~/.pi`, `PI_HOME`, `getPiHome/getPiPath`, `@earendil-works` are banned upstream; `@bakin/adapter-pi` imports are factory-only; `pi.dev` URL factory-only (arch test + eslint + edit hook).

## Live operation on this box

Flip: `~/.bakin/settings.json` → `"runtime": { "adapter": "pi" }` → restart (or process-scoped: the `BAKIN_RUNTIME_ADAPTER` env override, applied at the `getSettings()` cache chokepoint — never persisted). Rollback is the same edit in reverse. Pi auth lives in `~/.pi/agent/auth.json`, written by the **pi TUI's `/login` slash command** — there is NO `pi login` subcommand; the SDK's own home override is `PI_CODING_AGENT_DIR` and it points at the AGENT dir (`…/agent`), not the home root. Doctor surfaces `pi.home`/`pi.auth`/`pi.models` checks.

## Dev loop (rig)

`bun run instance up --runtime pi && bun run instance dev --runtime pi` — Pi in-process on the host against a throwaway `PI_HOME` under `dev/pi-home` (state isolation; agent tools execute on this Mac inside dev-scoped workspaces), real HMR, no docker. `--mode sandbox --runtime pi` runs Bakin+Pi fully in-container (execution sandboxing). The rig drives the TUI `/login` at `up` and seeds `routing.defaultModel` from auth.json + the SDK's `defaultModelPerProvider`. A ChatGPT `/login` alone unlocks codex image gen/edit in the rig. Deep reference: `.claude/knowledge/dev-rig.md`.

## Extension trust lane (pi-ecosystem WS4)

- **Default flipped `all` → `allowlist` (empty)**: terminal-installed
  extensions are discovered but INERT until approved — extensions run
  unsandboxed in the server process, so loading is a trust decision.
  Policy knob: `settings.runtime.settings.piExtensions { mode, allow }`.
- **TRUE pre-load gate.** `extensionsOverride` is a POST-load filter — the SDK
  jiti-imports every enabled extension BEFORE it runs, so a "pending"
  extension's module code would execute (only its tools hidden). Instead:
  `noExtensions: true` suppresses the settings-discovered set entirely and
  ONLY approved absolute paths come back through `additionalExtensionPaths`.
  Unapproved code is never imported. Pinned by a sentinel-writing fixture
  extension (tests/integration/pi/extensions.test.ts) that fails if the
  post-load filter ever returns.
- **Trust identity is (real module path, content hash)** — names/basenames
  collide across sources, symlinks can be repointed, and files can be
  overwritten after approval, so approving pins the resolved path AND the
  exact bytes. A swapped/repointed file reverts to pending (re-approve). No
  pattern matching anywhere; the CLI resolves a human name to its unique path.
- **Known residuals (accepted, single-user box; #670 follow-up if it goes multi-tenant):**
  (a) *Import-time TOCTOU* — the hash is re-checked fresh each turn (a
  persistently-swapped file is excluded next turn), but the SDK re-reads the
  approved path at import with no integrity hook, so a swap in the narrow
  window between our re-hash and the loader's read would import unverified
  bytes; exploiting it needs an agent-planted background writer (already a
  deeper compromise). (b) *Content-blind SDK extension cache* — re-approving
  EDITED extension content keeps running the old bytes for the rest of the
  process for the same agent (cache keyed by path+cwd, not content;
  clearExtensionCache isn't exported); a restart or another agent's turn
  flushes it. Revoked paths aren't passed to the loader at all,
  but see (d). (c) *mode 'all' is user-scope* — loads every
  user-scope discovered extension (not per-agent workspace/project scope),
  keeping list()==turn; 'all' is an explicit trust-everything escape hatch.
  (d) *A revoked extension's model provider outlives it* — one it registered
  (`pi.registerProvider`, `registerVirtualModel`) stays in the shared
  `ModelRuntime`, callable, until Bakin restarts.
- **No turn ever installs or probes Pi packages.** The SDK's loader resolves
  `packages[]` on every reload — installing missing ones (postinstall =
  arbitrary code) and running the settings-configured `npmCommand` to locate
  the npm root, neither offline-gated. A Bakin turn hardens its
  SettingsManager (strips `packages[]`, pins `npmCommand` to the real binary)
  and forces `PI_OFFLINE`, so an agent that writes `packages`/`npmCommand`
  into its own workspace settings can't self-trigger code execution.
  Installing Pi packages stays a terminal act (`pi install`).
- **Discovery is the SDK package manager** (`resolve()` with `onMissing:
  'skip'` — paths only, no imports, no installs, no network): it sees npm/git
  packages, loose files/dirs, object-form `packages[]` entries and both
  scopes, with the loader's own enable rules applied.
- ONE trust engine: `src/core/runtime-extensions.ts` (list/allow/revoke,
  audited) behind `GET/POST /api/runtime/extensions[/allow|/revoke]`,
  `bakin runtime extensions {list,allow,revoke}`, the hub's Extensions
  section (Runtimes tab, ConfirmDialog with the trusted-code + spends-
  outside-budget-caps disclosure), and the `pi.extensions` doctor check
  (pending → warn pointing at the hub). Allow refuses ids discovery doesn't
  know. Sessions are per-turn: trust changes apply next turn, no restart.
- Contract: `extensions?: RuntimeExtensionsAccess` (optional, feature-
  detected; `.extensions!.` is arch-banned). Discovery NEVER executes
  extension code.

## Per-run workspace isolation (same-agent concurrency)

Pi declares `concurrency.sameAgentTurns: 'isolated'`: `MessageArgs.runWorkspace` moves ONLY the
session's tool-execution cwd (`createAgentSession({cwd})`). The resource loader, settings
manager, session store, and prompt assembly stay workspace-pinned — an isolated turn's prompt is
byte-identical to a workspace turn's (SDK-verified: context/skills discovery rides the LOADER's
cwd). Seeding (`src/run-workspace.ts`): workspace-root `*.md` symlinks into the run dir (memory
writes flow home; settle-time recovery copies back rename-severed links); git checkouts are
NEVER seeded (`.git` guard). `recordThreadSession`'s RMW must stay fully synchronous
(comment-pinned) — concurrent same-agent settles rely on single-event-loop atomicity.
Conformance: the isolation probe (`pi.conformance.test.ts`) runs two concurrent bash-tool turns
in handed dirs. Deep reference: `.claude/knowledge/same-agent-concurrency.md`.
