# search_everywhere

One question, two answers side by side: Beads (every bead store) and
Infinitary (tasks, cards and saved knowledge). Code:
`src/lib/search-everywhere.ts` (the two halves and the answer text) and
`src/routes/search.ts` (the endpoint). Tests:
`src/lib/search-everywhere.test.ts`, `src/routes/search.test.ts`.

## Where it is served

Only on `/search/mcp`, the bridge's second MCP endpoint, never on `/mcp`.
The chatgpt, grok and gemini gateway groups include the `beads-bridge` server
(`/mcp`) whole, so a tool on `/mcp` would reach them too. On the gateway the
endpoint is its own server, `search`, and only the `claude` and `duet` groups
name it; clients see it as `search__search_everywhere`.

`/search/mcp` has the same two gates as `/mcp`:

- the loopback service key (`toolKey`) on a direct-loopback socket with no
  forwarding headers (`isLoopbackServiceCall`), which is how the gateway calls
  it;
- otherwise an OAuth token minted for its own audience, `<BASE>/search/mcp`
  (`searchResource`). A token for `/mcp` or any door never opens it, and a
  search token never opens `/mcp`. Anonymous callers get the RFC 9728
  challenge naming `/.well-known/oauth-protected-resource/search/mcp`.

A bearer refused on a direct loopback socket (the gateway holding a rotated
key) logs `jungle-bearer-mismatch 401 POST /search/mcp`, as `/mcp` does. Each
call shows on `/live` like a `/mcp` call, with the gateway's calls named
`loopback-local`.

Clients reach the tool through the `/claude/mcp` and `/duet/mcp` doors;
`/search/mcp` itself is not added to the public reverse proxy's path list.

## Inputs

| Input | Meaning |
|---|---|
| `query` | Words to look for (required, at most 200 characters) |
| `limit` | Rows per section, default 10, at most 30 |
| `status` | `open`, `closed` or `all` (default): keeps rows whose status is exactly that |
| `updated_after` | Exclusive lower bound, RFC3339 UTC or `YYYY-MM-DD` as UTC midnight; narrows beads and Infinitary cards (tasks and knowledge carry no time) |
| `sections` | `beads`, `infinitary` or both (default) |

## The two halves

- **Beads**: `federatedSearch` from `src/lib/retrieval.ts`, unchanged, the
  same engine as `retrieval_search`. It joins its rows store by store and
  cuts the join at 100 rows, so one call over every store would show only
  the first stores. The section asks it in groups of stores small enough
  that every store's read fits under that cut (each store reads twice the
  section's limit, at most 50), all groups at once, then shares its limit
  across stores in turn and says how many more beads matched. When every
  store fails, the section prints one line naming why instead of "No beads
  matched.".
- **Infinitary**: plain JSON-RPC over HTTP to the loopback gateway's
  `infinitary` group, `http://127.0.0.1:8338/v0/groups/infinitary/mcp` (the
  same upstream as `/infinitary/mcp`; no MCP client package). It calls, in
  parallel, `infinitary__tasks` with `search`, `infinitary__cards` with a
  filter of `status` plus title-or-body `contains` (and `updated.after`), and
  `infinitary__knowledge` with `query`. When the group lists
  `infinitary__search`, one call to it answers all three kinds instead, sent
  only words and limit, and the three reads answer if it fails or says its
  index is still building. In its rows a card carries its task's key, so a
  task row is named by its key and a card or knowledge row by its own id (a
  card lists its task's key as a label). The section
  shares its limit across kinds in turn and says how many more rows matched.
  `BRIDGE_SEARCH_INFINITARY_UPSTREAM` moves the endpoint to another loopback
  port (for a scratch gateway); an off-loopback value is refused.

Infinitary statuses read as Beads ones: a task the crew is running (activity
`running` or `starting`) is `in_progress`, `done` or `dropped` is `closed`,
anything else (`open`, `idle`) is `open`; cards keep `open` and `closed`;
knowledge entries carry no status.

Each half has its own 8-second deadline. A half that fails, times out or is
refused prints one line saying why (`timed out after 8 s`, `refused: <the
connector's words>`, `failed: answer was not JSON: …`), and the other half
still answers. Within the Infinitary half a single refused kind prints its own
line while the other kinds show; when every kind fails the section prints one
line.

## The answer

```
# search everywhere — "search door"
read at 2026-12-22T11:00:00.000Z — every age below is relative to this read; up to 10 rows per section

## Beads (1 across 3 stores)
- task-qgplz [task] — Capability and version contract [closed] (bridge, mcp) — touched 2026-12-20T09:15:00.000Z (2 days ago, touch time — not the action's own time)

## Infinitary (tasks 1, cards 1, knowledge 0)
- DOC-7 [infinitary:task] — Write the deploy notes [in_progress] (active, running) — no time given
- card-5f1c2a90-search-door-plan [infinitary:card] — Plan for the search door [open] (crewmate, DOC-7) — at 2026-12-21T19:00:00.000Z (16 hours ago)
```

Rows use `retrieval_search`'s line (`formatSearchRow`); Infinitary rows name
their kind as the store, `infinitary:task`, `infinitary:card` or
`infinitary:knowledge`.

## Gateway registration

After deploying a bridge that serves `/search/mcp`, run
`ops/jungle-register-search.sh` on the gateway host. It registers `search`
with the live service key, adds it to the `claude` and `duet` groups (keeping
everything else they hold, and failing if either lost a server), adds it to
the duet group file `~/.local/share/mcpjungle/duet/group-duet.json` when that
file exists, and checks over each group's MCP endpoint that claude and duet
list `search__search_everywhere` and chatgpt, grok and gemini do not. After a
service key rotation, `ops/jungle-register-bearer.sh` re-registers `search`
as well, by running this script. `JUNGLE_LIVE=1` runs of
`src/routes/jungle-parity.test.ts` assert the same group split.

The full gateway endpoint (`/jungle/mcp`) lists every registered server,
`search` included, as it already does for `infinitary`.
