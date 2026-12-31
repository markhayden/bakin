# Dependency sweeps

How Bakin moves its dependencies, and the couplings that make a "routine bump"
non-routine. First executed as issue #760 (spec
`.claude/specs/dependency-sweep-760/`). Read this before touching
`package.json`, `docs/package.json`, or `packages/adapter-pi/package.json`.

## 1. Order and gate

One PR per package group, **sequential**, each cut from merged `main`, in a
dedicated worktree so the live 3737 server keeps serving `main`. One commit per
package inside a PR; the squash merge is the rollback unit on `main`.

Order that worked (#760): housekeeping + minor batch → zod → TypeScript → ESLint
→ react + ink → base-ui → lucide → small isolated majors → sharp → vite/vitest/
storybook → playwright → docs site → Pi SDK → Bits companion. Toolchain first so
later PRs are gated by the final toolchain; the live-runtime SDK last.

Gate per PR (run in this order, one suite at a time — never two full suites
concurrently):

```bash
bun install && bun run typecheck && bun run lint && bun run check:cycles && bun run lint:home-bypasses
bun run test                       # full suite: zero act warnings, completeness
bun run build:host && bun run ui:conformance --quick   # --full for browser-dep PRs
bun run build                      # PRs touching compile externals (sharp, pi, react/ink)
bun run docs:check                 # docs-site PRs
```

Then CI green → squash merge → fast-forward the live checkout, **`rm -rf node_modules && bun install`**
(bun's isolated store keeps stale nested links across lockfile changes — a plain
`bun install` left the MCP SDK on the old zod after PR 2), **wait until the old
server has actually exited** (poll `lsof -t -i :3737` + `pgrep -f scripts/dev.ts` for up
to 15 s; `kill -9` if it lingers) — a relaunch that races the old process refuses to
start against the live `server.lock` and leaves 3737 DOWN (happened after PR 7) — then
restart `bakin dev` on 3737 and verify `GET /api/plugins/manifest` is 200.

Targets are **latest on the day the PR is cut**. Nothing is forced past a
declared peer range (`overrides` is banned for this purpose); a package that
cannot move cleanly is deferred with an issue (§3).

## 2. Coupling ledger

| Coupling | Rule |
|---|---|
| `ink` ↔ `react` | ink 8 needs react ≥19.3 — bump react first, same PR |
| `react-dom`/`@types/react*` ↔ `react` | move the four together |
| `zod` minor ↔ Bits plugins ↔ published SDK | zod 4 brands schema types with the literal minor; the SDK's public types expose zod → ONE minor everywhere, **tilde pin**, Bits companion PR in lockstep |
| `@earendil-works/pi-ai` ↔ `pi-coding-agent` ↔ `undici` (adapter-pi) | lockstep; two pi-ai copies break the compiled-binary OAuth module registration (`bun-static-modules.ts`, #886). Same version is NOT enough under bun's isolated linker — a package forks per peer context, and openai's optional `undici` peer split pi-ai 1.0.2 in two (root 6.x via @discordjs/rest vs pi-coding-agent's 8.x) → `packages/adapter-pi` declares pi-coding-agent's exact undici; `compiled-oauth-static` pins one store entry + the lockstep. Never a root `overrides` (it would move the Discord bridge) |
| `sharp` devDep ↔ `packages/core/src/media/pin-data.ts` | regenerate the pin (`scripts/generate-media-pin.ts`) whenever the devDep moves; runbook in `media-pipeline.md` |
| `playwright` ↔ canonical image | `scripts/ui/canonical-playwright.mjs`, `.github/workflows/ui-visual.yml` (×5), `tests/ui/architecture/visual-harness.test.ts`; every snapshot re-renders in the new image → own PR |
| `@vitest/browser-playwright` ↔ `vitest` | exact version lock |
| `@storybook/addon-vitest` ≥10.6.1 ↔ `vitest` 5 | 10.6.0 does not admit vitest 5 |
| `@astrojs/starlight` ↔ `astro` ↔ `@astrojs/react` ↔ vite | 0.42 needs astro ≥7.2.10 needs vite 8; `@astrojs/react` 7 needs astro 7 |
| docs `js-yaml ^4` ↔ root `js-yaml ^5` | two majors on purpose: Starlight default-imports js-yaml and Astro 7's prerender resolves that external from `docs/dist`, i.e. from the docs workspace — keep a 4.x copy declared in `docs/package.json` until Starlight moves to named imports; the app itself is on 5 (named imports only) |
| `@types/bun` ↔ `.bun-version` ↔ `MANAGED_BUN_VERSION` | same minor line as the pinned runtime (1.4.3 today); `tests/architecture/bun-pin.test.ts` checks the LOCK's resolved `@types/bun`/`bun-types` and the managed-bun pin against `.bun-version`; Bits pins the same file — companion PR with its lock regenerated |
| `typescript` <6.1 ↔ `typescript-eslint` 8.x | TS 7 blocked (see §3) |
| `@happy-dom/global-registrator` ↔ `happy-dom` core ↔ Base UI | registrator pulls core by caret; core ≥20.12 ships `getAnimations`, which flips Base UI closes to async — the suite runs with `globalThis.BASE_UI_ANIMATIONS_DISABLED = true` (`tests/setup.ts`) and a teeth test pins it; bisect the core with `overrides` + `rm -rf node_modules` per probe (`test-suite-health.md § Toolchain`) |
| `@types/ws` ↔ Bun's built-in `ws` | the host imports `ws` but Bun always resolves it to its own implementation (npm subpaths are refused), so there is NO `ws` runtime dependency to bump — only the types. Never add the npm package back expecting it to load; `bufferedAmount`/send callbacks follow Bun's shim (see `plugin-system.md` § Socket Routes) |
| browser deps ↔ `packages/host/src/api/_embedded-assets-static.ts` | vendor chunk hashes change → regenerate (`build:host` + `build:assets-manifest`) and commit in the same PR |

## 2a. pi upgrade checklist

1. **Read pi's changelog** from the pinned version up, every "Breaking Changes" entry first. Look for provider ids (`openai-codex`, Azure),
   dropped models, extension loading (`noExtensions`, `additionalExtensionPaths`), tool validation, session format, and MCP.
2. **Move three versions together** in `packages/adapter-pi/package.json`: `pi-coding-agent` (exact), `pi-ai`, and the exact `undici` in
   pi-coding-agent's own `package.json`. Then `rm -rf node_modules && bun install`; bumping in place leaves a second pi-ai and fails the
   one-copy test.
3. **Run the narrow checks:**
   ```bash
   bun run typecheck
   bun test --parallel=4 --isolate --timeout 15000 tests/adapter-pi tests/integration/pi tests/architecture
   ```
   Known traps:
   - A fixture naming a model the new catalog dropped (`tests/adapter-pi/context-stats.test.ts`). Use a listed one.
   - The unregistered-OAuth teeth in `compiled-oauth-static.test.ts` match pi's error text. If the wording moved, update it; if that case
     *succeeds*, the `bun-static-modules.ts` workaround may be obsolete.
   - `packages/adapter-pi/src/errors.ts` classifies some failures by provider text. If pi reworded one, `errors-*.test.ts` or a pi integration test fails.
   - A test turn on an unlisted model runs on another model. List it in the test's `models.json`.
   - `upgrade-guards.test.ts` holds a chat saved by pi 1.0.2. Keep it, and add one from the version being left if the session format moved.
4. **Build:** `bun run build`, then `git checkout packages/core/src/generated-version.ts`.
5. **Check it live**, in a worktree, with a throwaway home and your own sign-in:
   ```bash
   bun run instance up --mode isolated --runtime pi    # in the pi screen: /login openai-codex, then Ctrl+C
   PORT=4747 PI_CODING_AGENT_DIR=$PWD/dev/pi-home/agent bun run instance dev --mode isolated --runtime pi
   ```
   - Sign in to `openai-codex`, not `openai`: images need it.
   - Always set `PORT` and use the instance's own address. `instance run`, `shell`, and `status` always talk to 3737, the everyday Bakin.
     `--mode native` uses the real `~/.bakin`.
   - Without the dev launcher, run the server directly, with the rig's search engine on 3838 (argv: `scripts/instance/antfly-child.ts`):
     ```bash
     PORT=4747 PI_HOME=$PWD/dev/pi-home PI_CODING_AGENT_DIR=$PWD/dev/pi-home/agent \
       BAKIN_HOME=$PWD/dev/bakin-instances/isolated/home BAKIN_RUNTIME_ADAPTER=pi BAKIN_SEARCH_SERVICE_MODE=child \
       bun run server.ts serve
     ```
   - Try: a two-turn chat; a Bakin tool call; an approved extension's tool; one image; and an agent whose model isn't in the catalog
     (answered by the default, flagged in Health).
   - Stop that server, then repeat a chat and a tool call with the compiled app: same variables, `dist/bakin-darwin-arm64 start --foreground`. Both lock
     the same home, so never run them together.
6. **Write down what changed** in `pi-adapter.md`, then run the whole gate in §1.

## 3. Peer-blocked / deferred ledger

| Package | Blocked by | Re-check when |
|---|---|---|
| typescript 7.x | no compiler API until 7.1 (nine `scripts/ui/*` + `scripts/docs/lib/sdk-reference.ts` use it); typescript-eslint peer `<6.1.0`. Re-checked 2026-10-19 (#964): 7.1 exists only as nightlies, typescript-eslint 8.71 still pins `<6.1.0` — still blocked, ledger-only | TS 7.1 ships; typescript-eslint widens its peer |
| ~~bun 1.4.x~~ | RESOLVED 2026-10-21 (#965): 1.4.3 clears the `--parallel` runner crash (shard 2 ×4 macOS + Linux amd64 clean); repinned with six 1.4 deltas absorbed (three test assumptions — two lazy-import macrotask races and an unstubbed fetch landing after the test on linux/amd64 — the fake-timer drain, the download sink race, and the completeness checker's header regex for bun 1.4's `::group::` headers under GITHUB_ACTIONS) — `test-suite-health.md § 5`, `tasks/evidence-bun-1.4.3.md` | — |
| ~~eslint-plugin-react~~ | RESOLVED 2026-10-20 (#966): React lint coverage is `@eslint-react/eslint-plugin` (`recommended-typescript` on every `.tsx`, zero-warning gate; eslint-plugin-react-hooks stays the one hooks authority). eslint-plugin-react itself stays removed | — |

## 4. Unused-dependency audit

```bash
bun scripts/audit-unused-deps.ts            # table + deletion candidates
bun scripts/audit-unused-deps.ts --check    # exit 1 if any candidate
```

Counts quoted references in code/config files, bins invoked from `package.json`
scripts, and markdown mentions (reported, never counted). `@types/x` follows
`x`; `@types/bun` is a runtime global. Run it at the start of every sweep;
delete first, then bump — nobody should spend a regression pass on dead weight.
`#760` found `nodemailer`, `@types/nodemailer`, `@tanstack/router-devtools`.

## 5. Per-PR log (#760)

| PR | What moved | Surprises |
|---|---|---|
| 1 | removals; happy-dom 20.14.5; minor/patch batch | happy-dom 20.12.0 added the Web Animations API → Base UI closes went async → 2 deterministic failures + a wedged worker on the first full run. Fixed in the harness with Base UI's `BASE_UI_ANIMATIONS_DISABLED` switch + teeth test. Bisect lesson: wipe node_modules between `overrides` probes. cron-parser <5.6 silently skipped the DST spring-forward day for a daily job — the old test had encoded the bug; 5.10.1 fixed a real scheduler miss. Worktrees need `bun run build:plugins` before `build:assets-manifest` or the manifest silently drops every plugin asset. |
| 2 | zod ~4.3.0 → ~4.6.5 | Stale nested `zod@4.3.6` lock entries under MCP SDK / eslint-plugin-react-hooks did not re-resolve on `bun install` or `bun update zod`; deleting the three lines and reinstalling collapsed them onto the root copy. zod is bundled THREE times in the browser (SDK shared chunk, health, workflows) with all locales — 4.6 adds ~122 KB to each; ratchet regenerated, externalization filed as #948. **After any hand edit to `bun.lock`, `rm -rf node_modules` before trusting a test run** — the isolated store kept the MCP SDK's nested `zod` link on 4.3.6, and a 4.6.5 schema run through 4.3.6's JSON-Schema converter crashed every MCP tool call (`ctx.deferred.push`). zod 4.4+ nests a union member's issues under one `invalid_union` issue (`errors[][]`, message "Invalid input") — code that matched issue *messages* for `Unrecognized key` went blind; the workflows health check now walks nested issues by `code`. CI: the chromium behavior lane timed out once on the multi-navigation workflow-recipe test (30 s budget, firefox/webkit green) — rerun green; treat a single-lane timeout there as a flake first. |
| 3 | typescript 5.9.3 → 6.0.3 | The only new diagnostics were 84 × TS2882: TypeScript 6 checks side-effect imports by default (`noUncheckedSideEffectImports`), and nothing declared `*.css`. One ambient `declare module '*.css'` in `bun-env.d.ts` (next to `*.md`) fixed all of them. typescript-eslint 8.59 already accepts `<6.1`; docgen (Storybook), the seven design-system ratchets and `docs:generate` all run on 6.0. TS 7 stays deferred (no compiler API until 7.1). **Author-facing:** the published-SDK consumer test (reference plugin compiled with `tsc`) hit the same two defaults — `types: []` (so `bun:test` stopped resolving) and unchecked `*.css` side-effect imports. Fixed at the source: the SDK's `./styles.css` export now carries a `types` condition → `styles.css.d.ts` (empty module), and the scaffold + reference plugin ship `env.d.ts` (`declare module '*.css'`) and `types: ["bun"]`; scaffold pins typescript ^6.0.3 and zod ~4.6.5. Bits `_template` needs the same in the companion PR. |
| 4 | eslint 9.39.4 → 10.12.0; typescript-eslint 8.59 → 8.71; eslint-plugin-react REMOVED | eslint-plugin-react was registered with zero rules enabled (both `react/*` entries were `off`), is broken at runtime on ESLint 10 (`getFilename is not a function`) and unmaintained — deleted, no replacement. ESLint 10 produced zero new findings; the same file set is linted (verified by diffing `-f json` output between 9 and 10). Three stale `eslint-disable` directives (rules that are off) removed while here. |
| 5 | react/react-dom/@types 19.2.4 → 19.3.0 (root + docs); ink 7.0.2 → 8.0.0 | React 19.3: zero act warnings, react-dom vendor +29 KB. ink 8: tests and the TUI gallery were clean, but `bun build --compile` failed — `ink/build/devtools.js` statically imports `react-devtools-core`, an optional peer ink 8 no longer pulls in (ink 7's lockfile happened to carry it). Externalizing it is NOT an option: bun compiled binaries resolve externals eagerly at boot even behind a guarded dynamic import (the binary died on `--help`). Fix: declare `react-devtools-core` as a devDependency so it bundles as before (+0.7 MB). **Rule:** after any ink/React bump, run `bun run build` AND execute the compiled binary — the suite never loads the compiled bundle. |
| 6 | @base-ui/react 1.4.1 → 1.8.0 (root + packages/ui) | No breaking change touches us (only OTP Field renamed). `tests/scripts/sdk-vendor-bundles.test.ts` tripped: its "Base UI marker appears in exactly one chunk" heuristic conflated *duplicated module* with *new string in a different module* — 1.8's Tooltip gained `data-base-ui-tooltip-trigger` and bun's splitter puts that module in a different shared chunk. Test now asserts per-module uniqueness (each marker in exactly one chunk). SDK UI reachable bytes +5 KB. Visual lane: 5 snapshot diffs — `Progress.Value` now formats the real percentage (`value/max`, e.g. 140 of 200 → "70%"); 1.4 printed the raw value with a percent sign ("140%" over a 70 % fill), so the old baseline encoded a Base UI bug. The other diffs were sub-pixel shifts of menu triggers and a mobile tooltip. All re-captured. Browser lane: WebKit reports a navigation-cancelled lazy chunk as `Load request cancelled` (Chromium `net::ERR_ABORTED`, Firefox `NS_BINDING_ABORTED`) — the story-smoke abort allowlist now carries all three. |
| 7 | lucide-react 0.577.0 → 1.51.0 | Typecheck unchanged (1.x keeps the deprecated aliases); 47 files renamed to canonical icons (`Trash2`→`Trash` etc.) by a word-boundary script that refuses a file where the canonical identifier already exists — one file needed a hand edit because its *label string* was "Trash". No alias was used as a string icon name (curated catalog, nav items, channel-icon map all canonical). Every plugin client +2–3 KB (icon wrappers carry `aria-hidden` + LucideProvider). Visual lane: exactly one snapshot pair differed (`lists-list-rows`, desktop + mobile) — the redrawn `CircleCheck` glyph, as the research predicted; re-captured. The `aria-hidden` default produced no a11y-story or RTL failures: icon-only controls already carried their own labels. |
| 8 | @dagrejs/dagre 1.1.8 → 3.1.1; @dnd-kit/* 0.3.2 → 0.5.0; js-yaml 4.1.1 → 5.4.2 (+ @types/js-yaml dropped) | dagre: the one call site typechecks unchanged. dnd-kit: `feedback` moved to `plugins: (defaults) => [...defaults, Feedback.configure(...)]` — the FUNCTION form keeps the sortable defaults. js-yaml 5: no default export — 16 files (incl. 8 TESTS the first pass missed: grep every tree, not just app code) moved to named imports; `load('')` now throws, so the frontmatter parser and the docs checker guard empty blocks (new frontmatter test pins it). `@types/js-yaml` lingers in the lockfile only via @astrojs/starlight (docs PR). CI caught a skipped step: the ratchet/manifest regeneration is part of EVERY PR that moves a bundled dep, not only the obviously-visual ones. The story a11y lane also flaked on a Select story: Base UI's focus guards (`aria-hidden` + `tabindex`) linger through the popup's exit transition and axe's post-play scan can race them — popup-opening plays must end with a wait for `[data-base-ui-focus-guard]` to unmount (follow-up PR). |
| 9 | sharp 0.34.5 → 0.35.5 (+ pin-data regenerated, libvips 1.2.4 → 1.3.4) | The pin regenerated cleanly; the installer needed three layout changes (entry `dist/index.cjs`, version-suffixed native, `@img/sharp-*` externals — details in `media-pipeline.md § Pin-bump runbook`). Lesson: a probe that passes before commit is not the loader passing after commit — the staging node_modules can satisfy what the committed store cannot. |
| 10 | vite 7.3.2 → 8.3.2; vitest 4.1.10 → 5.0.3; @vitest/browser-playwright → 5.0.3; storybook + addons 10.5.2 → 10.6.1 | One commit: a supported trio (addon-vitest 10.6.1 is the first 10.x that admits vitest 5; react-vite 10.6 peers vite 8). Config carried no vite-8 breaking options (no rollupOptions/esbuild). Story tests 367/367 with the same 5 skipped files as before; the public Storybook build is deterministic on vite 8; `tests/ui/architecture/story-quality-gates.test.ts` pins the addon versions literally (bump the pins with the packages). CI visual lane: one snapshot pair (`tokens-reference`) changed — the story's play clicks a `<summary>` and Storybook 10.6's `userEvent` now leaves a visible focus ring on it; content identical; re-captured. vitest 5 writes `.vitest/` (ignored; replaces vitest 4's `.vitest-attachments/`). |
| 11 | playwright 1.60.0 → 1.63.0 + canonical image `v1.63.0-noble` | Pins moved together: `scripts/ui/canonical-playwright.mjs`, 8 lines in `.github/workflows/ui-visual.yml` (4 `image:` + 4 `BAKIN_UI_CANONICAL_IMAGE`), 3 literals in `tests/ui/architecture/visual-harness.test.ts`. SDK optional peer and reference plugin stay `^1.60.0`. Re-render in the new image moved 28 of 318 snapshots: 4 were byte-only re-encodes (0 px — reverted), 20 were ≤0.03 % anti-aliasing, and the largest three (mobile input primitive 2.3 %, input-surface contexts 0.4 %, calendar grid) were font hinting plus Chromium's new text-selection highlight colour — reviewed as before/after crops, content identical. Measure per-file pixel deltas (sharp over `git show HEAD:…`) before looking; it turns 28 diffs into 3 worth eyes. **Local step the bump implies:** `bunx playwright install chromium` — the story lane (vitest browser mode) runs the npm package's own Chromium, not the Docker image, and 1.63 wants a new build (`chromium_headless_shell-1243`); until it is downloaded every story fails at launch. Also: a 15 s-timeout flake in `tests/core/whiskit/command.test.ts` (spawns bun) under the conformance run's full-suite stage — passes alone. |
| 12 | docs workspace: astro 5.5.5 → 7.3.5, @astrojs/starlight 0.35 → 0.42.5, @astrojs/react 5 → 7.0.0, @fontsource/* 5.3.0; `@astrojs/markdown-remark` added; docs `zod` + `@xyflow/react` removed (unused) | Astro 7 deprecates `markdown.rehypePlugins` → `markdown.processor: unified({ rehypePlugins })` from `@astrojs/markdown-remark`. Content-layer entries lost `entry.slug` → `entry.id`. Astro 7 prerenders from `dist/.prerender/chunks/`, so (a) **every `import.meta.url`-relative file read broke** — `OpenApiReference.astro` and `PageSidebar.astro` read `../../public/openapi.json` that way and died with ENOENT under `dist/public/`; replaced by one `docs/src/lib/openapi-spec.ts` that `import`s the JSON so Vite inlines it (same lesson as #926: never locate shipped files via `import.meta`/cwd); (b) Starlight 0.42 default-imports `js-yaml` and the externalised import resolved from the dist chunk to the ROOT js-yaml 5 (no default export) — `vite.ssr.noExternal: ['js-yaml']` did nothing; the docs workspace now declares its own `js-yaml ^4.3.2` so resolution lands on a 4.x copy. lightningcss rejects `:global()` in a plain stylesheet (docs.css). Two benign log lines: Starlight's `getCollection("i18n")` leaks Astro's "collection i18n does not exist" warning (Starlight suppresses `console.warn`, Astro 7 logs through its own logger; declaring an empty `i18n` collection adds a second warning — left alone), and the pre-existing "Entry docs → 404 was not found". Generated reference artifacts (`docs/public/openapi.json` zod-4.6 JSON-schema shape, date stamps) regenerated in a separate commit — CI's `docs:check` regenerates but never diffs, so the committed copies had been stale since PR 2. 50 pages before and after. |
| 13 | `@earendil-works/pi-coding-agent` 0.85.1 → 1.0.2 (exact), `@earendil-works/pi-ai` → ^1.0.2; `undici 8.10.2` declared in `packages/adapter-pi` | Latest was 1.0.2 by the day of the PR (spec said 1.0.1). **Typecheck clean with zero adapter changes** — none of the 0.86–1.0 breaking changes (TranscriptContext, ToolResultMessage conditional type, ContextEditEntry, finishTurn, TurnEndEvent fields, unified image models) touch an adapter surface. The one failure was the compiled-binary OAuth teeth: bun's isolated store held TWO pi-ai@1.0.2 entries (same bytes, different hash) because openai's optional `undici` peer resolved to @discordjs/rest's 6.28 at the root and to pi-coding-agent's own 8.10.2 underneath, so `registerBunOAuthFlows()` registered on the instance the agent never consults. Declaring that exact undici in `packages/adapter-pi/package.json` converges the peer context (ONE pi-ai, ONE openai; Discord keeps its nested 6.x); the teeth file now also pins one store entry + the undici lockstep. Checked and documented in `pi-adapter.md`: built-in `builtin:*` extensions never load in Bakin turns (CLI-wired factories), the registry snapshot is chat-only (no filtering needed), `openai-codex` is still the provider id (CLI label "legacy"), codemode's embedded QuickJS path is unreachable from a compiled Bakin binary but Bakin loads no codemode. Binary built and booted (`version`, `--help`); 10,447 tests pass. **Live check after merge (D10) PASSED on 3737 (adapter = pi, operator's `openai-codex` OAuth):** a real chat turn answered in ~5 s with usage recorded, and a second turn had the agent call `bakin_exec_images_generate` (codex image route) — the tool completed in ~25 s and minted a managed asset; the doctor report showed no runtime/model/pi incident (the four open ones were pre-existing tasks/workflows/work-cost items). Test chat and asset deleted + trash purged afterwards. Upstream ask worth filing: export `bun/runtime-setup` so consumers stop re-implementing the static registration. |
| 14 | lucide-react 1.51.0 → 1.52.0 | Released mid-sweep; taken under the latest-today rule as its own PR. Zero code change, zero ratchet or embedded-asset drift (bundle sizes identical), 10,447 tests pass, quick conformance green; the visual lane in CI is the real check for an icon release. |
| Bits | `bakin-bits-official#115` — zod ~4.6.5, lucide ^1.51.0, js-yaml ^5.4.2, typescript ^6.0.3, eslint 10 stack, @happy-dom/global-registrator ^20.14, @types/bun ^1.3.13, playwright 1.63.0 + CI image; messaging 0.11.8 / projects 0.11.3 / terminal 0.3.1; CI SDK pin → 31607fd5e | lucide 1.x **removed the brand icons** (Twitter/Instagram/Slack) — messaging's channel icons went generic (AtSign/Camera/Hash). js-yaml 5 renamed dump's `quotingType` → `quoteStyle` and `load('')` throws (frontmatter guard, same as PR 8). TS 6 needed `types: ["bun"]` + ambient `*.css` in the template AND the terminal plugin (its CSS side-effect imports failed the clean installed-package typecheck). `actions/checkout` rejects an abbreviated `ref:` — pin the full 40-char SHA. Verified locally against an SDK assembled from 31607fd5e (`publish-sdk.ts --dry-run`): build, 677 tests, every `ui:conformance` lane. |
| #965 | bun 1.3.13 → 1.4.3 (`.bun-version`, `@types/bun ~1.4.3`, `MANAGED_BUN_VERSION` + sha256s, lockfile, perf ratchet and embedded manifest regenerated under the 1.4 bundler, dev-rig image pin via `BUN_VERSION`); Bits companion `bakin-bits-official#122` (lock regenerated, terminal 0.3.3) | No runner crash on 1.4.3 (shard 2 ×4 macOS, Linux amd64 once); suite 248 s → 78 s. Five deltas, none a crash: two tests asserted a state a lazy `import()` (a macrotask on 1.4) stood in front of; the fake-timer shim's `flushMicrotasks(4)` was a depth guess (now one real `setImmediate` drain, contract pinned); `downloadToFile`'s fail-fast cleanup raced the sink's async open (now awaits `close`); on linux/amd64 only, `NodeConfigDrawer`'s map_workflow cases left an unstubbed options fetch in flight (act gate) — the diagnostic Linux leg had never run that file because new test files shifted the shard composition; and only CI could show the sixth: under GITHUB_ACTIONS bun 1.4 wraps file headers in `::group::` annotations, which blinded `check-test-completeness.ts` to the two all-skipped antfly suites (now accepted; parsers pinned by a test). Matrix lessons: pin PATH for every leg (tests spawn `bun`); run CI's asset pre-build before server-booting legs or the tracked manifest fails them; `oven/bun` has no git and runs as root; run the matrix twice (diagnostic on the unchanged tree, acceptance on the fixes commit). **Rule:** an installer pins the exact release (`bash -s bun-v<ver>`), never `bun upgrade`. |
