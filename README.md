# beads-bridge

An MCP server and fetcher pages over federated **bead stores** (issue-trackers-as-CLI-databases: one bead = one work item, grouped into named stores like `task`, `projects`, `brain`).

It serves two faces from one Express process:

- **Human/agent fetcher pages** — plain GET routes (`/`, `/next`, `/{bead-id}`, `/{store}`, `/{id}/done`, …) returning Markdown/text.
- **MCP server at `/mcp`** — 36 tools (show, create, edit, comment, label, search, retrieval, projects/relay ops, …) over the same operations as the GET routes.

Connectors (ChatGPT, Claude, Grok, Gemini, Claude Duet) do not talk to the bridge directly. They sign in through Pomerium on a public server, whose doors (`/chatgpt/mcp`, `/claude/mcp`, `/jungle/mcp`, …) lead over the tailnet to the MCPJungle gateway; the gateway reaches this server's `/mcp` on loopback with the bridge's service key. Door list, sign-in and install: [docs/pomerium-door.md](docs/pomerium-door.md). Until 2.0.0 the bridge served those doors and its own OAuth server itself.

## Architecture

```
connectors ──HTTPS──▶ Caddy + Pomerium (public server; sign-in, per-door policy)
                              │ tailnet hop
                              ▼
                      MCPJungle :8338 ──▶ downstream servers
                              │ loopback, service key
                              ▼
tailnet / local ──▶ beads-bridge :3737  (/mcp: mcp-handler tools; GET fetcher pages)
                              │
                              ▼
                     federated bead stores
             (~/.config/beads-bridge/stores.yaml registry;
              per-store CLIs via shell-free argv)
```

- **Gateway** (`src/server.ts`, `src/routes/load-routes.ts`): Express on `0.0.0.0:3737`. Routes are file-based — every `src/routes/*.ts` exporting a `*Router` auto-mounts (`mountOrder` controls precedence; MCP mounts first so parametric `/:id` routes can't swallow it).
- **`/mcp`** (`src/routes/mcp.ts`): admits only the bridge's service key from the loopback MCPJungle gateway (direct loopback socket, no forwarding headers). Anyone else gets 401.
- **Pomerium door** (`ops/pomerium/`): `doors.tsv` lists the doors; `render.py` renders Pomerium's config, the public Caddy site and the tailnet hop from it (docs/pomerium-door.md).
- **Stores** (`src/config.ts`, `src/util.ts`, `src/lib/exec.ts`): the store registry is `~/.config/beads-bridge/stores.yaml` (name → path + `about`). All bead mutations go through `src/lib/mutate.ts` (shell-free argv, throw-on-failure, verify-after-write receipts — see `src/lib/receipts.ts`); reads go through `src/lib/exec.ts`.
- **Access gate** (`src/lib/access-gate.ts`): direct tailnet and direct local callers pass; anything else needs the service key. Everything else gets 403.
- **Tool namespaces**: the gateway prefixes every tool `<server>__<tool>`. Bridge tools arrive as `beads-bridge__<name>` (36); a second downstream, `firstmate_mcp`, arrives as `firstmate_mcp__<name>` (19) — gateway total 55. Wiring details: `docs/jungle-gateway.md`.

## Quickstart

Prerequisites: [Bun](https://bun.sh), the `bd` bead CLI on `PATH`, a store registry at `~/.config/beads-bridge/stores.yaml`.

```sh
git clone https://github.com/trillium/beads-bridge.git
cd beads-bridge
cp .env.example .env   # then fill in FUNNEL_BASE (and TAILNET_IP)
bun install
```

`.env` needs at minimum (see `.env.example`):

```
FUNNEL_BASE=https://<your-funnel-host>
TAILNET_IP=100.x.x.x
```

Run (from the repo root):

```sh
bun src/server.ts
```

That is the dev server. The long-running service is the launchd job
`com.beads-bridge.server`, which serves a dedicated clean checkout at
`~/.local/share/beads-bridge/app` — not this working clone — so uncommitted
work here is never served. Ship it with `ops/deploy.sh`; the URLs, the deploy
checkout, and the CDP screenshot helper are documented in
[docs/deploy.md](docs/deploy.md).

Expected boot output:

```
beads-bridge on all interfaces :3737
  local:   http://localhost:3737
  tailnet: http://<TAILNET_IP>:3737
  funnel:  https://<your-funnel-host> (public; use this in ChatGPT blurbs)
```

Ports: **3737** (this server) + **8338** (upstream MCPJungle gateway on loopback, which fronts this server's `/mcp` plus other downstreams).

## Configuration

| Source | What |
|---|---|
| `.env` (gitignored; see `.env.example`) | `FUNNEL_BASE` (required — public base URL), `TAILNET_IP`, optional `POSTHOG_KEY`/`POSTHOG_HOST`, data-path overrides (`FEEDBACK_DIR`, `SCRATCHPAD_PATH`, `IDENTITY_PATH`), `MCP_DEBUG=1` |
| `~/.config/beads-bridge/stores.yaml` | Store registry (name → path + about). Falls back to the legacy `~/.config/pai/stores.yaml`; the server reads it at boot |
| `~/.config/beads-bridge/beads-bridge-toolkey` | Tool-bridge bearer token (or `BEADS_BRIDGE_TOOLKEY` env) |
| Telemetry | JSONL under `$XDG_DATA_HOME/beads-bridge/telemetry` (else `~/.local/share/beads-bridge/telemetry`); caps via `MCP_TELEMETRY_RETENTION_DAYS` (30) / `MCP_TELEMETRY_MAX_BYTES` (100 MiB) |

## Tool namespaces

Tools registered in `src/routes/mcp.ts` (47 total), grouped:

- Beads: `bead_show`, `beads_bundle`, `bead_create`, `bead_batch_create`, `bead_edit`, `bead_comment`, `bead_note`, `bead_decision`, `bead_label`, `bead_connections`, `bead_feedback`, `feedback_edit`
- Query/retrieval: `query_store`, `retrieval_search`, `retrieval_activity`, `retrieval_claimed`, `retrieval_snapshot`, `random`, `relay_inspect`. `query_store` takes exclusive `created_at`/`updated_at` bounds, `order_by`, and an opaque `next_cursor` (docs/query-order.md). The status store defaults to newest `updated_at`.
- Projects/relay: `relay_resolve_project`, `relay_list_projects`, `relay_capture`, `project_edit`, `relay_upsert_task`, `relay_dispatch_request`, `relay_verify`, `relay_flow`, `relay_catchup`, `relay_attention_next`, `relay_status`
- Meta: `start_session`, `whoami`, `bridge_info`, `capability_status`, `capabilities_since`, `identity_update`, `scratchpad`, `timeout_probe`, `heartbeat`, `agent_presence`, `agent_list`, `store_health`, `voice_confirm` (finishes a call the voice guard paused; docs/voice-guard.md)

`search_everywhere` (Beads and Infinitary in one call) is served on a second endpoint, `/search/mcp`, never on `/mcp`, and reaches only the gateway's claude and duet groups (docs/search-everywhere.md).

Shipped capabilities are also tracked in `capabilities.json` (manifest v2) — a capability lands only with implementation + tests + manifest entry + changelog/version together.

Behind the loopback gateway these appear as `beads-bridge__<name>`; the sibling `firstmate_mcp` server contributes `firstmate_mcp__<name>` (19 tools, owned by the firstmate repo).

## Testing

Tests need `FUNNEL_BASE` set (the config throws at import without it):

```sh
FUNNEL_BASE=https://example.test bun test <files...>
```

The canonical surface is the `test` script in `package.json` (32 files: unit tests per `src/lib/*` module plus route tests for `read`, `sections`, `entrypoints`, `debug-state`, `query/store`, `discovery`, `jungle`):

```sh
FUNNEL_BASE=https://example.test bun test src/util.test.ts src/wrap.test.ts src/lib/mcp-telemetry.test.ts ... # see "test" in package.json
```

Notes:

- `src/lib/relay-live.test.ts` is a live round-trip suite: it shells to real bead stores (`projects create` → `project-<id>`, cleaned up with `delete --force`) and is timing-sensitive — per-test timeouts apply and isolated re-runs are the norm.
- Running bare `bun test` (no file filter) is not the supported surface — verified: it fails. Always pass the `package.json` file list.
- `bun run typecheck` (`tsc --noEmit`) for types.

## Docs

- `docs/pomerium-door.md` — Pomerium as the connector door: doors, sign-in, per-door policy, install and rollback
- `docs/jungle-gateway.md` — MCPJungle ↔ bridge wiring (registration, prefixes, counts, boundaries)
- `docs/search-everywhere.md` — `search_everywhere` on `/search/mcp`: the two halves, gates and gateway registration
- `docs/jungle-gateway-refresh.md` — ChatGPT connector refresh runbook (staleness lives in the client session)
- `docs/projects.md` — project-bead conventions and project MCP ops
- `docs/telemetry.md` — MCP telemetry storage, retention, query recipes
- `docs/idempotent-create.md` — client `operation_id`, one logical action = one bead, revision reconciliation + ordering
- `docs/sql-reads.md` — batched read-only SQL reads (config, fallback flag, parity/benchmark evidence)
- `docs/timeout-trials.md` — timeout experiment notes
- `AGENTS.md` / `CLAUDE.md` — contributor notes (mutation/receipt guardrails, ingress and `/mcp` gates, live-test patterns)
