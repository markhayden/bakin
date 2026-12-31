# Connected apps — Bakin as an MCP client for apps on this Mac

An app on the same Mac can give Bakin's agents tools. The app connects itself
by writing a file in Bakin's home; Bakin reads it, asks the app for its
tools, and offers them to the agents the operator switched on. Cubbyhole is
the first app. There is no plugin, no install step and no form in Bakin.

Code: `src/core/connections/`. API: `packages/host/src/api/connections.ts`.
UI: `src/components/connected-apps-section.tsx`, shown in Settings →
Integrations & Keys. Tests: `tests/integration/connections/`,
`tests/api/connections.test.ts`,
`tests/components/connected-apps-section.test.tsx`.

## Why a client and not a plugin

The pi 1.12 impact report (`.claude/specs/pi-1.12-upgrade/REPORT.md`)
recommended Bakin as the MCP client, starting small. A plugin per app would
put code for every outside app in Bakin and need a Bakin release when an app
adds a tool. As a client, Bakin offers whatever the app lists, and a new tool
reaches agents within a minute.

Left out on purpose: command-line (stdio) servers, OAuth, servers off this
Mac, tool search, and any way for an agent to add a connection.

## The files

| Path | Written by | Holds |
|---|---|---|
| `~/.bakin/connections/mcp.json` | the app | `mcpServers.<name>`: `type: "http"`, `url`, `headers.Authorization: "Bearer …"`, optional `app` (absolute path of a `.app` to open). Mode 0600 |
| `~/.bakin/connections/skills/<name>/` | the app | The skill the app gives agents (`SKILL.md` plus files) |
| `~/.bakin/connections-state.json` | Bakin | Per connection: fingerprint, the agents it is on for, the last tools and state. Mode 0600, no token |
| `~/.bakin/connection-results/` | Bakin | Images from tool results, swept after a day |

Bakin only reads the `connections/` folder. The one thing it changes is the
file's mode, when it finds it readable by others. This matters because the
app compares the file with what it wrote when it disconnects.

An entry is usable only when its name matches `CONNECTION_NAME_RE`, it is
`http`, and its host is `127.0.0.1` or `localhost` with a port. Anything else
becomes an "unusable" row with a reason and is never called. Requests carry
no `Origin`, do not follow redirects, and send the token only to that
address.

## How it stays current

`startConnections()` in `runner.ts` runs at boot from `server.ts`.

- **It polls; it does not watch.** Every second it compares a signature of
  the file and the skill folders. The folder is created and removed whole by
  the app, which a file watcher handles badly. A change is live within 5
  seconds.
- **Every minute it asks each app again**, so a changed tool list or an app
  that came back is picked up.
- **One refresh at a time.** A request made during one is answered by one
  more run after it (`refreshConnections()`).

`refreshOnce()` in `service.ts` has an order that matters:

1. An unreadable file changes nothing but the "unusable" list. It is never
   taken to mean "nothing is connected", which would throw away every switch.
2. On the first run, what was stored last time is loaded and its tools are
   offered before any app is asked. A slow app never leaves agents without
   the tools they had.
3. After that, memory is the authority for switches. The state file is its
   record, read once.
4. Each app is asked. The roster of agents is read last.
5. The merge and the save are synchronous. A switch the operator changed
   while the apps were being asked wins.

**Fingerprint.** A connection is identified by a hash of its address and
token. A different one is a new connection: switches reset to the main agent
only. This is how a Disconnect and Connect made while Bakin was stopped still
start fresh.

## Who gets the tools

Each tool is an ordinary exec tool named `mcp__<connection>__<tool>` under
source `connection:<name>`, so usage and audit need nothing special.

- The switch is `isConnectionOnFor(connection, agentId)`. The main agent
  starts on; every other agent starts off.
- A package's `deny-all` beats the switch. A package's allowlist of tool
  names does not hide a connection: it was written before connections
  existed, and the switch is the operator's later, explicit choice.
- **Pi** lists tools each turn (`provider.ts`, `list(agentId)`), so a switch
  takes effect on the next turn.
- **Bakin's MCP server** (OpenClaw agents) lists per session and only for a
  verified agent. An open session keeps its list: switching off stops its
  calls at once, switching on needs a new session.
- Every call checks the switch again, whatever was listed.
- Only the operator changes a switch: `PUT /api/connections/:name/agents`
  runs `assertOperatorDecision` first. No agent tool changes it.

A tool is left out, and counted on the row, when its name has characters a
model provider rejects, is over 64 characters once prefixed, or its inputs
are not a plain object of named inputs.

## Skills

`syncConnectionSkills()` in `skills.ts` copies an app's skill folder into
each switched-on agent's runtime skills and removes it from the rest. It runs
under the `install-state` lock, one sync at a time.

| Situation | What Bakin does |
|---|---|
| Agent switched on | Writes the skill with `installedBy: { source: 'connection', connection, digest }` |
| Switched off, or the connection is gone | Removes its own copy |
| The app's folder changed | Removes, then writes, so a deleted file does not linger |
| A skill of that name Bakin didn't place | Leaves it; the row says so |
| Bakin's copy was edited (marked, or the digest no longer matches) | Leaves it, also on off and Disconnect; the row says so |
| An install holds the lock | The switch and tools change at once; the skill follows when the lock frees |
| The runtime refuses one agent | The others still sync; that one is tried again at the next recheck |

Names are compared without regard to capitals, because a Mac's file system
does. OpenClaw's skill list gives names only, so the full skill is fetched
before deciding whose it is.

## A closed app

A call that finds nothing listening opens the app and tries once more
(`sendCall`, `wakeApp`).

- Only an absolute path to an existing `.app` folder named in the entry is
  opened, with `open -g`, never through a shell.
- At most once a minute, never at boot and never by the timed recheck.
- It waits up to 10 seconds for the app to answer.
- "Nothing listening" is known before anything is sent. A timeout or a
  dropped answer is reported and never replayed, because the call may have
  gone through.

Down or refused is a row state, with the app's own message. It never raises a
Health incident.

## Limits accepted in review

These were raised by reviewers during the build and left as they are.

- A skill change waits while an install holds the lock.
- One slow app delays the refresh for the others by up to the list timeout
  (5 seconds).
- The open-and-wait can run a little over 10 seconds.
- A runtime switch leaves skills where they were until the restart it
  already requires.
- An agent deleted and made again with the same id inside a minute may keep
  its switch.
- An unreadable state file starts fresh.
- The switch does not stop an agent with a shell from reaching the same app
  another way already set up on the Mac (seen live: `mcporter` plus the
  skill in `~/.agents/skills/`).

## Running it live with Cubbyhole

Cubbyhole's Connect lists Bakin when `~/.bakin` or a `bakin` program exists
(`apps/desktop/src/main/connect/agents.ts` in the Cubbyhole repo).

1. Start Bakin from the branch under test.
2. From a Cubbyhole checkout run `pnpm app:sandbox`. Its home is
   `~/cubbyhole-sandbox`, so link `~/cubbyhole-sandbox/.bakin` to the Bakin
   home you are testing and remove the link afterwards.
3. Sign in under "This Mac only" (`pnpm make-org` once; always with
   `--local`).
4. Click Connect beside Bakin. The sandbox app gets a new port each start,
   so click it again after a restart.

A dev build writes no `app`, so Bakin cannot open it when it is closed; only
a packaged app can be opened.
