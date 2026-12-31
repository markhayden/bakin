# Plugin System — Deep Reference

## Overview

Bakin's plugin system is three things working in concert:

1. A **runtime contract** — every plugin exports a `BakinPlugin` with an
   `activate(ctx)` that runs once during server boot, and a client
   module that calls `registerPlugin({ id, navItems, slots })` during
   browser boot.
2. A **build pipeline** — via `Bun.build()`. Core plugins build at
   repo-build time (`scripts/build-plugins.ts`) to `dist/` holding browser
   assets only (`client.js` + optional `client.css`; `serverEntry: false` —
   core server code is statically imported from source, #421; client-less
   plugins like git/images have an empty dist). User plugins build in-binary
   (`packages/host/src/plugin-host/user-plugin-builder.ts`) on install to
   `dist/{index.js, client.js}` — they DO need the server bundle for
   runtime activation. The server build fails if the emitted bundle
   retains any host-provided browser external (react & friends) — client-only
   SDK subpaths (`slots`/`components`/`ui`/`hooks`) are rejected in server
   entries; the root barrel + `routing`/`types`/`utils` are
   server-safe (the slots registry core is split into
   `packages/sdk/src/slots/registry.ts` precisely so the barrel stays
   react-free — guard: `assertServerBundleExternalsClean` in
   `src/core/whiskit/build.ts`, #267 residual).
3. A **shared runtime identity** — plugins mark `react`,
   `@makinbakin/sdk/*` and `zod` as externals. The browser import map
   (`packages/host/public/index.html` + `scripts/build-vendors.ts`)
   points those specifiers at singleton vendor bundles, so every
   plugin shares one React, one SDK and one zod with the shell (zod
   joined in #948 — before that the SDK's routing chunk, health and
   workflows each carried ~400 KB of their own). zod is browser-provided
   only: a plugin still DECLARES it, because its server bundle runs
   under `--packages external` and needs it installed, and the import
   scan (`src/core/whiskit/import-scan.ts`) deliberately builds its
   host-provided set from React + SDK, not from `PLUGIN_CLIENT_EXTERNALS`.

Published artifacts record the externals contract `react19-sdk-focused-v2` in
their provenance. The focused family retired the metadata entrypoint:
previous-family artifacts need a rebuild and are refused at install or marked
`needs-update` by the host. Versions are additive within a family — v2 added
zod to the provided set, so a v1 artifact (its own zod inside) still loads on
a v2 host, while a v2 artifact on a v1 host is refused (it would 404 on
`zod`); neither old hosts nor new hosts accept artifacts from a different
family. The release guard (`scripts/check-plugin-contract.ts`) only gates
FAMILY changes for the contract itself, so v1 → v2 shipped guard-free (its
manifest check runs on every release — see below).

A family change is therefore a fleet event, and two things keep it from
stranding users (rc.41 left projects + terminal dark on margo until Bits
published):

- **Release guard** — `scripts/check-plugin-contract.ts` runs in release prep
  and in `release.yml`'s gate BEFORE the tag is created. When
  `EXTERNALS_CONTRACT`'s family differs from the previous release tag's, every
  official Bits plugin (the curated catalog's non-builtin `github:` plugins)
  must already have a published release that runs on the new contract and
  this version (its `bakinRange` may require it) for every release platform,
  or the release refuses. Publish Bits first, then cut Bakin.
  On EVERY release (family changed or not) it also downloads the release each
  official plugin would be installed at (`newestCompatibleVersion`, sha256
  pinned) and runs this host's manifest check on its `bakin-plugin.json`. A
  manifest rule can tighten without the contract moving: rc.47 required
  `args` on dispatched CLI commands inside an unchanged family, and the
  published Messaging and Projects would have been refused at install and
  at boot (`manifest_invalid`) had Bits not published first.
- **Compatible upgrades** — `src/core/whiskit/compatible-version.ts`
  (`newestCompatibleVersion`) is the ONE answer to "which published version
  can THIS host run" (contract + `bakinRange`, newest first, platform then
  neutral). The artifact upgrade lane, the updates engine's `plugin` source (what
  `bakin plugins list --check` and Health read, #1007) all use it — never
  the index's `latest`, which may target another host. Health's
  `plugin-artifacts` check offers the one-click `plugin-upgrade`
  repair (renamed from `upgrade-plugin-artifact` in the self-healing
  initiative; `plugin-reinstall` is the fallback that re-stages the RECORDED
  install through `upgradePlugin({ reinstall: true })` — every lane honours
  it, a reinstall never upgrades) when a stranded plugin's source has a compatible release (any — a
  rebuild published under the installed version counts, because the
  installed artifact does not run): `plan()` previews and puts the IDENTITY in
  the change targets (`plugin:<id>@<version>#<manifestSha>`,
  `plugin:<id>:bin:<name>@<version>#<sha256>`, one row per new permission) —
  approvals freeze targets and Apply refuses a re-plan whose targets differ;
  safety is `manual` so escalation asks for that approval; `apply()`
  re-previews and commits ONLY when version, manifest and binaries equal what
  was approved, then activates — and `gateUpgradeConsent` validates a
  supplied consent EVERY time (manifest, permissions, binaries), not only
  when something new needed consent, so a republish between preview and
  commit bounces. What the source offers is the updates engine's `plugin:<id>`
  record (#1007) — the check never reads an index itself, so a slow release
  host never costs it its local verdict; a compatible rebuild under the
  installed version is the record's `compatible-rebuild` offer. No compatible
  release yet ⇒ the incident says so (`await-compatible-release`, the
  record's `blocked` reason) instead of pointing at an upgrade that would
  refuse. `artifactUpgradeTarget` is the one upgrade decision (a working
  install only moves forward; a stranded one takes any compatible release;
  "runs" includes the installed artifact's `bakinRange`), shared by the
  upgrade lane and `--check`, so availability never names a release the
  upgrade would refuse. The guard judges the commit that SHIPS
  (`--at <commit>`; the gate resolves an existing tag's commit for a retry).

Cross-plugin communication never goes through direct imports. On the
server it goes through the HookRegistry
(`packages/core/src/hooks/hook-registry.ts`). On the client it goes
through `@makinbakin/sdk/hooks` (data hooks) and slots.

## Core vs user plugins

Structurally identical, different source locations and install paths:

| | Core plugins | User plugins |
|---|---|---|
| Source | `plugins/<id>/` in repo | `~/.bakin/plugins/<id>/` |
| Build timing | Build-time (`scripts/build-plugins.ts`) | Install-time (`buildUserPlugin()`) |
| Registration | `bakin.config.ts` enables them | Scanned from `~/.bakin/plugins/` at boot |
| Override | User plugins override cores of the same id | — |
| Dependencies | Share the repo's `node_modules` | Get their own `bun install` when declared |

The runtime plugin loader doesn't care which bucket a plugin came from.
Same manifest shape, same `dist/` layout, same `activate` contract.

## Plugin Lifecycle

```
Server boot (server.ts)
    ↓
bakin.config.ts → registerCorePlugins(CORE_PLUGIN_IMPORTS)
Scan ~/.bakin/plugins/ → merge user plugins (override cores by id)
    ↓
PluginRegistry.initialize():
  1. Read every bakin-plugin.json (pull dependencies list)
  2. Topological sort (Kahn's algorithm)
  3. Cycle detection → log error, skip cycle
  4. Missing dependency → log warning, load anyway (soft)
    ↓
For each plugin (in sorted order):
  dynamic import → extract BakinPlugin → run migrations →
    create PluginContext → call activate(ctx)
    ↓
All registrations stored in PluginState per plugin
    ↓
pluginRegistry.onAllReady() → calls plugin.onReady() on each plugin
    ↓
HTTP server begins accepting traffic
    ↓
On shutdown (SIGTERM): pluginRegistry.shutdownAll() →
  calls plugin.onShutdown() in reverse order

Browser boot (packages/host/src/main.tsx) — LAZY since Whiskit P1
    ↓
ReactDOM renders <PluginHost><Shell/></PluginHost>
    ↓
PluginHost.useEffect:
  1. fetch('/api/plugins/manifest') — includes contributes.{nav,routes,slots,eager}
  2. applyManifestMetadata: setManifestNav per plugin (sidebar renders from
     manifest JSON) + configureLazyPlugins (slot/route → owning plugin index)
  3. Import ONLY eager plugins: contributes.eager (tasks, health — nav-badge
     providers) or legacy clients with no declarative metadata
  4. setReady(true) → shell renders; sidebar nav is complete already
  5. Lazy plugins import on first demand: <Slot> render of a declared slot, or
     the plugin route catch-all matching a declared route pattern. Load states
     (idle/loading/loaded/error) live in the SDK lazy store; failed imports
     render inline errors with retry. After every client import a drift check
     compares runtime registrations vs manifest declarations and console.warns.
  6. Each plugin's client.js runs registerPlugin({...}) as a side effect.
     Runtime navItems override manifest nav while registered (conditional-nav
     escape hatch); unregisterPlugin never clears manifest nav.
```

The CI twin of the runtime drift check is `tests/plugins/manifest-drift.test.tsx`
— it imports every clientful core plugin and fails on declaration drift, and
pins the eager list (tasks + health only).

## Startup Diagnostics

Plugin startup timing is local-only observability and is disabled by default for
normal service/autostart runs. Enable it persistently with:

```sh
bakin diagnostics startup on --slow-ms 250
bakin restart
```

Disable it with:

```sh
bakin diagnostics startup off
bakin restart
```

The command writes `diagnostics.startup` in `~/.bakin/settings.json` and does
not require the server to be running. One-off environment overrides still work:
`BAKIN_STARTUP_DIAGNOSTICS=1|0`, `BAKIN_CONSOLE_FORMAT=verbose`, and
`BAKIN_LOG_LEVEL=debug`.

Server-side spans are emitted through the structured logger with
`data.category: "startup"` and include `phase`, `span`, `durationMs`, `status`,
and optional `pluginId`, `pluginSource`, and `count` fields. They are written to
`~/.bakin/logs/server.log` when diagnostics and file logging are enabled. Use
`BAKIN_CONSOLE_FORMAT=verbose` or `BAKIN_LOG_LEVEL=debug` to show them in the
terminal for a foreground run.

Slow startup spans emit a `slow startup span` warning. The default threshold is
250ms and can be adjusted persistently with `bakin diagnostics startup on
--slow-ms <milliseconds>` or for one run with
`BAKIN_STARTUP_SLOW_MS=<milliseconds>`.

Current plugin-related spans cover:

- `pluginRegistry.initialize` and `pluginRegistry.loadUserPlugins`
- Per-plugin `plugin.load`, `plugin.import`, `plugin.migrations`,
  `plugin.activate`, and `plugin.skills`
- `pluginRegistry.onAllReady` and per-plugin `plugin.onReady`
- User-plugin build stages: dependency install, server build, client build, and
  total build/skip status
- `/api/plugins/manifest` total route time and update-check timing. Per-plugin
  asset version lookups are slow-warning-only to avoid dumping one row per
  plugin asset on every page load.

Browser-side "Loading plugins" timing is separate from server activation. The
browser PluginHost reports to `console.debug('[bakin] startup span', ...)` only
when diagnostics are explicitly enabled by one of these controls:

- The dev-client script tag is present (`/__bakin-dev/client.js`)
- `window.localStorage.setItem('bakin:plugin-diagnostics', '1')`
- URL query string `?bakinPluginDiagnostics=1`

Browser spans currently cover manifest fetch, CSS injection, per-plugin client
import, total PluginHost boot, and a compact startup resource timing summary
with the slowest local resource requests observed during plugin boot. Do not
treat the loader text as proof that server plugin activation is slow until both
server and browser spans have been checked.

Diagnostics are also buffered locally on
`window.__bakinStartupSpans` while browser plugin diagnostics are enabled. To
copy the latest resource summary from DevTools:

```js
copy(JSON.stringify(window.__bakinStartupSpans?.filter(s => s.span === 'pluginHost.resourceSummary').at(-1), null, 2))
```

In development, React StrictMode mounts `PluginHost` twice to detect effect
issues. PluginHost shares in-flight boot work across that immediate remount so
the manifest/import cycle only starts once, but older diagnostics may show
duplicate boot spans from before this guard existed.

Plugin client JS is imported with `?v=<mtime>`. Plugin asset responses with a
`v` query are cacheable by URL, even in dev, so ordinary reloads over a remote
connection do not need to redownload unchanged plugin bundles. Unversioned dev
asset URLs remain `no-store` so direct requests still pick up rebuilt files.

Large text-like startup responses are compressed when the browser advertises
`br` or `gzip`: host JS/CSS/HTML/JSON/SVG, plugin client JS/CSS, and Web API
JSON responses served through `dispatchWebHandler`. Compression skips SSE,
already-encoded responses, small payloads, non-2xx responses, and responses
that do not shrink. In DevTools resource timing, a healthy remote reload should
show `encodedBytes` materially lower than `decodedBytes` for large JS/CSS/JSON
resources.

## User Plugin Lifecycle (install / upgrade / remove)

User plugins (under `~/.bakin/plugins/<id>/`) have a full install ledger
+ teardown story. Core plugins do not — they ship with the binary and
refuse all lifecycle mutations via `isCorePlugin()`.

### Install ledger — `~/.bakin/plugins/lock.json`

Canonical install state for every user plugin. Atomic IO via tmp+rename
through `packages/core/src/plugins/lockfile.ts` (mirrors the agent-
packages lockfile pattern). Schema:

```ts
{ version: 1, plugins: Record<id, PluginLockEntry> }

PluginLockEntry {
  source         // git URL or absolute local path
  type           // 'github' | 'local'
  ref            // default branch name; '' for local
  commitSha      // resolved sha at install/upgrade; '' for local
  installedAt    // ISO 8601
  upgradedAt?    // ISO 8601, set on first upgrade
  version        // from bakin-plugin.json
  permissions    // string[], strict against PermissionSchema enum
  manifestSha    // sha256 of bakin-plugin.json
  sourceTreeSha? // install/upgrade time tree sha (local only) — installed
                  // provenance; "is there something newer" is the updates
                  // engine's record (#1007), never a lockfile marker
  sourceTreeShaAlgo? // which hasher produced sourceTreeSha (absent = legacy 1)
  installedSkills? // runtime skill names this plugin shipped — the
                  // authoritative allowlist for uninstall (defeats fake
                  // .installedBy markers per #119 hardening)
  installedBins?   // [{ name, sha256 }] — binaries this plugin installed into
                  // ~/.bakin/bin (spec plugin-managed-binaries). Together with
                  // the packages lockfile's `bin` projections this is THE
                  // ownership authority for the shared bin dir (bin-owners.ts);
                  // on-disk .installedBy markers are informational only.
}
```

Pure mutators (`addPlugin`, `removePlugin`, `updatePlugin`) never touch
fs. `setCorePluginCheck(predicate)` wires defense-in-depth so mutators
throw for core ids. Set during `pluginRegistry.initialize()`.

Version reporting rule: Health and registry snapshots report core plugin
versions from the bundled plugin export, but user plugin versions come from
`~/.bakin/plugins/lock.json` when a lockfile entry exists. This keeps the UI
and CLI aligned with install/upgrade provenance instead of whatever a loaded
module or copied manifest happens to expose at runtime.

### Install flow — `bakin plugins install <src> [--ref <ref>] [--yes]`

Two-phase with a HMAC-signed consent token binding to defend against a
source-swap-after-prompt attack (the prompt approves source A but the
commit submits source B):

1. CLI POSTs `/api/plugins/install` with `{ source, type, ref? }` (no
   `accepted`).
2. Server parses `@ref` for shorthand sources or accepts `--ref` as the
   request-body `ref`, rejects conflicts, clones to staging at that ref,
   validates manifest + permissions + `requires.bins`, parses the manifest
   version, and computes `manifestSha`. **Bin preflight** runs here, before
   consent and before any mutation (`src/core/plugins/bin-preflight.ts`):
   every declared bin needs a download for this platform (400) and no
   other owner — pack or plugin — may pin the same `~/.bakin/bin` target
   at a different sha (409, both owners named). A doomed install is
   refused without asking the user to consent to it.
   Before any target-dir copy/build, it also validates `dependencies`:
   each dependency must be a core plugin, an installed user plugin, or
   in the selected recommended-plugin install plan. Missing deps return
   HTTP 400 and the staging dir is removed.
   If `settings.plugins.requireSignatures === true`, the same pre-copy
   phase verifies `bakin-plugin.json.signature` against
   `settings.plugins.trustedSigners`; unsigned, untrusted, or tampered
   manifests fail with `plugin.install.rejected`.
3. If permissions OR declared bins are non-empty AND `accepted !== true`,
   server returns `{ awaitingConsent: true, id, version, permissions,
   bins, consentToken }` and tears down staging. `bins` is the
   platform-resolved disclosure (`consentBinsOf`: name, version, pinned
   sha, size hint) — Explore's consent dialog and the CLI prompt print it
   ("Downloads into ~/.bakin/bin"). The token is HMAC-SHA256 over
   `{source identity, manifestSha, permissions, bins, expiresAt}` with a
   process-lifetime key (5-minute TTL). The source identity includes
   the requested ref when one was supplied, so preflight and commit
   cannot silently swap refs.
4. CLI surfaces the consent prompt.
5. On accept, CLI re-POSTs with `{ source, type, ref?, accepted: true,
   consentToken }`. Server re-clones, recomputes `manifestSha`, then:
   - Verifies the token signature + expiry.
   - Asserts `token.source === source identity` (refuses on mismatch).
   - Asserts `token.manifestSha === fresh manifestSha` and the same bins
     (if the manifest or a bin declaration changed between preflight and
     commit, returns awaitingConsent again with `manifestChanged: true` +
     a fresh token + the new diff).
   - On full match, commits through the **replace transaction** (below):
     place files → `buildUserPlugin()` → download + verify bins → write
     the lockfile entry.

Both phases are **operations** (#895; `.claude/knowledge/operations.md`):
the route answers 202 `{ operationId, bootId }` and the old JSON body
becomes the operation's result (`outcomeFromResponse`). The **preview**
(`PLUGIN_PREVIEW_PLAN`, fetch + check, holds nothing, no point of no
return) never installs — it ends `awaiting_consent` (permissions/bins to
disclose) or `ready` (nothing to consent to, token still minted). The
**commit** (`accepted: true` + token, `PLUGIN_COMMIT_PLAN`) owns
`install-state`; its point of no return is the replace transaction's
journal-first rename, and every transaction phase (build output, bin
downloads as items with byte progress) reports through the operation —
which is how Explore, Health and the CLI show progress. Clients follow
with `startOperation`/`useOperation` and render `OperationProgress`.

Plugins with no permissions and no bins skip the consent gate (no token
needed). `--yes` short-circuits the prompt for scripted/CI installs but the
token round-trip still runs for the binding check.

### Replace transaction + boot recovery — `src/core/plugins/replace-transaction.ts`

THE one way `~/.bakin/plugins/<id>/` changes. Install and every upgrade
lane run `replacePluginDir(...)` inside an operation that owns
`install-state` (the commit's point of no return is entering `replace`):

```
journal → backup → sentinel → place → build → bins → ledger → commit
```

- **journal**: `.bakin-backup-<id>/journal.json` is written atomically
  (tmp + rename) BEFORE anything moves — the authority for recovery. It is
  root-relative (bin NAMES, `backup: boolean`, `ledgerBefore` — the previous
  lockfile row or null, `committed`), so a moved home still recovers.
- **backup**: the existing directory is renamed aside to
  `.bakin-backup-<id>/plugin` (same filesystem, atomic).
- **sentinel**: `.bakin-install.json` inside the target is a COPY of the
  journal that exists only so the loader hides the in-flight directory;
  recovery reads the journal when both exist.
- **place / build** are the lane's steps.
- **bins**: BEFORE the installer writes anything, every declared bin is
  journaled — an existing target (a re-pin, or a shared bin whose marker
  the installer re-stamps) is copied to `.bakin-backup-<id>/bin/<name>`
  with its marker (`replacedBins`); one that does not exist yet is recorded
  as `intendedBins`. Only then `installPluginBins` runs (skips identically
  pinned targets — shared bins are never re-downloaded or deleted) with
  `stage: 'bins'` progress. A crash between the installer's rename and its
  marker write is covered: the intent was journaled first.
- **ledger**, then **commit**: the journal is rewritten with
  `committed: true` (the durable commit point), then the sentinel and the
  backup dir are removed.

Any failure calls `restoreFromJournal` — intended bins deleted (marker
FIRST: an extension-less path reads as a directory to the sidecar helper
once the file is gone), replaced bins and markers moved back, the broken
target renamed ASIDE into `<backup>/discard-*` (a directory rename is
atomic whatever a straggling writer is doing inside it — `rm` then
rename-into-the-hole raced such a writer and failed `ENOTEMPTY` on CI, #978;
the suspect is git's detached `gc --auto` after the lane's fetch/merge),
backup renamed back, ledger row restored (or removed for a first install)
— and ONLY THEN the backup dir retired: renamed WHOLE into
`.bakin-trash-<id>-<stamp>/` (`retireBackupDir`) and deleted best-effort
(`removeTrash`, never thrown — Bun ignores `rmSync` retry options, so there
is no retry, just a later sweep). The committed path retires its backup the
same way. Trash carries no meaning and is never read, so a partial delete
can never produce an ambiguous backup dir (a journal gone, a subtree left);
a backup dir is either whole with its journal or gone, and `backup: true`
without `backup/plugin` also describes a completed rollback whose trash
rename failed — the keep-the-target rule is right for both. `sweepPluginTrash`
runs at boot (`recoverInterruptedPluginOps`) and at the start of every
operation; the loader hides dot-dirs. The operation's own error is always
what the caller sees; a rollback that stumbles is logged beside it. The two
renames are not an atomic exchange — a writer addressing the absolute path
could still recreate it in between; what Bakin controls is that it starts no
such writer: every git it spawns goes through `gitArgs`
(`packages/core/src/net/git-args.ts`: `gc.auto=0`, `gc.autoDetach=false`,
`maintenance.auto=false`; `tests/architecture/git-foreground-args.test.ts`
fails on any raw `spawn('git', …)`). The SAME routine runs at boot (`install-recovery.ts`,
`recoverInterruptedPluginOps`) BEFORE user-plugin discovery. Because the
journal precedes the first rename and `committed` precedes the backup
deletion, no on-disk state is ambiguous: a backup dir with a committed
journal ⇒ finish the cleanup; a backup dir with an in-flight (or
unreadable) journal ⇒ full restore — including the window between creating
the empty target and writing its sentinel, while `backup: true` without a
`backup/plugin` dir means the rename never happened and the target IS the
previous install (kept, never removed); a sentinel-bearing target with no
backup dir ⇒ restore from the sentinel. The loader
(`isLoadableUserPluginDir`) additionally skips dot-prefixed entries
(backups, staging clones) and any dir still carrying a sentinel. A new
operation on an id first recovers that id's leftovers.

**install-state:** `~/.bakin/install.lock` is ONE atomic (O_EXCL) lock — the
`install-state` operation resource (`.claude/knowledge/operations.md`
§ Resources). The operation that declares it owns it for its whole run;
ownership is reentrant only within that operation's async continuation
(AsyncLocalStorage). A second operation needing it **waits visibly**
(`waitingFor` names the holder) instead of failing. Bounded synchronous
writers (unlink, lesson toggle, skill-map apply) take it with `holdNow`,
which never waits and answers **409** `install_busy` naming the holder.
Inner writers (`installPluginBins`, `installManifestBins`,
`replacePluginDir`, `upgradePlugin` commits, …) call
`assertResourceHeld('install-state', …)` — calling one outside an owner
throws, and `tests/architecture/operations-install-state.test.ts` keeps
every caller owned.

### Signature Policy

Default behavior is trust-on-first-use: unsigned plugin manifests install,
link, and upgrade normally, and the lockfile records the source plus
`manifestSha`.

Set `plugins.requireSignatures: true` in `~/.bakin/settings.json` to fail
closed for install, dev-link, and upgrade. Trusted roots live in
`plugins.trustedSigners` and may be:

- `sha256:<hex>` — SHA-256 fingerprint of the Ed25519 SPKI DER public key.
- Raw base64 Ed25519 SPKI public key.
- `ed25519:<base64-public-key>`.

Manifest shape:

```json
{
  "signature": {
    "algorithm": "ed25519",
    "signer": "markhayden",
    "publicKey": "base64-spki-public-key",
    "signature": "base64-signature"
  }
}
```

The signature covers canonical JSON for `bakin-plugin.json` with the
top-level `signature` block omitted. `signer` is display metadata only;
trust is bound to the key or fingerprint.

### Dependency Validation

`dependencies` in `bakin-plugin.json` are Bakin plugin IDs, not npm
packages. npm packages are handled by `buildUserPlugin()` from the
plugin's `package.json`; plugin dependencies are runtime/load-order
contracts.

Validation surfaces:

- Generic copied installs (`bakin plugins install <source>`) refuse a
  plugin before copy/build if any declared dependency is missing.
- Dev installs (`bakin plugins install --dev <path>`) apply the same
  dependency check before linking.
- Recommended onboarding installs use the curated
  `RECOMMENDED_PLUGINS` list as the official dependency index, validate
  all selected plugins before installing, and topologically order selected
  plugins while preserving curated order for independent entries.

There is intentionally no implicit third-party network install from an
arbitrary manifest dependency. If a dependency is not core, installed, or
part of the selected official onboarding set, the user gets a clear error
and can choose what to install.

#### Monorepo `#subpath` syntax (Phase 1)

`bakin plugins install github:user/repo#plugins/foo` installs one
plugin from a multi-plugin repository. The shared parser at
`packages/core/src/plugins/source.ts` is the single source of truth for
both the install endpoint and the upgrade flow — they used to carry
their own copies of the same logic with a comment promising lockstep.

Behavior:

- Subpath is optional; without `#` the install/upgrade flows behave
  exactly as before.
- The install flow clones the parent repo to staging and copies only
  `<staging>/<subpath>/` to `~/.bakin/plugins/<id>/`. The cloned repo's
  `.git/` is dropped along with the rest.
- The lockfile records the full source string with `#subpath` so the
  upgrade flow can re-resolve it. Subpath upgrades take a different
  path (`upgradeGithubSubpath`): re-clone to staging, run the same
  consent gate against the subpath manifest, then replace the plugin
  dir with the subpath contents. The in-place `git fetch`+`git merge`
  flow used by non-subpath upgrades cannot apply here since there's no
  local `.git/` to fetch into.

#### Git ref pinning

Install supports both `bakin plugins install github:user/repo@v1.2.3`
and `bakin plugins install github:user/repo#plugins/foo --ref v1.2.3`.
Inline `@ref` parsing is intentionally limited to shorthand sources so
`git@github.com:owner/repo.git` remains unambiguous; full URL and
`file://` installs use `--ref`.

The lockfile records:

- `source`: the original install source string.
- `ref`: the requested ref when supplied, otherwise the cloned symbolic
  branch when available.
- `commitSha`: `git rev-parse HEAD` captured from the staging clone
  before subpath installs drop `.git/`.

Exact commit refs are supported. The installer first tries a shallow
`git clone --branch <ref>` for branch/tag refs, then falls back to a
full no-checkout clone plus detached checkout so raw commit shas work.
- Subpath validation is enforced at three layers: the lockfile schema
  (`SourceStringSchema` in `lockfile.ts`), the shared `parseGithubSource`
  parser, and a defensive `realpathSync` containment check after the
  clone. Each rejects empty subpaths, leading/trailing slashes, `..`/`.`
  segments, and multiple `#` delimiters.
- `#subpath` is **not** supported for `type: 'local'` installs — point
  the local path directly at the plugin dir instead.

### Import/export flow — `bakin plugins export|import`

`bakin plugins export [file]` serializes the installed user-plugin set
from `~/.bakin/plugins/lock.json` into a small portable manifest. With
no file argument it prints JSON to stdout. The manifest stores the
plugin id, source, type, requested ref, resolved commit SHA, version,
and dev-link fields when the plugin was installed with
`bakin plugins install --dev`.

`bakin plugins import <file> [--yes] [--force]` reads that manifest and
replays installs through the normal `/api/plugins/install` endpoint.
This deliberately reuses the existing manifest validation, permission
consent, dependency validation, build, activation, and lockfile write
paths instead of writing directly to `lock.json`.

GitHub imports prefer `commitSha` over `ref`, so exported plugin sets
reinstall the exact commit when provenance exists. Local copied plugins
use their recorded absolute source path. Linked dev plugins are restored
as dev installs (`dev: true`) using `linkedSource`; if that path is not
present on the target machine, import fails clearly for that plugin.

Import does not add dependency metadata to the export format. Instead it
does retry passes: plugins whose install fails are retried after later
entries have had a chance to install. That covers dependency ordering
without creating a second plugin package schema.

### Upgrade flow — `bakin plugins upgrade <id> [--yes]`

`src/core/plugins/upgrade.ts`. Refuses core plugins. Reads the
lockfile entry and verifies the currently installed manifest before
source-specific no-op checks. That means flipping
`plugins.requireSignatures` to true makes existing unsigned plugins fail
closed on their next upgrade attempt until they are reinstalled from a
trusted signed source. Then it determines source type:

- **github**:
  1. `git remote set-url origin -- <lockfile.source>` — pins origin so
     a malicious in-place tampering of `.git/config` can't redirect the
     upgrade to attacker.com.
  2. `git fetch origin -- <ref>` (read-only on working tree).
  3. Compare local HEAD sha to remote — true noop if they match AND
     `lockfile.commitSha === remoteSha`.
  4. Read remote manifest via `git show origin/<ref>:bakin-plugin.json`
     (still read-only on working tree).
  5. **Asserts `manifest.id === id`** — refuses if the upgraded manifest
     declares a different id (anti-impersonation; otherwise a user
     plugin could rename to `tasks` and clobber a core plugin after
     restart).
  6. Verify the remote manifest signature when required.
  7. Run the ONE consent gate (`gateUpgradeConsent`, below).
  8. Force-push detection via `git merge-base --is-ancestor` (read-only,
     BEFORE the transaction), then inside the replace transaction: copy
     the backed-up clone in, `git merge --ff-only`, build, install the
     new manifest's bins, project the upgraded plugin's
     `defaults/runtime-skills/` assets into the runtime skill store, write
     the lockfile (incl. `installedBins`). Unexpected asset install errors
     fail the upgrade and restore the previous state; `.userEdited` skills
     are skipped and reported. After the ledger write, bins the new
     manifest dropped are deleted with zero remaining owners
     (`sweepDroppedBins`, audited `plugin.upgrade.bins_dropped`).

- **local**: re-resolve recorded source path; error if missing.
  Compute deterministic source-tree sha (skip `node_modules`/`dist`/
  `.git`, content + path only — no mtimes). No-op if unchanged.
  Read source manifest directly (no copy yet), assert manifest.id
  stable, verify signature when required, run the consent gate. Only
  then, inside the replace transaction: cpSync + rebuild + bins +
  runtime-skill assets + lockfile; then the dropped-bin sweep.

- **github subpath** and **Whiskit artifact** lanes: same gate, same
  transaction (`place` copies the staging clone's subpath / moves the
  extracted artifact in; the artifact lane has no build step).

**Consent gate (`gateUpgradeConsent`, `upgrade-gate.ts`)** — one function
for all four lanes, run BEFORE any mutation: bin preflight (platform +
pin conflicts, fail closed → `UpgradeRefusedError`), then consent judged
from the validated TARGET manifest alone (#898 PR I, 2026-10-19): ANY
declared permission or binary needs consent, unchanged ones included. The
lockfile is inventory and cleanup bookkeeping only — never the baseline —
so an edited lock entry cannot remove the prompt (the retired lock-diff
helpers `diffNewPermissions`/`diffNewBins`/core `newPermissions` are gone).
`ConsentBin.member` is part of the consent identity the token binds.
`UpgradeOptions.yes` is gone; the option is `accepted: UpgradeConsent`
(`{ manifestSha, permissions, bins }` — the declaration the route verified
out of a token). A declaration without `accepted` → `{ awaitingConsent:
true, declaredPermissions, declaredBins, consent }` (the FULL declaration
for every surface to disclose); a supplied `accepted` that no longer
matches the target (manifest, permissions or binaries) → `awaitingConsent`
+ `manifestChanged: true` — checked every time one is supplied; otherwise
proceed. Only a target that declares nothing needs no consent. The CLI
prompt never auto-accepts an `awaitingConsent` answer, even with an empty
or missing declaration.

**Route — two-phase like install.** `POST /api/plugins/upgrade
{ pluginId }` previews; when the target declares anything it answers
`{ ok: false, awaitingConsent: true, declaredPermissions, declaredBins,
consentToken }` with the
token bound to `upgrade:<id>` + `manifestSha` + full permissions + bins.
`{ pluginId, accepted: true, consentToken }` commits only while the target
still matches (else bounce + fresh token). Tokens for another plugin,
forged or expired tokens → 400. Like install, both phases are operations:
the preview holds nothing and ends `awaiting_consent` or `ready` (with a
token either way); the commit owns `install-state`. Callers round-trip the token: the CLI (`--yes` accepts the
preview in place of the prompt; a changed target re-prompts, bounded to 3
rounds) and the Health inventory's "Approve update" button (which lists
the downloads).

All upgrade branches read the target manifest BEFORE committed disk
mutation so a declined upgrade leaves the plugin dir + lockfile
exactly as they were, and a FAILED upgrade restores them byte for byte
(directory, binaries, markers, ledger row — S14).

Committed upgrades return a `pluginAssets` report with installed,
unchanged, and `.userEdited`-skipped runtime skills, plus `droppedBins`.
No-op and awaiting-consent responses do not project assets.

### Upgrade-available detection — `bakin plugins list [--check]`

Plain `list` reads `GET /api/plugins/manifest`, whose `upgradeAvailable` /
`updateObservedAt` are projected from the updates engine's `plugin:<id>`
record (#1007; the engine's plugin source observes the artifact index,
`git ls-remote` or the local source tree on its schedule — no network on
the request path). `--check` asks for `?check=1`, which runs the engine's
plugin pass (waited) and answers with the refreshed projection; nothing is
written to the lockfile. Plain `list` shows a 7-day staleness hint when
`updateObservedAt` (the last SUCCESSFUL observation) is older than the
threshold. Lifecycle-checklist rows that mention `lastChecked` /
`remoteHeadSha` describe the pre-#1007 design and are historical.

Health System's Installed plugins inventory merges
`/api/plugins/health/registry` with `/api/plugins/manifest`. Initial and
background reads use cached manifest state; the explicit **Check for updates**
action runs the updates engine's plugin pass (`POST /api/updates/check?source=plugin`),
and the manifest's own `?check=1` runs that same pass server-side (waited)
before answering. Core/built-in plugin versions stay sourced from bundled
plugin exports; user plugin versions come from the lockfile rows, while
`upgradeAvailable` / `updateObservedAt` are projected from the updates engine's
records (an unskipped `update-available` record — `isUpdateOffered`; its last
successful `observedAt`). The lockfile holds installed provenance only: the
pre-#1007 check markers (`lastChecked`, `remoteHeadSha`,
`remoteArtifactVersion`, `remoteArtifactRebuild`, `lastSourceTreeSha`) and
`computeUpgradeAvailable` are gone — a legacy row's markers strip on read,
never rewritten. Exceptions (activation failures and available
updates) render before the full inventory. The in-list Update action calls the same
`POST /api/plugins/upgrade` endpoint as CLI upgrade and handles
`awaitingConsent` before mutating disk.

### Remove flow — `bakin plugins remove <id>` (#119)

Full teardown sweep through `packages/host/src/api/plugins/remove.ts`:

1. Refuse if `isCorePlugin(id)` (returns `{ core: true }` per CLI
   contract)
2. The removal is an operation (`PLUGIN_REMOVE_PLAN`, point of no return
   at start — no cancel) owning `install-state` for the WHOLE teardown
   (steps 2–7); a concurrent install makes it wait visibly before any
   hook, snapshot or deactivation runs — a plugin can never be left
   deactivated but installed. Then call `plugin.onUninstall(ctx)` if defined — log +
   audit + continue on error (a buggy hook must not trap the user)
3. Plan runtime skill cleanup — partition by the lockfile entry's
   `installedSkills` allowlist (the authoritative record of what this
   plugin actually installed) intersected with on-disk
   `.installedBy.pluginId` markers,
   honor `.userEdited` sentinels
4. Snapshot Bakin-owned data via `snapshotUninstall` →
   `~/.bakin/.uninstalled/<id>-<ISO>.tar.gz` (atomic tmp+rename via
   `Bun.spawn(['tar', ...])` against a staging dir for clean tarball
   structure: `plugins/`, `plugin-settings/`, `runtime-skills/`,
   `plugin-lock/`)
5. Sweep registries:
   - `hookRegistry.unregisterByPlugin(id)` — sweeps every handler
     tagged with the plugin id during `ctx.hooks.register`
   - `removeExecToolsByPlugin(id)` — filters by `bakin_exec_<id>_*`
     name prefix
   - `unregisterPluginNodeTypes`, `unregisterPluginNotificationChannels`,
     `unregisterPluginHealthChecks` — the Health sweep removes the owner's
     checks, repair actions, and cached snapshots
   - `unregisterPluginGates` — the plugin's `ctx.approvals` gates (its
     pending records stay; resolving one answers 503 until a gate returns)
   - `purgeContentType(table)` for every content type the plugin
     registered — atomic Antfly `dropTable`
6. Filesystem deletes — skill dirs (per plan),
   `~/.bakin/plugin-settings/<id>.json`, plugin dir
7. Remove lockfile entry, then delete the binaries the entry's
   `installedBins` named that no owner in EITHER lockfile still pins
   (`deleteBinsWithoutOwners` — the S6 rule shared with the upgrade
   sweep and the pack uninstaller; ledger first so the removed plugin no
   longer counts as an owner). Audited `plugin.uninstall.bins`
   `{ removed, kept }`; the response carries `bins: { removed, kept }`.
   The snapshot's `plugin-lock/<id>.json` still lists them (bytes are
   re-downloadable, not archived).
8. Audit log entry with sweep counts + snapshot path

Restart still required for the plugin's modules to be released from
the JS module cache; the registry sweep ensures no new invocations
land while in-memory state is being torn down.

### Restore flow — `bakin plugins restore <id>` (#165)

Pre-uninstall snapshots now have a bounded retention policy: keep the
latest 5 snapshots per plugin and keep every snapshot from the last 90
days. The cleanup runs lazily after successful snapshot writes and never
turns a successful uninstall into a failure.

`bakin plugins restore <id> --list` lists available snapshots. Restore
without `--snapshot` selects the newest snapshot; `--snapshot` accepts
the safe timestamp token or full tarball filename. Restore refuses to
overwrite an existing plugin dir or lockfile entry unless `--force` is
passed.

Restore extracts the tarball into a temp dir, validates every tar entry
before extraction, restores `plugins/<id>/`, optional
`plugin-settings/<id>.json`, runtime skill snapshots, and the captured
`plugin-lock/<id>.json` entry. New snapshots preserve original source
provenance for future list/check/upgrade behavior. Older snapshots that
lack a lock entry are restored as local plugins using the restored
manifest as the source of version, permissions, manifest hash, and
runtime skill ownership.

Restore runs as an operation (`PLUGIN_RESTORE_PLAN`, owns `install-state`,
point of no return at `place`) — the CLI follows it like install.

**CLI surface details:**
- The response includes `skillsMissing: string[]` listing skill names
  the lockfile claimed but which weren't on disk (or whose marker
  disagreed). The CLI surfaces this as a `WARNING: lockfile claimed N
  skill(s) not present on disk: <list>` line. Silent drift becomes
  visible.
- Snapshot failures don't block the rest of the cleanup, but the CLI
  exits non-zero (status 1) when `snapshot === null` so scripted
  callers can react. The user sees a `WARNING: pre-removal snapshot
  failed` line.

### Audit log surface

Lifecycle events are append-only to `~/.bakin/audit.jsonl`. Events
worth grepping:

```bash
# Activations — what permissions did each plugin request?
jq 'select(.event == "plugin.activate")' ~/.bakin/audit.jsonl

# Security-relevant events from install/upgrade/remove —
# rejections, snapshot failures, onUninstall errors. All carry
# `data.kind === 'security'`.
jq 'select(.data.kind == "security")' ~/.bakin/audit.jsonl
```

Specific `plugin.install.rejected` reasons (`data.reason` field):
- `path_traversal` — local source outside trusted roots
- `invalid_github_url` — URL parser refused the source string
- `invalid_plugin_id` — manifest.id (or basename fallback) failed the
  regex `/^[a-z][a-z0-9-]{0,39}$/`
- `invalid_permissions` — Zod enum rejected one or more entries
- `manifest_too_large` — bakin-plugin.json exceeds 1 MB
- `core_id_collision` — install requested an id already used by a
  core plugin (without `overrideCore: true`)
- `consent_token_missing` — accepted=true commit had no token
- `consent_token_invalid` — token failed signature/expiry verification
- `consent_source_mismatch` — token bound to a different source than
  the commit body's source

Specific `plugin.upgrade.rejected` reasons (`data.reason` field):
- `core_plugin` — caller asked to upgrade a built-in
- `manifest_id_rename` — the upgraded manifest declared a different
  `id` than the lockfile entry (anti-impersonation)
- `force_push_detected` — local HEAD is not an ancestor of the remote
  ref's new HEAD (history was rewritten)

### Permissions (#142 layers 1-3)

`packages/core/src/plugins/permissions.ts` — Zod enum locked to the
current runtime/data capability surface:

```ts
PermissionSchema = z.enum([
  'events.emit',
  'assets.read',
  'assets.write',
  'runtime.read',
  'runtime.agents',
  'runtime.messaging',
  'runtime.channels',
  'runtime.cron',
  'runtime.skills',
  'runtime.models',
  'runtime.images',
  'search.read',
  'search.write',
  'storage.read',
  'storage.write',
  'tasks.read',
  'tasks.write',
])
```

`PERMISSION_DESCRIPTIONS` provides human-readable strings for the
consent prompt UX. Adding a new permission = one enum entry + one
description entry, shipped alongside the capability that needs it.
`PermissionDenied` is the named runtime error used when enforcement is
enabled and a plugin calls an undeclared capability.

**Layer 1 — audit on activate**: every plugin activation appends to
`audit.jsonl` and `server.log`:

```
{ event: 'plugin.activate', pluginId, version, permissions, source }
```

Source resolves to `'core' | 'github' | 'local'` (latter two via the
lockfile entry). User-grep target:

```bash
cat ~/.bakin/audit.jsonl | jq 'select(.event == "plugin.activate")'
```

**Layer 2 — install/upgrade consent prompt**: see install + upgrade
flows above. Prompt module: `src/core/cli/consent-prompt.ts` with
injected stdio for testability. Permissions removed at upgrade time
do NOT trigger a prompt (no security concern); permissions added
trigger the diff prompt.

**Layer 3 — runtime capability gating**: `src/lib/plugin-permissions.ts`
wraps the live `PluginContext` at the registry boundary. The wrapper is
centralized: plugin APIs do not scatter permission checks internally.
Gated surfaces include `ctx.storage`, `ctx.events.emit`,
`ctx.activity`, `ctx.tasks`, `ctx.assets`, `ctx.search`, and runtime
adapter domains (`ctx.runtime.agents`, `.channels`, `.cron`, `.skills`,
`.models`, `.messaging`, plus `.memory/.sessions/.config` under
`runtime.read`). Registration APIs and `ctx.hooks.*` are intentionally
not gated in this layer.

Runtime mode lives in core settings:

```json
{ "plugins": { "runtimeCapabilityMode": "warn" } }
```

Allowed values:
- `warn` (default) — allow the call, log once per plugin/method/permission,
  and append `plugin.permission_missing` to audit.
- `enforce` — same reporting, then throw `PermissionDenied`.
- `off` — emergency bypass.

Grant source:
- User-installed plugins are checked against lockfile-accepted
  permissions (`~/.bakin/plugins/lock.json`).
- Built-in/core plugins are checked against their manifest permissions. In
  compiled installs, those manifests are embedded through the static core
  plugin registration table (`src/lib/plugin-static-imports.ts`) instead of
  being re-read from `plugins/*/bakin-plugin.json` source paths that may not
  exist beside the installed binary.
- If a user plugin has no lockfile entry, Bakin falls back to its
  manifest and logs that fallback.

## Core Interfaces

### BakinPlugin (`packages/core/src/plugin-types.ts`)
```typescript
interface BakinPlugin {
  id: string
  name: string
  version: string
  activate(ctx: PluginContext): void | Promise<void>
  onReady?(): void | Promise<void>                      // after ALL plugins activated
  onShutdown?(): void | Promise<void>                   // graceful shutdown (reverse order)
  onUninstall?(ctx: PluginContext): void | Promise<void> // BEFORE Bakin's teardown sweep on `plugins remove`
  onSettingsChange?(settings: Record<string, unknown>): void | Promise<void>
  settingsSchema?: PluginSettingsSchema                  // auto-rendered settings UI
  navItems?: NavItem[]                                   // optional; typically set from client via registerPlugin
  contentFiles?: ContentFile[]
}
```

### PluginContext (`packages/core/src/plugin-types.ts`)
Provided to `activate()`. The plugin's only interface to the system:

| Method | Purpose |
|--------|---------|
| `storage: StorageAdapter` | Read/write markdown files in `~/.bakin/` |
| `events: EventBus` | Pub/sub with pattern matching |
| `pluginId: string` | This plugin's ID |
| `runtime: AgentRuntimeAdapter` | Adapter-backed runtime surface for agents, messaging, channels, cron, workspace files, skills, sessions, memory, models, image generation, and execution status. Plugins never import runtime provider packages directly. |
| `tasks: BakinTaskStore` | Bakin-owned task metadata store under `~/.bakin/tasks/`. Runtime execution ids are delivery refs only. `create`/`update` carry `tags` (update replaces, `[]` clears) — a models `tagOverrides` entry routes the task's dispatch (D30); every column change fires `tasks.statusChanged` exactly once from the store write (D21). |
| `registerNav(items)` | Add sidebar navigation items (server-side) |
| `registerRoute(route)` | Add HTTP API route at `/api/plugins/{id}/{path}` |
| `registerSlot(reg)` | Register React component for a named UI slot (server-side) |
| `registerExecTool(tool)` | Register MCP execution tool (agent-callable) |
| `registerSkill(skill)` | Register AI skill definition (S-A, in-memory) |
| `registerWorkflow(def, opts?)` | Register a plugin-shipped workflow definition. Plugin definitions must be portable; use symbolic agents such as `$assigned` rather than local runtime ids. User definitions in `~/.bakin/workflows/definitions/` always win on collision; cross-plugin id collisions are logged but do not throw out of `activate()`. Same-plugin re-registration is idempotent. |
| `registerNodeType(def)` | Register a custom xyflow node kind for the workflow canvas (namespaced to `{pluginId}.{kind}`) |
| `registerNotificationChannel(def)` | Register a notification channel (namespaced to `{pluginId}.{id}`) |
| `registerHealthCheck(def)` | Register a canonical diagnostic producer (namespaced to `{pluginId}.{id}`) with description, group, freshness, and structured observations. Runtime validation and per-check isolation live in core. |
| `registerHealthRepairAction(def)` | Register a separately planned/applied repair action owned and namespaced with the plugin. Checks reference its local ID; diagnostics themselves never mutate. Deep ref: `.claude/knowledge/doctor-and-health-checks.md`. |
| `watchFiles(patterns)` | Request file watcher notifications |
| `getSettings<T>()` | Read this plugin's persisted settings from `plugin-settings/{id}.json` |
| `updateSettings(patch)` | Merge partial update into settings, persist, notify `onSettingsChange` |
| `activity.log(agent, message, opts?)` | SSE activity feed broadcast |
| `activity.audit(event, agent, data?)` | Structured audit trail (`appendAudit` + SSE) |
| `hooks.register(name, handler)` | Register a hook handler (returns unsubscribe fn) |
| `hooks.has(name)` | Check if any handlers registered for a hook |
| `hooks.invoke<R>(name, data)` | Invoke a hook and get its result (RPC-style) |
| `search.registerContentType(def)` | Register a searchable content type. Non-filesystem-backed path — plugin owns its own sync. |
| `search.registerFileBackedContentType(def)` | File-backed variant: auto-wires watcher sync/unlink hooks (writes journal through the durable outbox; no boot-time scans). |
| `search.index(key, doc)` | Upsert a document through the active search adapter (fire-and-forget safe) |
| `search.remove(key)` | Remove a document from the index |
| `search.transform(key, ops)` | Atomic metadata update without re-embedding |
| `search.query(params)` | Search this plugin's content type |
| `conversations.createTurnService(config)` | The shared turn engine (#703); the service's `appendExternal(ctx, key, rows, notice?)` writes rows outside a turn (idle → now + `events.appended`; in flight → queued, flushed before the next admission). Deep ref: `.claude/knowledge/conversation-kit.md`. |
| `approvals.registerGate(gateKind, { ownerState, onResolve })` / `request({ approvalId, gateKind, entityId, taskId, title, summary, options? })` / `cancel` / `get` / `listPending({ entityId?, gateKind? })` / `refusal(message, status)` | The plugin's own sign-off gates on the ONE approval primitive (`plugin-gate` owner, spec D26). Ids must start with `<pluginId>:`; a plugin only ever sees its own records; gates are swept with the plugin. Deep ref: `.claude/knowledge/approvals.md`. |

Both `search.registerContentType` and `search.registerFileBackedContentType`
auto-register a `GET /search` route on the plugin's router so callers can
hit `/api/plugins/{id}/search?q=...` without the plugin writing the
handler by hand.

### Plugins and adapters

Plugins see runtime/search/task services only through `PluginContext` and exec
tool context. They must not import `@bakin/adapter-openclaw`,
`@bakin/adapter-antfly`, OpenClaw home/config/client helpers, provider SQLite
files, or `@antfly/sdk`. If a plugin needs a new runtime/search capability, add
it to the adapter contract first; do not pierce the boundary from plugin code.

### PluginSettingsSchema
```typescript
interface SettingsField {
  key: string
  type: 'string' | 'text' | 'number' | 'boolean' | 'select' | 'agent' | 'skill' | 'list'
  label: string
  description?: string
  options?: { value: string; label: string }[]  // select
  itemFields?: SettingsField[]                  // list: per-item shape
  default?: unknown
}

interface PluginSettingsSchema {
  fields: SettingsField[]
}
```

Most core plugins define `settingsSchema` (explore ships none — no tunables yet). The settings page at
`/settings` fetches schemas from `GET /api/plugin-settings/schemas` and
renders them via `PluginSettingsRenderer`. Values persist at
`~/.bakin/plugin-settings/{pluginId}.json` via
`GET/PUT /api/plugin-settings/{pluginId}`.

`GET /api/plugin-settings/schemas` returns each schema tagged with
`source: 'built-in' | 'user'` (built-in iff `isCorePlugin(id)`). The
settings page groups tabs into two sections — Core (System & Alerts
pinned at top, then built-in plugins A-Z) and Extensions (user-installed
plugins A-Z, hidden when empty) — using the pure `groupAndSortSchemas`
helper exported from `packages/host/src/routes/settings.tsx`. List-field
rows in `PluginSettingsRenderer` use a `repeat(auto-fit, minmax(180px,
1fr))` grid so editors with many sub-fields (e.g. messaging's content
types) wrap cleanly on narrow viewports.

`PUT /api/plugin-settings/{pluginId}` also broadcasts an SSE event:
`{ type: 'plugin:settings-changed', pluginId, timestamp }`. Plugin
clients that cache settings-derived labels, filters, or routing data should
listen on the global SSE stream and refetch their own settings when this
event references their plugin id. The server still calls
`pluginRegistry.notifySettingsChange(pluginId, settings)` for plugin-side
`onSettingsChange` handlers.

### PluginManifest (`bakin-plugin.json`)

There are NO entry-point fields: every plugin uses the canonical root layout —
`index.ts` (server entry) and optional `client.tsx` (browser entry) at the
plugin root. The removed `entry` and `tests` fields are tombstoned — the
parser (`packages/core/src/plugins/manifest.ts`) rejects manifests that still
carry them with actionable errors naming the root-layout convention.

```typescript
interface PluginManifest {
  id: string
  name: string
  version: string
  bakin: string                // semver range — enforced at install AND activation
  description: string
  contributes?: PluginContributions  // declared nav/routes/apiRoutes/execTools/slots
                                     // (drives lazy client loading + consent review;
                                     //  regenerate with `bakin plugins sync-manifest`)
  contentFiles?: string[]
  secrets?: Array<{
    name: string                // canonical env var name, e.g. ANTHROPIC_API_KEY
    description: string         // setup note; never include a secret value
    required: boolean           // omitted JSON values default to true when parsed
  }>
  dependencies?: string[]      // other plugin IDs — drives topological sort
  permissions?: Permission[]   // strict Zod enum — see PermissionSchema. Empty/missing → []
  requires?: {                 // binaries Bakin installs into ~/.bakin/bin for this plugin
    bins?: PluginBinRequirement[]  // { name, version, install: { <platform>: { url, sha256, sizeBytes?, archive? } }, verifyArgs? }
  }                            // ONE schema with capability packs: packages/core/src/plugins/bin-requirement.ts
  runtimeCapabilities?: RuntimeCapability[]  // runtime features the plugin needs
  devWatch?: string[]          // file globs that trigger hot reload in dev
  signature?: {
    algorithm: 'ed25519'
    signer: string             // display metadata only
    publicKey: string          // base64 Ed25519 SPKI DER key
    signature: string          // base64 signature over canonical manifest minus this block
  }
}
```

(Shape excerpt. The full shape, including every `contributes` sub-type, lives
in `packages/sdk/src/types/manifest.ts` — treat that file as canonical.)

**Linkable entities.** `contributes.entities[]` declares the kinds of thing a
plugin owns and where each lives (`{ kind, label, icon, href, handoff? }`),
and `contributes.execTools[].reports` lists the kinds a tool may report on
its result. Every link and conversation card is built from these. Hot reload
re-reads and re-validates the manifest, so a changed declaration lands without
a restart. Deep reference: `.claude/knowledge/entity-links.md`. A kind
declared `"handoff": true` may register `ctx.conversations.acceptHandoff` to
receive a chat's history when a chat reply creates one (same reference,
§ Hand-off).

## Runtime Plugin Loader (browser)

`packages/host/src/plugin-host/PluginHost.tsx` wraps the shell tree.
On mount:

```
1. GET /api/plugins/manifest
   → { plugins: [{ id, name, version, clientEntry, contributes }, ...] }
   → clientEntry = "/api/plugins/<id>/assets/client.js"
2. applyManifestMetadata: setManifestNav(id, contributes.nav) per plugin
   (sidebar nav exists before any client loads, survives unregisterPlugin)
   + configureLazyPlugins({ slotOwners, routeOwners }) from
   contributes.slots / contributes.routes.
3. Import ONLY eager plugins — contributes.eager: true, or clients with no
   declarative nav/routes/slots (legacy backward compat).
4. setReady(true) → the shell renders with the full sidebar.
5. Lazy demand: <Slot> calls requestSlotPlugins(name) on render; the
   plugin route catch-all calls requestRoutePlugins(pathname). The host's
   loader (setLazyPluginLoader) imports the owning plugin's client.js;
   its registerPlugin({...}) side effect fills the registry and consumers
   re-render. Load state per plugin: idle → loading → loaded | error
   (error → inline fallback with retry via retryPluginLoad).
6. `assertReactInstance(pluginId, module.React)` — optional runtime
   check that catches plugins that accidentally bundled their own
   React (broken hooks). Plugins aren't required to export React;
   the lack of an export is a non-event.
7. After every client import, checkPluginDrift (drift-check.ts) compares
   runtime registrations against contributes.{nav,routes,slots} and
   console.warns on mismatch.
```

Failures in one plugin are logged and skipped — they never block the
others. Slot entries and lazily-routed pages are wrapped in per-plugin
error boundaries so a crashing component can't take down the shell.

Binary mode is identical at the loader level: the same
`/api/plugins/<id>/assets/client.js` URL, just served from embedded
bytes instead of disk.

## Build Pipeline

### Core plugins — `scripts/build-plugins.ts`

For each core plugin, **browser assets only** (`serverEntry:
false` — core plugin server code is never bundled; `server.ts` reaches
`plugins/<id>/index.ts` through the static import table in
`src/lib/plugin-static-imports.ts`, #421):

```
bun build plugins/<id>/client.tsx    (if it exists)
  --outdir plugins/<id>/dist
  --target browser --format esm
  --entry-naming client.[ext]
  --external react --external react-dom ...
  --external @makinbakin/sdk --external @makinbakin/sdk/ui ...
  --external zod
```

Client entries only externalize react + sdk + zod; everything else (lucide
icons, zustand, shadcn primitives) bundles in so the plugin is
self-contained from the browser's POV. Bun's `--external <pkg>` matches
every sub-path of the package, so a client that imports `zod/v4`,
`react-dom/server` or an SDK path that is not a published entry (directly or
through a dependency) would come out with a bare import the import map
cannot resolve — `assertClientBundleExternalsResolvable` (whiskit
`build.ts`, via `unprovidedHostSubpath` in `externals.ts`) scans the emitted
`client.js`, names every offender and removes the bundle. The externals list is the shared
contract in `src/core/whiskit/externals.ts` (`PLUGIN_CLIENT_EXTERNALS`).

### User plugins — `buildUserPlugin()`

`packages/host/src/plugin-host/user-plugin-builder.ts` runs the same
shape inside the Bakin binary when the user runs `bakin plugins install`:

1. Compare source mtimes to `dist/` mtimes — skip if up-to-date.
2. If `package.json` declares deps beyond `@makinbakin/sdk` / `react` peers,
   run `bun install` in the plugin dir.
3. `Bun.build()` server entry with `packages=external` + externals.
4. `Bun.build()` client entry with browser target + externals.

Portable subprocess wrapping uses Node's `child_process.spawn` (which
Bun implements API-compatibly) so the builder's subprocess behavior
is stable across Bun's evolving surface. The output layout is
identical to core plugins — the runtime loader reads from `dist/`
either way.

### Vendor bundles — `scripts/build-vendors.ts`

Produces the bundles that the browser import map points at:

```
packages/host/public/vendor/
  react.js, react-dom.js
  jsx-runtime.js, jsx-dev-runtime.js, tanstack-router.js
  zod.js                 ← the one zod (#948): `export *` + default of zod 4
  sdk-index.js, sdk-ui.js, sdk-layout.js, sdk-patterns.js,
  sdk-charts.js, sdk-conversation.js, sdk-content.js,
  sdk-navigation.js, sdk-hooks.js,
  sdk-slots.js, sdk-types.js, sdk-utils.js,
  sdk-routing.js, sdk-internal.js
  sdk-shared-<hash>.js   ← code-split chunks shared by the SDK bundles
```

All browser-resolvable SDK entrypoints are built in one `bun build --splitting`
invocation, so code shared between sub-paths exists once in the
`sdk-shared-*` chunks (loaded via relative imports — they need no
import-map entries). Only the chunk names are content-hashed; the entry
filenames are stable (#422, guarded by
`tests/scripts/sdk-vendor-bundles.test.ts`).

The `<script type="importmap">` in `packages/host/public/index.html`
maps `react`, `react-dom`, `@makinbakin/sdk`, `@makinbakin/sdk/ui`, etc. and
`zod` to those files. Changes to either file must happen in lockstep — the
specifier list is duplicated because the map is static HTML and the
build script is the generator. A vendor file the checkout serves from disk
but the tracked embedded manifest does not name is a 404 only inside the
compiled binary — `tests/integration/host/compiled-vendor-assets.test.ts`
compiles the real server and fetches every import-map target out of it.

## @makinbakin/sdk Surface

Plugin authors import from `@makinbakin/sdk/*`. Full sub-path map:

| Path | What it exports |
|------|-----------------|
| `@makinbakin/sdk` | `registerPlugin`, `getAllNavItems`, `NavItem` type |
| `@makinbakin/sdk/ui` | shadcn primitives (Button, Card, Dialog, Input, Select, Table, Tabs, Tooltip, ...) |
| `@makinbakin/sdk/hooks` | React hooks (`useAgent`, `useAgentList`, `useSSE`, `usePluginEvent`, `useJsonFetch`, `useAvailableModels`, `useSearch`, `useQueryState`, `useQueryArrayState`, `useDebug`, `useNotificationChannels`, ...) |
| `@makinbakin/sdk/patterns` | Application patterns (`PageHeader`, `FacetFilter`, `AgentAvatar`, `AgentSelect`, `ConfirmDialog`, `ChannelIcon`, `StatusBadge`, ...) — the former `@makinbakin/sdk/components` barrel is REMOVED (storybook-refit P-final) |
| `@makinbakin/sdk/slots` | `Slot`, `registerSlot`, `__clearSlot` |
| `@makinbakin/sdk/types` | Canonical, self-contained contract types (`PluginContext`, `BakinPlugin`, `Task`, `WorkflowDefinition`, ...), split into primitives/manifest/runtime/services/registration/context behind a barrel. The single source of truth — `packages/core/src/plugin-types.ts` re-exports the identical leaf types from here and keeps its own fuller internal tier (see repo-architecture.md § two-tier type contract). |
| `@makinbakin/sdk/utils` | `cn`, `formatAge`, `formatDateTime`, `formatDuration`, `formatSize`, `isStale` |

### Shared client primitives (WS3/WS3b)

The audit consolidated copy-pasted client patterns into the SDK; reach for these instead of re-rolling:
- `usePluginEvent(event, handler)` — subscribe to a named server SSE event over the single shell connection (never open a raw `EventSource`).
- `useJsonFetch<T>(url, opts?)` → `{ data, loading, error, refresh }` — cancellable JSON GET; pass `url=null` to skip. Replaces the `let cancelled = false` fetch-in-`useEffect` boilerplate.
- `useAvailableModels()` → `AvailableModel[]` — module-cached, read-only model catalog (mirrors `useNotificationChannels`; the models page owns the live refresh flow).
- `ConfirmDialog` — controlled, busy/error-aware confirmation dialog for destructive actions.
- `EmptyState` — `variant='panel'` for the larger-chip full-tab empty surface (default stays compact).
- `formatDateTime(ts)` / `formatDuration(ms)` — calendar-aware absolute time and elapsed-duration formatters next to `formatAge`.

Published to npm as `@makinbakin/sdk`. `scripts/publish-sdk.ts` pushes on the
release workflow. Lint rules block direct imports from `@/components/*`,
`@/lib/*`, `@bakin/ui`, and other plugins — the SDK is the only
surface plugin authors should see (the hooks live in the SDK itself since #809b).

## Client SSE fan-out — `usePluginEvent`

The shell owns exactly ONE browser `EventSource('/api/events')`
(`packages/sdk/src/hooks/use-sse.ts`). Plugins must NOT open their own — a per-plugin
`EventSource` is a second connection with no shared reconnect/backoff and
its own teardown bugs. Instead they subscribe to named server events
through `usePluginEvent`:

```ts
import { usePluginEvent } from '@makinbakin/sdk/hooks'

usePluginEvent('asset.changed', (payload) => { /* refetch, etc. */ })
```

Mechanics (`packages/sdk/src/hooks/use-plugin-event.ts`, exported like `useSSE`):
- A dependency-free `globalThis`-backed `Map<eventName, Set<handler>>`
  (`__bakinPluginEventSubs`) holds subscribers. `emitPluginEvent(payload)`
  dispatches to the set for `payload.event`; a throwing handler is
  isolated (caught) so one bad subscriber can't break the others.
- `usePluginEvent(event, handler)` is stable across `handler` identity
  changes — it stores the latest handler in a ref and only re-subscribes
  when `event` changes, so callers don't need to memoize the handler.
- The shell's single `useSSE.onmessage` is the sole publisher. It maps
  raw server frames to event names and calls `emitPluginEvent`:
  `{type:'plugin-event', event, …}` frames pass through verbatim
  (`asset.changed`, `asset.removed`, `workflow.*`, …); the shell also
  synthesizes `taskboard` (on `{type:'taskboard'}`), `bakin.audit` (every
  audit entry, as `{ entry }` — filter on `entry.event`; the schedule
  calendars use it), `doctor.run` (on a `doctor.run` audit entry),
  `bakin.reconcile` (after a reconnect or a tab wake), `turn-activity`, and
  `search.rebuild.start|progress|complete` (from the per-table rebuild
  frames). There is no other `EventSource` — architecture-test pinned. Adding a new event name = one `emit`
  line here; no host-store change.

This replaced two older patterns: the assets plugin's 3 raw
`EventSource`s and the old content store's hardcoded per-plugin counters
(`taskboardVersion`/`doctorVersion`/`reindexProgress`). Consumers now
hold their own local state and subscribe to the relevant event.

The host store (`useHostStore`, `@makinbakin/sdk/hooks`) holds ONLY host-wide
browser state: `connected`, `debug` (hydrated from `localStorage` at creation),
`fullscreen` (the path of the page holding the host's full screen, written only
by `useFullscreen`; the host hides its chrome while it is set) and the activity
feed. It fetches exactly one thing — `GET /api/activity`,
once per successful SSE connection (first open and every reconnect) — and
merges that snapshot with the live events it already holds (one row per id
from the shared `@bakin/core/events/activity-id` derivation, newest first,
capped at 100; a stale response is discarded). It holds no file contents,
heartbeats or audit backlog: the old content store fetched a whole-home
`/api/state` snapshot (155 MB on a lived-in install) on mount and every
reconnect, and the task board waited on it (Margo perf, 2026-10-26).

## Slot System

Slots are the named extension points plugins render into. The registry
backs them via a globalThis-backed `Map<name, Array<{Component, order}>>`
(survives HMR). Lower `order` wins; default is 100.

```ts
import { registerSlot, Slot } from '@makinbakin/sdk/slots'

// Contribute
registerSlot('asset-preview', MyRenderer, 50)

// Consume
<Slot name="asset-preview" asset={asset} />
```

Core-registered slots:

| Slot | Props | Registered by |
|------|-------|---------------|
| `asset-preview` | `{ asset: AssetMeta }` | assets plugin |
| `asset-detail-modal` | `{ filename?, assetPath?, onClose }` | assets plugin |
| `task-assets` | `{ taskId, readOnly? }` | assets plugin |
| `nav-badge-providers` | none — components render `null` | per-plugin (see Nav badges below) |
| `page:/<route>` | component-defined | per-plugin — mounted at that URL by TanStack Router |

The `page:/<route>` convention binds a slot to a router path. The host
shell's routes (`packages/host/src/routes/*.tsx`) render
`<Slot name="page:/xyz" />` at `/xyz`, and plugins contribute the
component by registering against that slot name.

## Nav badges (runtime)

Plugin nav items can carry runtime indicators — small presence dots —
that update live without re-registering the plugin. The contract is
**identical for core and installed plugins**: the registry is keyed on
`(pluginId, navItemId)` regardless of source.

### SDK API

```ts
import { setNavBadge, getNavBadge, subscribeNavBadges } from '@makinbakin/sdk'

// Count metadata determines presence; the navigation displays only a dot
setNavBadge('messaging', 'messaging-plans', { count: 3, tone: 'attention' })

// Clear it
setNavBadge('messaging', 'messaging-plans', null)
```

The `NavBadge` shape is `{ count?: number; tone?: 'error' | 'attention' | 'info' | 'success' }`.
Rendering rules:
- `count` present and `> 0` → small dot, never a displayed number.
- `count` omitted, object present → small dot (presence-only).
- `count: 0` or passing `null` → cleared.
- `tone` defaults to `'attention'` (amber). Tones by severity:
  `error` (red) > `attention` (amber) > `info` (green updates) > `success` (green unread replies) —
  this `TONE_PRIORITY` ordering decides which wins a collapsed-parent dot
  rollup. The producer picks the single winning tone (one badge, one
  color); see the Tasks plugin for a two-severity example (blocked →
  `error`, review → `attention`).

### Mount point — `nav-badge-providers` slot

Plugins keep badges in sync with their data by contributing a
background component through the well-known `nav-badge-providers` slot.
PluginHost mounts `<Slot name="nav-badge-providers" />` once at root, so
contributed components stay mounted while the plugin is registered:

```tsx
// plugins/messaging/client.tsx
registerPlugin({
  id: 'messaging',
  navItems: [...],
  slots: { 'nav-badge-providers': PlansBadgeProvider },
})

// plugins/messaging/components/plans-badge-provider.tsx
function PlansBadgeProvider() {
  const { summary } = usePlansSummary()      // your own fetch + refresh
  const badge = summary?.needsReview ? { count: summary.needsReview } : null
  useNavBadge('messaging', 'messaging-plans', badge)
  return null
}
```

Use the `useNavBadge(pluginId, navItemId, badge)` hook from
`@makinbakin/sdk/hooks` for the glue (recommended over calling
`setNavBadge` in a raw `useEffect`): it syncs the badge keyed on its
value (`count` + `tone`), so it only writes when the value actually
changes — not on every render. Keep your own summary hook (fetch +
refresh signal) per plugin; the hook is deliberately refresh-agnostic.
`setNavBadge` itself is **idempotent** — a set with an identical value is
a no-op (no snapshot rebuild, no subscriber notification).

The refresh signal is per-plugin — the hook doesn't prescribe one. The
adopters subscribe to named server events via `usePluginEvent` (see
§ Client SSE fan-out below) — no per-plugin `EventSource`, no
host-store counters:
- **tasks** (blocked→`error` / review→`attention`, winning-severity) —
  `usePluginEvent('taskboard', refresh)`, the same signal the Kanban
  board uses.
- **health** (unique unsuppressed action-required incidents) —
  `usePluginEvent('health.report.changed', refresh)`. Every canonical report
  revision emits this event; the badge projects incident identity and
  disposition instead of parsing status messages. Watch and advisory findings never light the nav.

### Sidebar organization

The public `NavItem.section` vocabulary is closed to
`plan-and-automate | create | operations` and is valid only on top-level
items. Omitted sections fall into Mix-ins; plugins cannot create headings or
enter the host-owned primary (Home, Chat, Tasks) or utility (Make Bakin Yours,
Runtime, Settings) regions. `buildSidebarNavModel` owns official rank,
custom sorting (`order` → label → id), Mix-ins fallback, and empty-section
omission. Section declarations live with each plugin—even official external
plugins such as Projects and Messaging—rather than in host assignment maps.

The sidebar has three height-owning regions: fixed primary, scrollable
section middle (`min-height: 0`), and fixed utility. Mobile forces the full
expanded treatment. The 52px rail hides heading text but preserves grouping
with separators. Every group uses one disclosure model: a button and child
region while expanded, and a pointer/keyboard/click Popover flyout while
collapsed. There are no plugin-controlled placement or expansion overrides.

### Sidebar rendering

`AppSidebar` (`packages/host/src/components/layout/app-sidebar.tsx`)
subscribes to badge mutations on a **separate channel**
(`subscribeNavBadges`) from the main registry, so high-frequency badge
ticks don't force the whole nav to re-render. Badges are rendered in all
five paths:

All layouts use the public `StatusMarker` at size `sm`: inline after labels in
expanded/mobile navigation and flyouts, over the icon in the collapsed rail.
Closed groups roll up the highest-severity active reason; there is no count math.
Link accessible names and tooltips describe the state without a number. Green
means new information, yellow review/approval, and red a problem. Healthy/idle
state and agent activity alone do not produce indicators.

Providers subscribe to `bakin.reconcile` for connection/resume recovery in addition
to their domain events. Retain successful snapshots on errors, retry failed reads,
and reject superseded results. `bakin.file.changed` carries file invalidations on
the same shell stream — `{ file, change }` only: watcher SSE frames are
`{ file, event, timestamp }` with NO content (the event bus and sync hooks still
receive content server-side), so a large file change never rides every
browser's stream or the SSE replay buffer. Snapshot recovery never replays historical fanfare.

### Lifecycle

Badges live in the SDK's `ClientRegistry` globalThis singleton, keyed by
pluginId. `unregisterPlugin(id)` is extended to drop the plugin's badges
along with its nav items, slots, and routes — so hot-swap and uninstall
clear stale state automatically. Re-registering a plugin starts with an
empty badge map.

## HookRegistry — Cross-Plugin Server Communication

`packages/core/src/hooks/hook-registry.ts` defines the `HookRegistry` class;
the process singleton + `getHookRegistry()` live in the dependency-free leaf
`packages/core/src/hooks/hook-registry-singleton.ts` (so the exec-tool
registry, the plugin loader, and core modules import it without cycling back
through the loader). Backed by `globalThis.__bakinHookRegistry` so
hot reload + Bun's module re-evaluation don't lose handler references.
Same pattern is used for the plugin registry
(`globalThis.__bakinPluginRegistry`), SSE broadcast
(`globalThis.__bakinBroadcast`), and settings cache
(`globalThis.__bakinSettingsCache`).

### How it works
1. Plugins register hooks in `activate()` via `ctx.hooks.register(name, handler)`.
2. Core modules and other plugins invoke hooks via
   `getHookRegistry().invoke<R>(name, data)`.
3. Hooks are RPC-style: one handler per hook name, returns a result.

### Hook naming convention
`{pluginId}.{operation}` — e.g., `workflows.loadInstance`,
`workflows.getCurrentStep`, `tasks.enrichDetails`.

### Current hook registrations

| Plugin | Hooks | Examples |
|--------|-------|---------|
| tasks | 0 task-metadata hooks | Task metadata is owned by `src/core/task-store.ts` and is not exposed through plugin hooks |
| workflows | 19 | `workflows.loadInstance`, `workflows.createInstance`, `workflows.approveGate`, `workflows.rejectGate`, `workflows.getCurrentStep`, `workflows.completeStep`, `workflows.authorizeToolUse`, `workflows.matchWorkflow`, `workflows.definitions.list`, `workflows.loadDefinition`, `workflows.getActiveAgents`, `workflows.saveInstance`, etc. |
| assets | 8 | `assets.validateSidecar`, `assets.getSidecarPath`, `assets.createStub`, `assets.detectVariant`, `assets.getAssetTypes`, `assets.trash.list`, `assets.restoreAsset`, `assets.emptyTrash` |
| team | 7 | `team.list`, `team.getAgent`, `team.getAgentIds`, `team.resolveProfile`, `team.getTeamMembers`, `team.getAgentTeam`, `team.getOrgStructure` |
| models | 6 | `models.getEffectiveModel`, `models.listAgentModels`, `models.getAvailableModels`, `models.refreshAvailableModels`, `models.resetCatalogCache`, `models.getRoutingConfig` |
| spend | 5 | `spend.getBudgetPolicy`, `spend.updateBudgetPolicy`, `spend.resolveBilling`, `spend.priceTurn`, `spend.priceImage` (absent `spend.getBudgetPolicy` ⇒ the dispatch gate fails closed) |
| tasks extensions | 2 | `tasks.statusChanged`, `tasks.enrichDetails` |

### Invoking hooks from core
```typescript
import { getHookRegistry } from '@bakin/core/hooks/hook-registry-singleton'
const hooks = getHookRegistry()
const instance = await hooks.invoke<WorkflowInstance>('workflows.loadInstance', { taskId })
```

**Critical:** No direct imports between plugins or from core → plugins.
All cross-boundary calls go through hooks or explicit plugin context APIs. Image
generation now lives in the core images plugin and saves through
`ctx.assets.save`; scripts should not bypass plugin boundaries to write asset
sidecars directly.

## Exec Tool Registry

### How it works
1. `src/core/exec-tools/registry.ts` — global `Map<string, ExecToolDefinition>`.
2. Built-in tools self-register at import time (`src/core/exec-tools/tools/*.ts`).
3. Plugin tools register via `ctx.registerExecTool()` →
   `addExecTool()` with `source: 'plugin:{id}'`.
4. `src/core/mcp-server.ts` imports core tool files, then calls
   `getAllExecTools()` to register all tools with the MCP server at
   startup.
5. `src/core/mcp-tool-policy.ts` scopes each agent session. Disallowed tools
   are hidden from `tools/list`; direct `tools/call` attempts are denied and
   audited before the plugin handler can run.
6. A connected app's tools (`src/core/connections/`) are registered the same
   way under `source: 'connection:<name>'` with `requiresVerifiedAgent`, and
   leave with `removeExecToolsBySource()`. They get no plugin context, and
   the per-agent switch decides who sees them, not the package allowlist
   (`deny-all` still wins).

Plugin authors should use stable `bakin_exec_<pluginId>_<action>` names because
agent-package `allowedTools` policies reference exact MCP tool names or
wildcard patterns.

### PluginToolContext
When the MCP server executes a tool handler, it builds a
`PluginToolContext` via `getToolContext(toolName)`:

```typescript
interface PluginToolContext {
  storage: StorageAdapter
  events: EventBus
  pluginId: string
  runtime: PluginRuntimeFacade   // adapter-neutral runtime surface
  tasks: PluginTaskService
  assets: PluginAssetService
  search: SearchAPI
  hooks: HookAPI                 // register/call/callAll/has/invoke
  activity: ActivityAPI          // log (SSE) + audit (audit.jsonl)
  getSettings<T = Record<string, unknown>>(): T
}
```

The context is wrapped by `wrapPluginContextPermissions` before handlers see
it — manifest permissions gate the capability surfaces (the bare `core`
context used by built-in tools gets the full set).

Tool handlers receive it as an optional third argument:
```typescript
handler: (params, agent, ctx?) => Promise<ExecToolResult>
```

### ExecToolDefinition fields

```typescript
interface ExecToolDefinition {
  name: string                    // bakin_exec_{pluginId}_{action}
  description: string             // MCP tool description
  label?: string                  // Human-readable past-tense phrase for activity feed
  activityDuplicate?: boolean     // true = handler already emits a domain audit event
  parameters: ZodRawShape         // strict — every value must be a z.* schema
  handler: (params, agent, ctx?) => Promise<ExecToolResult>
  source?: string                 // 'plugin:{id}' or 'script'
}
```

- `label` — short past-tense phrase displayed as primary text in the
  activity feed. Without it, `humanizeExecName()` derives from the tool
  name. Every exec tool should have an explicit label.
- `activityDuplicate` — set `true` only when the handler (or an effect
  function it calls) already emits a meaningful domain event via
  `ctx.activity.audit()` or `appendAudit()`. The auto-audit event from
  `mcp-server.ts` is tagged `duplicate: true` and hidden by default in
  the activity feed.

### Activity event flow for exec tools

```
Agent calls MCP tool
  → mcp-server.ts runs handler
  → Handler may emit domain audit event (e.g., appendAudit('task.created', ...))
  → mcp-server.ts auto-appends audit: exec.{tool.name}.{ok|fail}
    with { label: tool.label, duplicate: tool.activityDuplicate }
  → SSE broadcasts both events
  → Activity feed shows label as primary text, raw event name as muted mono text
  → Duplicate events hidden by default (Bug icon toggle to show)
```

Handlers should NOT call `ctx.activity.log()` — the auto-audit from
`mcp-server.ts` with the tool's `label` replaces that pattern.

### Naming convention
`bakin_exec_{pluginId}_{action}` — e.g., `bakin_exec_project_list`,
`bakin_exec_schedule_fire`.

### Adding a new core tool
1. Create `src/core/exec-tools/tools/{tool-name}.ts`
2. Call `addExecTool()` at module scope
3. Add import in `src/core/mcp-server.ts`

## Route Handling

### Server-side registration
Plugins register routes in `activate()`. Handlers take a Web `Request`
and return a Web `Response`:

```typescript
ctx.registerRoute({
  path: '/',
  method: 'POST',
  handler: async (req) => {
    const body = await req.json()
    return Response.json({ ok: true })
  },
  description: 'Create a new item',
})

ctx.registerRoute({
  path: '/:taskId',
  method: 'DELETE',
  handler: async (req) => Response.json({ ok: true }),
  description: 'Delete an item by ID',
})
```

### Parameterized routes
Paths can include `:param` segments for RESTful naming. The catch-all
router extracts path params and injects them into the request URL's
`searchParams` so handlers read them the same way as query params.

### Catch-all dispatch
`packages/host/src/api/plugins/[pluginId]/[[...path]].ts` handles every
plugin API request. Server.ts dispatches to it via `dispatchWebHandler`.
The router's `matchRoute()` tries exact match first, then falls back to
segment-by-segment `:param` matching.

Request to `/api/plugins/workflows/definitions/my-workflow` → extracts
`pluginId=workflows`, `path=/definitions/my-workflow` → matches route
`/definitions/:name` → injects `name=my-workflow` into searchParams.

## Socket Routes (plugin WebSockets)

A plugin declares WebSocket routes with `defineSocketRoute({ path, summary, admit?, open })` in `definePlugin({ socketRoutes })`. User plugins also list them in `contributes.socketRoutes`, which the registry enforces at activation and `sync-manifest` regenerates.

Server side:
- `server.ts` wires `server.on('upgrade', createUpgradeHandler(pluginRegistry))`. The handler lives in `src/core/server/upgrade-handler.ts`.
- **Admission order:** path → live route (404), then Origin host must equal the Host header (403), then the route's `admit(request)` (any `Response` refuses). No custom headers reach browsers' WebSockets, so plugins bind identity in the first message or the query.
- Connections run over the ONE `createPluginSocket` (`packages/core/src/routing/socket.ts`).
- Registry (`findSocketRoute` → `{ route, generation }`, `isCurrent`, `trackSocket(id, generation, socket)`):
  - `clearStateArrays` (reload/suspend/deactivate) bumps `socketGeneration` and closes sockets with 1012.
  - An admission whose `admit` finished after a sweep is refused with 503 before the handshake.
  - `shutdownAll` sets `socketsShutDown` (nothing admits or tracks after it) and closes sockets with 1001.
  - Duplicate code paths fail activation.
- Close codes: `open` throws → 1011; a message listener throws → 1011; a close listener throws → logged, the other listeners still run.
- Frames: an incoming frame over 1 MiB → 1009, enforced by the handler because Bun's built-in ignores `maxPayload`. A malformed target → 400, never a throw.
- The SDK harness returns the client before `open` settles; `client.opened` reports the result.

`ws` resolves to **Bun's built-in implementation**, in source and in the compiled binary. Bun refuses every npm `ws` subpath, so the host declares only `@types/ws`.

**No host send bound or drain.** Measured on Bun 1.4.3 against a client that stops reading:
- `bufferedAmount` reads 0 for ~18 MiB, then grows;
- it stays stale after the client has read everything;
- send callbacks run immediately.

So the host promises nothing about backlog. Protocols that stream acknowledge at the application level (Terminal's output windows).

Tests:
- `tests/core/routing/plugin-socket.test.ts`
- `tests/core/server/upgrade-handler.test.ts` (real node:http + ws, origin teeth)
- `tests/integration/sockets/plugin-sockets.test.ts` (booted server: frames, refusals, disable → 1012, shutdown → 1001)
- `tests/sdk-testing/socket-routes.test.ts` (the published harness `connectTestSocket`)

## CLI Commands (manifest `cliCommands`)

A dispatched command (`dispatch: execTool | apiRoute`) must declare `args`. That array is its complete argument surface.
- `packages/core/src/plugins/manifest.ts` `parseCliArgs` validates it:
  - positionals must equal the `usage` `<placeholders>`, in order;
  - names are unique;
  - `--json` and `--as` are reserved;
  - `string[]` is flag-only;
  - `values` applies to strings only.
- `src/cli/plugin-args.ts` `matchCliCommand` is the ONE parser:
  - it matches the literal usage words, binds positionals and declared flags, and parses values by type;
  - it never coerces a string: no comma-splitting, no JSON, no `"true"` → boolean;
  - it rejects unknown flags, surplus positionals, repeated scalars and missing required args, all before any request.
- `src/cli/commands/plugin-dispatch.ts`:
  - strips the global flags (`stripActorFlag` plus `--json`) first;
  - resolves `apiRoute` paths under the **contributing plugin's id** (never the typed command word);
  - sends GET args as query parameters.
- Help renders the declared flags (`usageWithFlags` in `src/cli/help.ts`).
- Older cores drop the unknown `args` key, so declaring args is additive for Bits manifests.

**Interactive launch** (`dispatch.launch: { bin, refuseEnv? }`) is for POST `apiRoute` commands that hand the operator's terminal to a managed binary (Terminal's `bakin terminal attach`).
- The manifest parser requires `bin` to be in the plugin's `requires.bins`.
- `src/cli/launch.ts` `runLaunch` refuses before the preparation POST when:
  - stdin/stdout is not a TTY;
  - the target is not this home's server (`CLI_TARGET.source !== 'lock'`);
  - the CLI runs in an agent context;
  - `--as human` is absent;
  - a `refuseEnv` variable is set (tmux's `TMUX`: the caller is already inside the binary).
- It then POSTs `{ params, caller: { cwd, cols, rows } }` and zod-validates `{ args, confirm?, recovery? }`.
- It spawns `<binDir>/<bin> ...args` with inherited stdio/env and no shell (`spawnInherited`).
- It reports `{ token, pid }` to `confirm.path` (failure kills the child) and propagates the exit code.
- `recovery` (the work the route already did and how to pick it up) is added to a spawn or confirm failure and printed on a non-zero exit.
- Routes check provenance with `approvalProvenanceFromRequest`.
- The PTY test in `tests/cli/launch.test.ts` proves TTY inheritance and has teeth.

## Plugin `defaults/` Conventions

A plugin may ship three sibling directories under `defaults/`. The
plugin loader handles each one automatically — plugin code only needs
to drop files in place.

| Directory | Loader | Behavior |
|-----------|--------|----------|
| `defaults/workflows/*.yaml` | The owning plugin's `activate()` (workflows plugin uses `lib/load-defaults.ts`) | YAML files are parsed in two passes, validated against the runtime-supported workflow contract, then registered via `ctx.registerWorkflow(def, { readOnly: true })`. User copies under `~/.bakin/workflows/definitions/` always shadow these. |
| `defaults/workflow-skills/*.md` | `src/lib/plugin-skill-loader.ts`, invoked by the plugin loader after every `activate()` | Each `.md` is parsed (YAML frontmatter for `name` + `output_schema`; body is the instruction) and registered via `ctx.registerSkill()`. In-memory only — no filesystem install. |
| `defaults/runtime-skills/{name}/SKILL.md` (+ `scripts/`) | `src/core/onboarding/plugin-assets.ts` (`bakin install plugin-assets`) | Each skill dir is copied to `runtime skill store/` with a `.installedBy` ownership marker (uninstall checks it against the lockfile). Drift is a CONTENT comparison — the installed files, as `runtime.skills.get` returns them, must equal the plugin's files exactly (`skillVerdict`, one predicate for scan and install; #898) — the marker's sha is never evidence. The installer writes over a drifted copy first (never deleting a usable skill before its replacement is down), verifies, and only when leftovers keep it drifted removes and rewrites it; a skill that still differs is a failed install (an upgrade rolls back). Matching content with a marker that no longer names the plugin gets the marker rewritten (uninstall needs it). Skill files must be strict UTF-8 text without U+FFFD (runtimes read installed files lossily, so a replacement character in the source could match a changed byte) — a plugin skill that is not is reported (`invalidSource`) and never installed, and an upgrade refuses it before writing ANY skill (`assertPluginSkillsAreText`: the replace transaction restores the plugin directory, not runtime skills). Known window: when leftovers force remove + rewrite, a crash between the two leaves the skill missing — Health reports it and the one-click repair restores it from the plugin. `.userEdited` locks a dir from overwrite but is still compared: locked-and-drifted is a Health watch incident, never ok. |

**Compiled binaries:** none of these loaders may locate `defaults/` via `import.meta.url` or
`process.cwd()` — inside a `bun build --compile` binary the module directory is `/$bunfs/root`
and does not exist, which silently emptied every shipped default on binary installs for months
(2026-09-24). All three go through `src/core/plugin-resources.ts`: disk when the plugin root
exists, otherwise the build-time copies embedded under `plugin-defaults:<id>/...` keys by
`scripts/generate-embedded-assets.ts`. Details: `workflows-plugin.md` § "Where the files come
from". Adding a shipped default means regenerating the tracked embedded-assets manifest.

The first two are S-A (workflow-step skills, in-memory). The third is
S-B (runtime skills, on disk). See
`.claude/knowledge/workflows-plugin.md` for the full breakdown.

## Storage Adapter

`packages/core/src/storage/markdown-adapter.ts` — `MarkdownStorageAdapter`:

| Method | Behavior |
|--------|----------|
| `read(path)` | Read file relative to content dir, returns null if missing |
| `write(path, content)` | Write file, creates directories as needed |
| `append(path, content)` | Append to file |
| `exists(path)` | Check file existence |

All paths relative to `~/.bakin/` (resolved via `getContentDir()`).

## Event Bus

`packages/core/src/events/event-bus.ts` — `BakinEventBus`:

- `emit(event, data)` — broadcast to all matching subscribers
- `on(pattern, handler)` — subscribe with exact match or prefix glob
  (`task.*` matches `task.created`)
- `once(pattern, handler)` — one-time subscription

Used by the workflows plugin for notifications. Most cross-plugin
communication goes through the HookRegistry instead.

## User Plugin Override

`~/.bakin/plugins/` is scanned after built-in plugins. If a user plugin
has the same id as a built-in, it replaces it. This lets users fork
and customize any core plugin without modifying the repo.

## Hot Reload (Phase 2)

`bakin plugins install --dev <localPath>` registers a developer-owned
source tree as a symlinked plugin. `bakin plugins link <localPath>`
still exists as the lower-level command, but `install --dev` is the
preferred authoring path. With `bakin dev` running (`BAKIN_DEV=1` and
`BAKIN_DEV_HOTRELOAD=1`), saves in the linked source tree trigger an
in-process build + module swap — no manual reinstall and no restart for
ordinary server/client edits.

Linked plugins are loaded from `~/.bakin/plugins/<id>`, which is a symlink
to the source checkout. Startup discovery follows symlinked directories, so
`bakin stop && bakin start` still loads a dev-installed plugin. Normal
`bakin start` activates it but does not watch source edits; run
`bakin dev` for rebuild/hot-swap behavior.

Collision rules:

- `install --dev` only accepts local paths.
- If the plugin id is already installed as a copied plugin, fail unless
  `--force` is passed.
- If the plugin id is already linked/dev-installed, fail even with
  `--force`; unlink it first.

Link (and `install --dev`, which delegates to it) is an operation
(`PLUGIN_LINK_PLAN`, owns `install-state`, point of no return at `link`);
unlink is a bounded synchronous writer — `holdNow`, answering 409
`install_busy` instead of waiting while another install runs.

### Architecture

```
File save in linked plugin
    ↓
chokidar watcher (per-plugin)
    ↓ debounce 80ms
Hot-reload coordinator
  - Per-plugin pipeline mutex
  - Inflight + pending: 3 saves while in-flight = 1 follow-up cycle
    ↓
buildUserPlugin(pluginDir) → dist/index.js + dist/client.js
    ↓ (success)             ↓ (fail)
                              broadcastPluginError → SSE → dev overlay
runReloadPipeline:
  1. import(`${dir}/dist/index.js?v=${attempt}`)  (cache-bust; old plugin stays active on import failure)
  2. plugin.onShutdown?.()                       (errors logged, never rethrow)
  3. Sweep: removeExecToolsByPlugin,
            HookRegistry.unregisterByPlugin,
            unregisterPluginNodeTypes,
            unregisterPluginNotificationChannels,
            unregisterPluginHealthChecks (checks + repair actions + snapshots),
            unregisterPluginGates (ctx.approvals gates; records stay),
            unregisterContentTypesByPlugin (preserve search tables),
            removePluginSkillsByPlugin
  4. Clear state arrays (routes/slots/navItems/etc.)
  5. await newPlugin.activate(ctx)               (same ctx as before;
                                                  closures repopulate state)
  6. state.plugin = newPlugin
  7. bumpVersion(pluginId)
  8. broadcastPluginReload (+ broadcastPluginRecover if recovering
     from a prior error)
    ↓
SSE event: { type: 'dev:plugin:reload', pluginId, version }
    ↓
Browser dev client (packages/host/src/dev-client/client.ts)
    ↓
PluginHost.hotSwapPlugin:
  - unregisterPlugin(id)        (drops nav/slot contributions)
  - swapPluginCss               (cache-busted href)
  - import(`${clientEntry}?v=${version}`)  (re-runs registerPlugin
                                            as a side effect)
    ↓
React tree re-renders with the new contributions.
```

### Version stamping (the safety net)

Every response from `/api/plugins/<id>/*` carries an
`X-Bakin-Plugin-Version: <id>:<n>` header (set by
`stampPluginResponse` in `src/core/plugin-host/version-stamp.ts`).
The client wraps `fetch` (`packages/host/src/plugin-host/
version-mismatch-detector.ts`); on every plugin response it compares
the header to the last known version. Drift dispatches the same
hot-swap path as an SSE event would have.

This belt + suspenders coverage protects against missed SSE events
(browser tab in background, network blip): the next plugin-bound
fetch surfaces the drift and triggers reload.

The version is monotonic per plugin within a single server process.
A server restart resets to 0 — that's intentional. The first response
after restart either matches (0 = client default) or detects a
"version went down" regression, both of which trigger the same reload.

### Critical invariants

- **Cache-bust uses an always-incrementing `importAttemptCounter`**,
  separate from the success-only version registry. Without that, a
  failed reload would leave the version unchanged and the next retry
  would import the same `?v=N` URL Bun already cached as failing —
  the user couldn't recover even after fixing the code.
- **The same `ctx` is reused** across reloads. State arrays are
  cleared before re-activate so the new plugin's registrations land
  cleanly without piling on top of the swept ones.
- **`onShutdown` errors NEVER propagate.** A buggy onShutdown can't
  be allowed to brick the dev loop. Logged + ignored.
- **Build failures keep the watcher live.** No manual recovery —
  next save kicks off a fresh attempt.
- **Import failures keep the old plugin active.** The pipeline imports
  the new server module before calling `onShutdown` or sweeping old
  registrations. Syntax/top-level import mistakes therefore show a dev
  overlay without disabling the previous working plugin.
- **Plugin module import must stay free of lifetime side effects.**
  Timers, process listeners, file watchers, sockets, and event listeners
  must be created inside `activate(ctx)` or narrower handlers and cleaned
  in `onShutdown()`. `bakin/no-plugin-top-level-side-effects` enforces the
  direct import-time cases because old module instances stay alive after a
  cache-busted hot reload.
- **Search tables survive hot reload.** The reload path unregisters
  plugin-owned search wiring and pending reconciles, then recreates them
  on activate. Only remove/uninstall purges backing tables.
- **Chokidar v5 watches roots, not globs.** Linked plugins are watched at
  the source root and filtered against `devWatch` patterns in Bakin.
  Passing `components/**/*.tsx` directly to `chokidar.watch()` silently
  misses files.
- **Same-version client swaps are deduped.** Exact duplicate
  `clientEntry?v=version` swaps must no-op after the first success;
  otherwise a cached dynamic import can fail to re-run `registerPlugin()`
  after the old nav/slots were unregistered.

### Failure-recovery symmetry

Two distinct error sources, each with its own tracker:

- **Build errors** → coordinator broadcasts `dev:plugin:error`,
  records in `state.buildErrored`. Next successful build emits
  `dev:plugin:recover` BEFORE running the pipeline (so the client
  clears its overlay before the bundle swap lands).
- **Import / activate errors** → pipeline broadcasts
  `dev:plugin:error`, records in its own `erroredPlugins`. Next
  successful pipeline run emits `dev:plugin:recover` before
  `dev:plugin:reload`.

### Key files

| File | Purpose |
|---|---|
| `src/core/plugin-host/version-stamp.ts` | Per-plugin version registry + response stamping |
| `src/core/plugin-host/reload-pipeline.ts` | Server-side teardown + cache-bust import + activate |
| `src/core/plugin-host/hot-reload-coordinator.ts` | Watcher + per-plugin pipeline mutex |
| `packages/host/src/plugin-host/version-mismatch-detector.ts` | Client-side fetch wrapping + drift detection |
| `packages/host/src/dev-client/client.ts` | SSE event handlers (`dev:plugin:reload` etc.) |
| `packages/host/src/plugin-host/PluginHost.tsx` | `hotSwapPlugin` — re-fetch + re-mount mechanics |

## Key Files

| File | Purpose |
|------|---------|
| `packages/core/src/plugin-types.ts` | All interfaces (BakinPlugin, PluginContext, HookAPI, SettingsSchema, ...) |
| `packages/core/src/hooks/hook-registry.ts` | HookRegistry class (register, invoke, has) |
| `packages/sdk/src/register.ts` | `registerPlugin`, `getAllNavItems` (browser-global registry) |
| `packages/sdk/src/slots/index.tsx` | Slot + registerSlot primitive |
| `packages/host/src/plugin-host/PluginHost.tsx` | Runtime plugin loader |
| `packages/host/src/plugin-host/user-plugin-builder.ts` | In-binary `bun install` + `Bun.build()` for user plugins |
| `packages/host/src/api/plugins/manifest.ts` | `GET /api/plugins/manifest` for the loader |
| `packages/host/src/api/plugins/assets.ts` | Serves the plugin `client.js` bundle |
| `packages/host/src/api/plugins/[pluginId]/[[...path]].ts` | Catch-all plugin API router |
| `src/core/plugin-registry.ts` | Plugin loading singleton, topo sort, route/nav/slot lookups |
| `src/lib/plugin-static-imports.ts` | Core plugin import table consumed by server.ts |
| `bakin.config.ts` | Core plugin enable list |
| `scripts/build-plugins.ts` | Core plugin build pipeline |
| `scripts/build-vendors.ts` | Import-map vendor bundles |
| `src/core/exec-tools/registry.ts` | Exec tool registry |
| `src/core/mcp-server.ts` | MCP server, tool registration |
