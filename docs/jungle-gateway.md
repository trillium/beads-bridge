# MCPJungle gateway → Beads Bridge wiring (S2)

Jungle fronts the bridge on loopback only. ChatGPT connects to jungle;
jungle authenticates to the bridge with a server-side bearer. The bearer
never appears in ChatGPT-side config.

## Server entry (jungle registry, SQLite `~/.local/share/mcpjungle/mcpjungle.db`)

- `name`: `beads-bridge`
- `transport`: `streamable_http` (config-file spelling; CLI `--url` implies it)
- `url`: `http://127.0.0.1:3737/mcp`
- `bearer_token`: the bridge's own service key (`toolKey` — minted once,
  0600 file at `~/.config/beads-bridge/beads-bridge-toolkey`, never expires).
  The bridge accepts it on `/mcp` only from true direct-loopback
  sockets (socket peer is loopback AND no proxy forwarding headers —
  see `isLoopbackServiceCall` in `src/routes/mcp.ts`), so it is
  unusable off-host even if leaked. Value lives only in the jungle DB
  (written by `ops/jungle-register-bearer.sh`) — never in this repo
  or ChatGPT config.
- `session_mode`: default (`stateless`)
- Registration command: `ops/jungle-register-bearer.sh` (reads the live
  service key, registers, verifies; idempotent, safe to re-run)

Schema source: MCPJungle `docs/guides/register-http-servers.mdx`
(`transport`/`url`/`bearer_token`/`session_mode`/`headers`) and
`pkg/types/mcp_server.go` (`TransportStreamableHTTP = "streamable_http"`).

## Tool prefix

Always-on in jungle, not a toggle: every tool is exposed as
`<server>__<tool>` (`internal/service/mcp/util.go`: `mergeServerToolNames`,
separator constant `serverToolNameSep = "__"`; split on first `__`).
Server names may not contain `__` or end with `_`. Bridge tools arrive as
`beads-bridge__<name>`.

## Bearer handling (task-y1i3e, 2026-09-19 — durable service bearer)

History: the S2 wiring stored a bridge OAuth **access token**
(`bb_at_…`, client `mcpjungle-gateway`) as the static bearer. Access
tokens lived 24h at the time (the bridge's own OAuth server, removed in 2.0.0) and the gateway
holds no refresh logic, so the bearer expired silently and the gateway's
`/mcp` calls 401'd from 2026-09-18T08:05Z while direct ChatGPT stayed
200 (bridge log: `ALLOW:mcp 401 POST /mcp … ua=Go-http-client/1.1`).
This was expiry, not a regression from the Sep 18 ingress hardening
(`7809762` never touched `src/routes/mcp.ts`; first 401 predates the
18:25 redeploy by ~17h).

Since task-y1i3e the bearer is the bridge service key instead:

- The bridge `/mcp` gate is the service key on the loopback-only path
  (`isLoopbackServiceCall` in `src/routes/mcp.ts`). Until 2.0.0 it also
  admitted bridge OAuth tokens for the exact `/mcp` audience.
- The service key never expires, so there is no expiry clock to miss.
- Rotation (no `update server` in the jungle CLI): run
  `ops/jungle-register-bearer.sh` (deregister + re-register via
  `register --force`, no restarts needed). Re-run it any time the
  registry and the bridge desync.
- Failure is loud: a rejected loopback bearer logs a
  `jungle-bearer-mismatch` marker line in the bridge log
  (`~/.local/share/beads-bridge/server.out.log`) — grep for that
  string instead of diagnosing a bare 401.
- Gateway whoami proof now reports no OAuth client (the service path
  carries no OAuth authInfo). Since 2.0.0 the service key is the only
  credential `/mcp` accepts.

## Counts (2026-09-16, verified)

- Bridge-direct `tools/list` on `http://127.0.0.1:3737/mcp`: **36**
- Jungle gateway `tools/list` on `http://127.0.0.1:8338/mcp`: **36**,
  every name `beads-bridge__`-prefixed
- Gateway API `/api/v0/tools?server=beads-bridge` (see `docs/jungle-gateway-refresh.md`): **36**
- Live call `beads-bridge__whoami` through jungle returns bridge output.

## S3 end-to-end proof (2026-09-16, task-622kl.3)

Gateway started manually per S1 (`mcpjungle start --host 127.0.0.1
--port 8338`, SQLite `~/.local/share/mcpjungle/mcpjungle.db`);
all probes below are fresh MCP sessions over Streamable HTTP on
`http://127.0.0.1:8338/mcp`:

- Read: `initialize` → `MCPJungle Proxy MCP Server
  v0.0.0-local+12648be`; `tools/list` → **36**, all
  `beads-bridge__`-prefixed, zero unprefixed.
- `bridge_info` through jungle → backend **v1.2.0** (commit db952ef,
  manifest v1); `capability_status(bead_create)` → LIVE since 1.0.0;
  `whoami` → `OAuth client mcpjungle-gateway`.
- Write: `bead_create` (store `dump`) → verified receipt `dump-xen`;
  `bead_show` reads back; `bead_decision(close)` → verified CLOSED.
  Scratch bead, closed immediately.
- Registration: `deregister beads-bridge` → fresh session sees **0**
  tools (CLI: server not found); `register -c
  /tmp/jungle-beads-bridge.json` → **36** again; `register --force`
  (the update/rotation path) → **36**, bearer still valid.
  Registry changes are visible to new sessions with no gateway restart
  — staleness lives in the client session.
- Bridge intact: direct `http://127.0.0.1:3737/mcp` (same bearer) →
  **36** unprefixed tools, same backend/commit/manifest; repo
  `mcp-compat` + `capabilities` + `mutate` suites green (26 pass).
- ChatGPT refresh runbook: `docs/jungle-gateway-refresh.md`.

## Boundaries

- Loopback only: bridge `127.0.0.1:3737`, jungle `127.0.0.1:8338`. Nothing
  off-loopback exposed.
- Bridge launchd service (`com.beads-bridge.server`) untouched.
- Jungle process was a manual start for S2/S3 verification; launchd
  persistence is S4 (task-622kl.4, below).

## S4 launchd persistence (2026-09-17, task-622kl.4)

- Plist template: `ops/launchd/com.mcpjungle.gateway.plist`, installed at
  `~/Library/LaunchAgents/com.mcpjungle.gateway.plist`. Mirrors the
  bridge pattern (`KeepAlive`, `RunAtLoad`, `WorkingDirectory`,
  `StandardOut/ErrorPath`); loopback-only, no Tailnet/funnel.
- Config location pin (S1 note resolved): **mcpjungle has no config file
  — `~/.config/mcpjungle` does not exist and is not read.** All gateway
  state is the SQLite registry
  `~/.local/share/mcpjungle/mcpjungle.db`; bind address/port come from
  CLI flags. Both are pinned in the plist: `--sqlite-db-path
  ~/.local/share/mcpjungle/mcpjungle.db` (plus `SQLITE_DB_PATH` env
  belt-and-suspenders), `--host 127.0.0.1 --port 8338`,
  `WorkingDirectory ~/.local/share/mcpjungle`, logs to
  `~/.local/share/mcpjungle/gateway.{out,err}.log`.
- Verified: `launchctl bootstrap`, health `{"status":"ok"}`, 36 tools
  all `beads-bridge__`-prefixed via a fresh MCP session, then
  `launchctl kickstart -k` → health + registration + 36 tools back with
  zero manual steps (registry lives in SQLite, survives restarts).
- Bridge service untouched (still running, own plist unchanged).

## S5a: firstmate_mcp onboarded (2026-09-17, task-o8q1z)

Second downstream behind the same loopback gateway. ChatGPT connects
to jungle; jungle spawns the Python server as a local stdio child.
No bearer involved (stdio has no HTTP surface); no secrets in repo
or ChatGPT config.

## Server entry (jungle registry, SQLite `~/.local/share/mcpjungle/mcpjungle.db`)

- `name`: `firstmate_mcp` (single underscores only — names may not
  contain `__` or end with `_`)
- `transport`: `stdio` (config-file registration is required for
  stdio; CLI flags only cover streamable HTTP)
- `command`: `/usr/bin/python3`, `args`:
  `[/Users/trilliumsmith/code/firstmate/projects/firstmate_mcp/fm_mcp_server.py]`
- `env`: `FM_HOME=/Users/trilliumsmith/code/firstmate`
- `session_mode`: default (`stateless` — fresh process per tool call)
- Registration config (0600): `/tmp/jungle-firstmate-mcp.json`
- Registration command: `mcpjungle register -c
  /tmp/jungle-firstmate-mcp.json --registry http://127.0.0.1:8338`

Schema source: MCPJungle `docs/guides/register-stdio-servers.mdx`
(`transport`/`command`/`args`/`session_mode`/`env`).

## Tool prefix

Same always-on `__` rule: firstmate tools arrive as
`firstmate_mcp__<name>`. Verified zero cross-server suffix
collisions with `beads-bridge__` tools.

## Counts (2026-09-17, verified over fresh Streamable HTTP sessions on `http://127.0.0.1:8338/mcp`)

- Gateway `tools/list`: **55** = **36** `beads-bridge__` + **19**
  `firstmate_mcp__`, zero unprefixed
- Gateway API `/api/v0/tools?server=firstmate_mcp`: **19**, all ENABLED
- Live call `firstmate_mcp__status_tail` through jungle returns real
  server output (wake events from firstmate state).
- Direct stdio smoke (pre-registration): `initialize` →
  `firstmate-mcp-poc v0.3.0`, `tools/list` → **19**.

## Known limitation (firstmate_mcp-owned)

- `firstmate_mcp__fleet_snapshot` / `__backlog` time out through the
gateway (`fm-fleet-snapshot.sh` exceeds the server's 180s subprocess
cap in this environment). Every other tool responds fast. Flagged to
the firstmate side; not a jungle wiring issue.

## TS sibling: follow-up, not onboarded

- `projects/firstmate_mcp/ts` (dist/ built) has stdio parity with the
Python server — same 19 tool names. Registering it under a distinct
name would duplicate every suffix and break the zero-collision rule,
so it stays out until the tool sets diverge or namespacing per
server is explicitly accepted. See task-622kl.5.

## Boundaries (unchanged)

- Loopback only (jungle `127.0.0.1:8338`; stdio child is a local
process, no port at all). No Tailnet/funnel.
- Direct-server fallback: run the Python server on stdio directly
(`FM_HOME=/Users/trilliumsmith/code/firstmate /usr/bin/python3
.../fm_mcp_server.py`, newline-delimited JSON-RPC).
- ChatGPT refresh runbook: `docs/jungle-gateway-refresh.md`
(post-refresh expectation is now **55** tools, both prefixes).

## Connector doors (Pomerium since 2.0.0)

Until 1.13.0 the bridge itself served the connector doors (`/jungle/mcp`,
`/chatgpt/mcp`, `/grok/mcp`, `/gemini/mcp`, `/infinitary/mcp`,
`/claude/mcp`, `/dozer/mcp`, `/duet/mcp`, `/m2mini0/mcp`) with its own OAuth
server, one token audience per door, and a tailnet-only QR approval page.
Since 2.0.0 Pomerium signs connectors in and routes each door over the
tailnet to its Jungle endpoint; the bridge serves no door and no OAuth. Door
list, policies, install and rollback: `docs/pomerium-door.md`.

What stays here is gateway config: which Jungle endpoint each door reaches
and what that group holds. Groups are created from the registry side
(`mcpjungle --registry http://127.0.0.1:8338 create group --conf <file>`;
the CLI defaults to port 8080 and refuses there, so the flag is required and
no gateway restart is involved). `mcpjungle get group <name>` lists what a
group holds now.

| Door | Jungle endpoint | Group holds |
| --- | --- | --- |
| `/jungle/mcp` | `/mcp` | every registered server |
| `/chatgpt/mcp` | `/v0/groups/chatgpt/mcp` | `beads-bridge` |
| `/grok/mcp` | `/v0/groups/grok/mcp` | `beads-bridge` |
| `/gemini/mcp` | `/v0/groups/gemini/mcp` | `beads-bridge` |
| `/infinitary/mcp` | `/v0/groups/infinitary/mcp` | the Infinitary connector |
| `/claude/mcp` | `/v0/groups/claude/mcp` | `beads-bridge`, `infinitary`, `search` |
| `/dozer/mcp` | `/v0/groups/dozer/mcp` | `dozer-firstmate-send` |
| `/duet/mcp` | `/v0/groups/duet/mcp` | Claude Duet's trimmed set, including `search` and its shell on every computer (intended) |

- **Dozer.** `dozer-firstmate-send` is stdio over ssh to m2mini0 with a
  dedicated key that m2mini0 restricts to one forced command, accepts only
  from the gateway host's address, and allows no terminal or forwarding. The
  forced command runs the Firstmate Share MCP server (`fms_mcp.py`) aimed at
  m2mini0's own Firstmate Share receiver on `127.0.0.1:8770`. Its tools are
  `dozer-firstmate-send__list_firstmates` and
  `dozer-firstmate-send__send_to_firstmate`; when the receiver is down each
  call returns a tool error naming the cause.
- **Duet.** The group file is
  `~/.local/share/mcpjungle/duet/group-duet.json` on the gateway host, applied
  with `mcpjungle update group -c <file>`; `mcpjungle get group duet` lists
  the servers it holds now. Its `fleet-shell` server is the fleet shell
  (`docs/fleet-shell.md`): per computer `run` and background-job tools, plus
  the fleet-wide `recent_jobs` and `recent_calls`.
- **m2mini0.** The `m2mini0` group (`m2mini0-shell`, stdio over ssh into
  m2mini0's own loopback Jungle) still exists on the gateway, but no public
  door leads to it: its bridge door never had a public route and 2.0.0
  removed it.
- **Gemini Enterprise** additionally requires egress allowlisting of the MCP
  server URL, the authorization URL and the token URL. Behind Pomerium those
  are the MCP host and the sign-in host, so both need entries.
- **Gemini CLI is deliberately not wired**: its `httpUrl` config runs no OAuth
  flow, so it would need a long-lived bearer pasted into a config file.

`src/routes/jungle-parity.test.ts` (`JUNGLE_LIVE=1`) checks that the full
gateway and the `chatgpt`, `grok` and `gemini` groups deal every
bridge-direct tool; the other groups carry other servers and are not part of
that set.

## Search server (`search`)

`/search/mcp` (`src/routes/search.ts`) is not a door: it is the bridge's own
second MCP endpoint, serving only `search_everywhere`
(docs/search-everywhere.md). The gateway reaches it as a downstream server
named `search`, with the same loopback service key as `beads-bridge`; like
`/mcp` it admits nothing else. Only the `claude` and `duet` groups include it,
so their clients see `search__search_everywhere` while the beads-bridge-only
`chatgpt`, `grok` and `gemini` groups do not.

- Register it and add it to the two groups with `ops/jungle-register-search.sh`
  (after the bridge that serves `/search/mcp` is deployed); the script also
  adds `search` to the duet group file (`group-duet.json`) so a later
  `update group -c` keeps it, fails if a group lost any server it held, checks
  the group split over each group's MCP endpoint, and is safe to re-run.
- `ops/jungle-register-bearer.sh` re-registers `search` too whenever the
  gateway holds it, so one run recovers both servers after a service key
  rotation. A refused key on `/search/mcp` logs the same
  `jungle-bearer-mismatch` marker as `/mcp`, naming `/search/mcp`.
- Its Infinitary half calls back into this gateway's `infinitary` group on
  loopback, the same upstream as `/infinitary/mcp`.
- `JUNGLE_LIVE=1` runs of `src/routes/jungle-parity.test.ts` assert that
  claude and duet list `search__search_everywhere` and chatgpt, grok and
  gemini do not.
