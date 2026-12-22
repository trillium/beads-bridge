# Heartbeat + follow-ons (task-ksmy1)

Heartbeat is the concrete follow-on service on the generalized
post-action hook mechanism (`src/lib/followons.ts`). It is both an
explicitly callable MCP tool (`heartbeat`) and an automatic footer on
every Beads Bridge tool response. Both read the existing relay-status
ephemeral projection (`src/lib/relay-status.ts`) — no parallel state.

## What the footer shows

Only beads/feed state that changed since that caller's previous MCP
query: `- <id> [<kind>/<state>] <title>` rows (max 5, then `+N more`),
or the minimal acknowledgement **Feeds current.** when nothing changed.
The block is capped at 600 chars. The `staleness:` triple stays the last
footer line; heartbeat lines sit between the relay-status block and it.

### `<state>` is bridge activity, never bead lifecycle (inbox-1uxt)

The projection's `state` is bridge bookkeeping: it records what the
bridge itself did to an id, not the bead's OPEN/CLOSED lifecycle. The two
compose into one reply — `bead_show` reads the authoritative lifecycle
into the body and the footer adds this projection — so a lifecycle-shaped
token would make a single response assert OPEN and CLOSED for the same
bead at once. `'active'` is therefore rendered as **`touched`** ("the
bridge touched this id recently"), which cannot be read as lifecycle
OPEN. The remaining values (`waiting`, `failed`, `done`, `stale`) already
name bridge outcomes. `activityStateLabel()` in `src/lib/relay-status.ts`
owns this mapping; both renderers (relay-status footer and heartbeat
block) use it.

## Cursor rule (acknowledge-on-read, task-36na1)

- Key: `loopback-local` for loopback service-bearer calls, `anonymous`
  else. Since 2.0.0 `/mcp` admits only the MCPJungle gateway's service
  bearer, so every caller shares the single `loopback-local` key (the
  gateway fans in with one bearer) — distinct humans behind the gateway are
  NOT isolated from each other. Fixing that needs gateway-forwarded client
  identity, which the bridge never receives. (Until 2.0.0 a bridge OAuth
  token keyed its own cursor by OAuth `clientId`.)
- Delta: tracker items with `lastTouchedAt` strictly after the caller's
  cursor. First-ever query (no cursor) returns the current projection as
  mode `baseline`; later queries are mode `delta`.
- The cursor advances ONLY on calls whose response shows the caller the
  state: the explicit `heartbeat` tool (the delta) and `relay_status`
  (the full projection; a `relay_status` call with `since` is a partial
  view and does not advance). Automatic footers PEEK — they project the
  pending delta without advancing — so an intervening call can report an
  async event but never silently consume it (before task-36na1 every
  footered response consumed the delta: one-shot semantics, and a footer
  nobody read still ate the event). Trade-off: footers repeat the pending
  delta (bounded, 600 chars) until the caller explicitly heartbeats.
- The cursor advances to composition start on every acknowledging read
  (at-least-once: a concurrently touched item may repeat next time, never
  silently skipped).
- Concurrent callers hold independent cursors (per caller key).

## Coverage boundary

The projection only ever contains bridge-mediated touches. Out-of-band
store writes (direct `bd` CLI, REST mutations that bypass the tracker)
never enter it, so heartbeat structurally cannot report them — on
2026-09-27 an inbox bead closed via `bd` was correctly absent from the
next heartbeat while `retrieval_activity` (live store reads) showed it.
`retrieval_activity` is the authoritative cross-check for external
changes. Cursors and the projection are in-memory: a bridge restart
resets every caller to baseline.

## Event timestamps and ages (task-60f3z)

Every reported action carries the time of the event **and** its age against
the read that reported it (`observed 10 minutes ago`). On 2026-10-06 a
worker's status said "working" while its last meaningful action was minutes
old, because heartbeat rows carried no time and the one time that did appear
was the bridge's own touch time. Three rules hold across every surface
(`src/lib/age.ts` is the single vocabulary):

1. **SOURCE time wins.** When the source carries its own timestamp (a store's
   `updated_at`, a caller-supplied occurrence time) it is reported as the
   event's time and the bridge touch is shown beside it, never in its place.
   `RelayStatusTracker.touch({ at })` takes that source time; it is never
   back-filled from the touch.
2. **A touch-only time is labeled.** With no source time the row reads
   `touched <iso> (<age>, touch time — not the action's own time)`, never a
   bare `at`. A missing or unparseable timestamp renders `age unknown` — the
   bridge never invents one.
3. **Ages are measured against the READ.** Every renderer takes an injected
   `now`, so a block read ten minutes later reports the newer age, and all
   ages within one response are mutually comparable.

Rendered rows: `at <iso> (<age>) · touched <iso> (<age>)` for a source item,
`touched <iso> (<age>, touch time …)` otherwise. Heartbeat blocks and
relay-status bodies lead with `read at <iso>` so the anchor is explicit.

### Machine-readable timing

`heartbeat` and `relay_status` return a second content block —
`timing (JSON …)` — carrying `readAt`/`readAtMs` plus, per item, `basis`,
`event.{at,atMs,ageMs,age}` and `touched.{at,atMs,ageMs,age}`. A consumer
computes its own delta from those fields instead of parsing the rendered
string (`src/lib/heartbeat.ts heartbeatReading`,
`src/lib/relay-status.ts relayStatusReading`).

## Loop prevention

Follow-ons return footer text, never tool calls (terminal by
construction); `runFollowons` refuses re-entrant runs; and `heartbeat`,
`relay_status`, `timeout_probe` answer bare (no footer), so footer
output can never fire a follow-on. Heartbeat is observational only: no
store reads/writes, no agent requests (proven in
`src/lib/heartbeat.test.ts`).

## Template config

Wording lives in `config/heartbeat.md` (override path via
`HEARTBEAT_TEMPLATE_FILE`), reloaded per composition — no code change,
no restart needed for wording. Placeholders: `{{mode}}`
(`baseline`|`delta`), `{{count}}`, `{{items}}`, `{{read}}` (the read time every
age is measured against); blocks
`{{#changed}}…{{/changed}}` / `{{#empty}}…{{/empty}}` select on
whether anything changed. A template missing `{{count}}`, or any read
failure, falls back to the built-in default — config can never fail a
tool response.
