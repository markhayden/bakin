# pi 1.0.2 → 1.12.0: what it means for Bakin

2026-12-30. Bakin's agents run on pi through `packages/adapter-pi`. This covers 18 pi releases.

**In short:** a safe upgrade that needed no source changes to run. Agents get newer models, sturdier long chats, and fewer failed
tool calls. How plugins work is almost unchanged. MCP is unchanged: the upgrade alone doesn't let agents use outside MCP servers.

How each claim is known: **[live]** ran against real ChatGPT models, **[test]** has a test or a recorded probe, **[code]** read in
the source, **[notes]** pi's changelog only.

## Better

- **Newer models.** `openai-codex` adds `gpt-6.1-terra`, `gpt-6.2-*`, and `gpt-6.3-astra`; Anthropic adds `claude-fable-5-2`,
  `claude-opus-5-6`, `claude-sonnet-5-6`, and `claude-haiku-5-5`. `gpt-6.1-sol`
  goes from 272K to 500K of context. [test]
- **Fewer rejected tool calls.** A single value sent for a list (`tags: "urgent"`) becomes a one-item list instead of an error.
  Bakin's own validation still runs after it. [test]
- **Sturdier long work on ChatGPT.** Mid-answer connection limits retry instead of failing the turn, and prompt caching works properly on
  GPT-6.2. Compaction no longer fails on a fixed output cap. [notes]
- **Smaller requests to Anthropic** within a conversation, through server-side message threads. [notes]
- **Security updates** in `undici`, `cross-spawn`, `minimatch`, and `semver`. [notes]

## Worse, or needs care

- **Retired models.** An agent still set to one is handled as below. [test]
  - `openai-codex`: `gpt-5.5`, `gpt-5.3-codex-spark`.
  - Anthropic: `claude-sonnet-4-5`, `claude-sonnet-4-5-20250929`.
  - `openai` (API key) loses 19, including `gpt-5`, `gpt-5-mini`, `gpt-5-nano`, `gpt-5-pro`, `o1`, `o3`, `o3-mini`, `o3-pro`, `o4-mini`, and
    `gpt-4-turbo`.
- **Azure sign-ins break.** The provider `azure-openai-responses` is now `azure`. Anyone using it must rename it in pi's `auth.json`,
  `models.json`, and `settings.json`, and in Bakin's model settings. Bakin doesn't do this for them. [notes]
- **Two ChatGPT sign-ins.** pi offers `openai` and `openai-codex`. Making images without an API key works only through `openai-codex`, so
  sign in with `/login openai-codex`. OpenAI and Google API keys also make images. [code]
- **Error wording changed** for rejected tool arguments. Bakin's core decides by error type; only the pi adapter's `errors.ts` reads
  provider text, and its tests pass on the new wording. [test]
- **The compiled-binary sign-in workaround stays** (`bun-static-modules.ts`); pi still needs it. [test]

## Changed in Bakin alongside it

A chat whose model is no longer in the catalog used to run on whatever pi picked, without telling Bakin. Now it uses the routing default
when that can run, else pi's pick, and reports the substitution so the missing model isn't recorded as working. Health still flags the
setting. Tasks are still held before they start. A model that is listed but signed out still fails with the sign-in error. [live, test]

A model its provider dropped no longer resolves to a gateway's copy. OpenRouter and Vercel list ids like `openai/gpt-5`, so an agent set to
OpenAI's retired model could have failed as signed out, or run on the gateway account. [test]

Three older problems found along the way are fixed too:

- **Extensions now hear a session start and end**, see Plugins. [test]
- **Images made with the ChatGPT sign-in count as plan use, not dollars.** They were recorded as metered OpenAI spend, and a dollar limit could
  block them. [test]
- **`bun run dev` starts in seconds.** It opened one file watch per source file, which took minutes when macOS's file-event service was busy. [live]

## Plugins

"Plugin" means two things here, and the upgrade touches them differently.

| | Bakin plugins | pi extensions |
|---|---|---|
| What | Bakin's own plugin system: pages, routes, tools | Code that runs inside pi, in the Bakin server process |
| Effect of the upgrade | None on the API. Their tools gain the list repair | Same trust rule: nothing loads until its exact file and content are approved (unless the policy is set to `all`) |
| Checked | A Bakin plugin tool ran in chat, from source and in the built app [live] | An approved extension's tool ran in chat [live]; unapproved code is never imported [test] |

**For people who write pi extensions:**

- Tool parameters are now checked as plain JSON Schema. TypeBox-only features (`Type.Refine()`, codecs, custom formats) no longer apply.
  [notes]
- `before_agent_start` also fires for runs an extension starts with `triggerTurn`, and those events carry no `prompt`. [notes]
- **`session_start` and `session_shutdown` now arrive.** Before, on both versions, an extension that set itself up in `session_start` looked
  approved and did nothing. Bakin opens a session per turn, so both fire **every turn**: keep them quick and safe to repeat. After 10 seconds
  Bakin logs a warning and goes on without them. [test]

## MCP

**Today.** Bakin is an MCP *server*: OpenClaw agents reach Bakin's tools over MCP, and pi agents get the same tools directly. Bakin is
not an MCP *client*, so pi agents can't use an outside server such as GitHub's or Linear's.

**After the upgrade.** The same. pi's MCP client improved a lot (the 2026-07-28 protocol, safer sign-in, processes that exit properly),
but only the pi command-line app loads it. An `mcp.json` in an agent's workspace or in pi's home starts nothing in a Bakin turn. [test]

### Two ways to give agents outside MCP servers

**A. Bakin is the client.** Bakin connects to each server and offers its tools to agents like any other Bakin tool.

- *Benefits:* works for pi and OpenClaw agents alike. One place to add servers, approve them, store keys, and see usage. Connections stay
  open between turns.
- *Costs:* the larger build: connections, sign-in, settings, and an approval screen. Bakin has to follow the MCP protocol as it changes.
  Many servers would mean many tools in every prompt, so it needs a per-agent choice of tools. Outside servers describe their inputs as
  JSON Schema, while Bakin's tools take zod shapes, so the tool registry needs to accept both. [code]

**B. Turn on pi's client.** The adapter loads pi's MCP extension for each session.

- *Benefits:* much less to write. pi maintains the protocol and sign-in, and can keep large tool lists out of the prompt.
- *Costs:*
  - pi agents only; OpenClaw would need its own answer.
  - Bakin opens a session per turn, so each turn would start every local server again. [code]
  - By default it reads the agent's own workspace for servers, and Bakin marks that workspace trusted. An agent could write itself a
    command that runs on the host, around the extension approval. Bakin must supply the config itself. [code]
  - Its default mode needs codemode, which is unproven in Bakin's compiled app. The `direct` mode avoids
    it for most tools, but pi still moves a tool to codemode when a provider would reject its parameter names. [code]

**Recommendation: A.** Outside tools belong behind the same approvals, keys, and usage records as Bakin's own, on both runtimes. B is
quicker to try, but its main saving disappears once Bakin supplies the config, approval, and lifetime itself. Start small: servers the
operator adds by hand, a per-agent list of allowed tools, and no agent-written config.

## How it was checked

- pi unit and integration tests, architecture tests, typecheck, and lint on 1.12.0, including a chat saved by a real 1.0.2.
- Live, with a ChatGPT sign-in in a throwaway setup: a two-turn chat, a Bakin tool call, an approved extension, one image, and an agent
  on the retired `gpt-5.5`. Then a chat and a tool call in the compiled macOS app.
- Not tried live: OpenClaw, Anthropic or Azure sign-ins, the Linux builds, and very long chats.
