# SQL reads (batched bead reads over the Dolt mysql protocol)

## Why

Bead reads used to spawn one `bd` subprocess per item or per store: a default
all-stores `retrieval_*` sweep was 55 spawns, a 47-bead `retrieval_snapshot`
hundreds, and several paths used blocking `spawnSync`, freezing the single bun
event loop (a concurrent `whoami` waited >1 s behind `bead_connections`).
Every store lives in one shared Dolt database (`brain_unified`, 127.0.0.1:3307
on the brain host), so a sweep reads it over one connection pool instead of
spawning a process per store. Writes are untouched: they stay
in `src/lib/mutate.ts` (bd, shell-free argv, verified receipts).

## Pieces

| File | Role |
|---|---|
| `src/lib/sql.ts` | The one read-only SQL door (`Bun.SQL`, mysql protocol). `assertReadOnlySql` accepts exactly one `SELECT`/`WITH…SELECT` and rejects DML/DDL/`SET`/`CALL`, `dolt_*()` functions, `INTO OUTFILE`, `FOR UPDATE`, comments, side-effecting functions, multi-statement. `withSqlFallback` = SQL, else logged bd fallback. |
| `src/lib/sql-beads.ts` | bd read semantics ported to SQL: namespace scoping, `bd list` filters/defaults/sort, `bd search` + relevance ranking, `show --json` rows, comment counts, dep edges, children. |
| `src/lib/graph-sql.ts` | One batched BFS level load (meta, down, up, children, rendered text) for `retrieval_snapshot` / `bead_connections`. |
| `src/lib/bead-text.ts` | Rendered `bd show`/`bd comments` text for many beads with few processes (see "Hybrid text"). |
| `src/lib/spawn-stats.ts` | Counts bd spawns (total/blocking) so the benchmark table is measured, not estimated. |
| `ops/sql-parity/` | Live read-only parity + benchmark scripts (see "Evidence"). |

Ported tools: `beads_bundle`, `retrieval_search`, `retrieval_activity`,
`retrieval_claimed`, `retrieval_snapshot`, `bead_connections`, `query_store`,
`GET /q/:store`, `random`, relay project/task lookups, resume scope-label
discovery. The query path no longer uses `spawnSync` for bead reads
(`runList` is gone; `runListQuery` is SQL with a bd fallback, `runListAsync` is
the pure bd path).

## Configuration (env only; no secrets in code)

| Var | Default |
|---|---|
| `BEADS_BRIDGE_SQL` | on. `off`/`0`/`false`/`no` forces the old bd path everywhere |
| `BEADS_BRIDGE_SQL_HOST` / `_PORT` | `127.0.0.1` / `3307` |
| `BEADS_BRIDGE_SQL_USER` / `_PASSWORD` | `root` / empty |
| `BEADS_BRIDGE_SQL_DATABASE` | `brain_unified` |
| `BEADS_BRIDGE_SQL_TIMEOUT_MS` | `10000` per statement |
| `BEADS_BRIDGE_SQL_POOL` | `4` connections |

The bridge must run where the Dolt server is reachable (the brain host, or a
tunnel: `ssh -L 13307:127.0.0.1:3307 <host>` + `BEADS_BRIDGE_SQL_PORT=13307`).
Where it is not reachable the first call fails, logs, and every later call uses
bd directly during a 15 s cool-down (no per-call connect timeout).

## Fallback (automatic and logged)

`withSqlFallback(label, viaSql, viaBd)`: any SQL failure — connection refused,
timeout, SQL the port declines (`SqlUnsupported`) — logs
`[sql-fallback] <label>: <reason> — using bd subprocess path`, increments
`sqlStats.fallbacks`, and runs the old path. The bd path is the behavioural
source of truth, so SQL can change a tool's speed, never its answer. Declined
on purpose (-> bd): custom statuses/`types.infra` configured, `--status` outside
the built-in set, `since` in anything but RFC3339 UTC. A ranked search pulls
every match in each store, however many: bd ranks the whole match set before
it applies `--limit` (`cmd/bd/search.go` fetches with `Limit=0`), so a cap
would drop rows bd can rank into its top N.

`walkGraph` swallows per-node `fetch` errors by design, so the SQL snapshot
loads each BFS level in its `prefetch` hook, whose errors propagate and trigger
the fallback; `fetch` then answers from that cache only.

## Hybrid text (why `bd show` is still spawned)

`bd show`/`bd comments` render markdown through glamour; SQL rows cannot
reproduce that byte-for-byte. Output stays byte-identical by keeping bd as the
renderer but removing the per-bead overhead: `bd show a b c…` renders up to 20
beads in one process (parts re-aligned by header id, else re-read one by one),
and one SQL statement gives every comment count so zero-comment beads skip
`bd comments` (constant `No comments on <id>`). Follow-up: render in SQL/TS.

## Deviations (deliberate, small)

1. **No CLI identity probe on the SQL path.** The store guard
   (`store-health.ts`, `<store> where`) protects against a wrapper resolving to
   a stale/wrong *copy*. SQL reads the authoritative server directly, so there
   is no copy to be wrong; the probe still guards every bd read/write.
2. **Edge order is Dolt's plan order, not a sort.** bd lists a bead's dependencies
   in the order Dolt returns `SELECT ... FROM dependencies WHERE issue_id = ?`
   (no ORDER BY, so index/plan order: not by id, created_at or target; checked
   against 240 live `bd dep list` calls). `IN (a, b, ...)`, UNION parts or a wider
   projection plan differently and reorder a bead's own edges, so
   `sqlDepEdges(..., 'down')` issues one narrow `SELECT id, <target> ... WHERE
   issue_id = ?` per bead (16 at a time) and fetches the types by row id. Up
   edges (`WHERE depends_on_... IN (...)`) already matched. Other ties (Go
   unstable sort) still break by input order then id.
   **Partial ids.** bd's `show`, `comments` and `dep list` resolve a truncated id
   (`ResolvePartialID`): the hash part is matched as a literal, case-sensitive
   substring of the store's ids (issues and wisps), an exact hash wins, one
   match resolves, several (ambiguous) or none is an error. A mention in bead
   text is often truncated by line wrapping, so the snapshot walk, the
   snapshot root and `bead_connections` resolve them (`resolvePartialId` pure
   port, `sqlResolvePartialIds` for the lookup) and skip ambiguous/unmatched
   ones, as bd does when `show` fails. `list --parent` does not resolve, so
   children are looked up by the literal id. The resolved bead keeps the
   mention as its walk key, which reproduces bd listing it at depth 1 and again
   at depth 2 (its label peers include the real id).
3. **Dolt dialect.** A lone parenthesised `(SELECT … LIMIT n)` is a syntax error
   (`unionAll` drops the parentheses for one part), and `UNION ALL … WHERE id IN
   (…)` plans as a full scan (1.4 s vs 2 ms), so issues/wisps lookups are
   parallel statements. Dolt also runs a `UNION ALL`'s parts one after another
   on one core, so `sqlListSweep`/`sqlSearchSweep` send one statement per store
   and table, `BEADS_BRIDGE_SQL_POOL` at a time (`sqlQueryAll`), and concatenate
   the rows in the order the `UNION ALL` returned them.
   **Namespace wildcards.** bd scopes a store with `id LIKE CONCAT(prefix, '-%')`
   and does not escape the prefix, so the `_` in `person_leads` is a wildcard.
   Dolt plans `id LIKE 'task-%'` as an index range but scans every issue for
   `id LIKE 'person_leads-%'` (over a second per such store in a search).
   `namespaceSql` keeps bd's exact pattern and ANDs an implied pattern on the
   text before the first wildcard (`id LIKE 'person%'`), which Dolt plans as a
   range; the rows are the same.
   **Search tokens.** bd matches a token with `LOWER(col) LIKE '%tok%'`. For a
   token without `_`, `%` or `\` the port uses `LOCATE(tok, LOWER(col)) > 0`,
   the same rows in less than half the time over description and comment
   text; a token holding one of those keeps `LIKE`, where it is a wildcard.
   **Search status.** With a bare `status = ?` Dolt reads the
   `(status, updated_at)` index instead of the store's id range, so every
   store's statement fetches the text of all beads with that status in the
   database, once per store. Dolt accepts `FORCE INDEX`/`IGNORE INDEX` and
   ignores them, so a search compares `CONCAT(status, '')`: the same rows from
   the id range. Lists keep the bare column, because the index is the faster
   plan for a rare status such as `in_progress`. Checked with `EXPLAIN PLAN` on
   Dolt 2.4.1 and 2.8.0.
4. **Not ported (still bd, batched where possible):** `bd history`
   (`retrieval_activity` history lines), `attachClaimedDetail`, the text
   routes `GET /:store`, `GET /:id`, `/next`, `/action/next` (`bd()` execSync in
   `util.ts`) — tracked as follow-ups.
5. **`query_store` order and pages.** A status-store query with no `order_by`
   sorts `updated_at` descending, then priority, then id (the captain status
   feed). Every other omitted-option query keeps bd's default order. Date
   bounds and the keyset cursor are SQL `WHERE` predicates; the bd fallback
   uses the matching flags. `published_at` is not a column. See
   docs/query-order.md.

## Tests

- Unit (fixtures, no DB): `src/lib/sql.test.ts` (read-only guard rejects every
  non-SELECT, config, flag, fallback, `sqlQueryAll` order, pool cap and stop on
  failure), `src/lib/sql-beads.test.ts` (filter
  building binds all user text, LOCATE vs LIKE per search token, status in a search vs a list, `namespaceSql`,
  ranking, `splitShow`, `unionAll`, BFS with
  prefetch, partial-id resolution (unique / ambiguous / none / exact-hash) and the
  double listing of a resolved mention, `runListQuery` fallback with an unreachable DB),
  `src/lib/query-order.test.ts` (date bounds, status-feed order, ties, keyset pages).
- Scratch-store helpers (`live-test-store.ts`) set `BEADS_BRIDGE_SQL=off`:
  SQL reads the shared DB, not the scratch store.
- **Parity is a live read-only run, not fixtures**: `ops/sql-parity/run.sh`
  copies the tree to a scratch dir on the brain host (never the live app dir,
  nothing deployed or restarted) and runs OLD (`BEADS_BRIDGE_SQL=off`) and NEW on
  identical inputs, asserting byte-identical rendered output. Where the scratch
  host's default login is refused, run a script from a checkout on the brain
  host with only the reader's `BEADS_BRIDGE_SQL_*` lines in an env file
  (`bun --env-file=<file> <checkout>/ops/sql-parity/bench.ts search`), started
  from a folder outside any git checkout: some store wrappers route by the
  current repository and then report errors bd would not report elsewhere.

```sh
ops/sql-parity/run.sh bench.ts bundle                     # beads_bundle N=10, N=40
ops/sql-parity/run.sh bench.ts retrieval                  # search/activity/claimed, default sweep
ops/sql-parity/run.sh bench.ts search [status=open] ['q'…] # all-store search; exit 1 on a difference or a fallback
RUNS=2 ops/sql-parity/run.sh bench.ts snapshot project-nuj9 status-1l1
ops/sql-parity/run.sh bench.ts connections brain-se7t task-1rk93
ops/sql-parity/run.sh list.ts                             # runListQuery vs bd, 69 filter shapes
ops/sql-parity/run.sh stall.ts connections status-6ow     # worst event-loop gap (also run on main)
ops/sql-parity/run.sh ab.ts task-0xdm4 task-2nwlw         # retrieval_snapshot SQL off vs on, both printed for diff
SAMPLE=150 ops/sql-parity/run.sh deps.ts                  # bd dep list edge ORDER vs sqlDepEdges (exit 1 on mismatch)
ops/sql-parity/run.sh partial.ts                          # bd partial-id resolution vs sqlResolvePartialIds (exit 1)
```

## Evidence (brain host, read-only; median of RUNS; spawns = bd subprocesses)

All-store `retrieval_search`, 65 stores, ~50k issues and ~65k comments, median
of 3 (`bench.ts search`). Before is the previous single `UNION ALL` statement;
"fell back" means it hit the 10 s statement timeout (or the cool-down after
one) and answered through bd. Output was byte-identical to bd in every run.

| Query | bd | SQL before | SQL after |
|---|---|---|---|
| `bridge` | 5250 ms | 7878 ms | 368 ms |
| `beads bridge` | 6159 ms | 15616 ms, fell back | 587 ms |
| `sql reader login` | 6579 ms | 6377 ms, fell back | 906 ms |
| `retrieval search timeout fallback` | 7080 ms | 17662 ms, fell back | 1203 ms |
| `beads-bridge` (id-like) | 7064 ms | 6615 ms | 340 ms |
| `brain_unified` (wildcard token) | 5097 ms | 8521 ms | 610 ms |
| `Résumé` | 5068 ms | 8963 ms | 369 ms |

Queries matching more than 1500 open beads in one store, the largest store's
count taken with the sweep's own predicate. Before is the sweep with a
1500-row cap per store, which declined these and answered through bd; after
pulls every match. Median of 3, output byte-identical to bd in every run.

| Query | Largest store | bd | SQL before | SQL after |
|---|---|---|---|---|
| `store guard` | brain, 1613 | 10008 ms | 8884 ms, fell back | 888 ms |
| `agent work` | task, 2644 | 8504 ms | 8809 ms, fell back | 1030 ms |
| `task` | task, 5583 | 8533 ms | declined, not timed | 977 ms |
| `the` | task, 3459 | 7763 ms | declined, not timed | 612 ms |
| `test` | brain, 1594 | 7598 ms | declined, not timed | 557 ms |

A one-letter query (`e`, every open bead: 16047 rows, 10.8 MB of text from
brain) answers by SQL in 0.8 to 1.1 s.

Searches with a status, over 50147 issues (19698 open, 30336 closed, 95
`in_progress`). Before is one run of the SQL sweep with a bare `status = ?`;
bd and after are the median of 3 from `bench.ts search`, byte-identical in
every run, with the reader one network hop from the database.

| Query | Status | bd | SQL before | SQL after |
|---|---|---|---|---|
| `store guard` | open | 4511 ms | 13710 ms | 869 ms |
| `bridge` | open | 4141 ms | 12843 ms | 546 ms |
| `beads-bridge` (id-like) | open | 15544 ms | not timed | 424 ms |
| `store guard` | closed | 5155 ms | 13636 ms | 753 ms |

A rare status costs more than before, because the id range is read whole:
`store guard` with `in_progress` went from 125 ms to about 500 ms.

Earlier measurements, from the first SQL port:

| Case | Before | After |
|---|---|---|
| `beads_bundle` N=10 | 1301 ms / 40 spawns | 388 ms / 9 |
| `beads_bundle` N=40 | 3389 ms / 110 | 1091 ms / 32 |
| `retrieval_search("bridge")` default sweep | 4152 ms / 110 | 768 ms / 0 |
| `retrieval_search("")` | 5071 ms / 110 | 374 ms / 0 |
| `retrieval_activity` | 4687 ms / 110 | 390 ms / 0 |
| `retrieval_activity` since | 4243 ms / 110 | 296 ms / 0 |
| `retrieval_claimed` | 3566 ms / 110 | 64 ms / 0 |
| `retrieval_snapshot` project-vld (48 beads) | 20002 ms / 331 | 2078 ms / 30 |
| `retrieval_snapshot` project-nuj9 (47, truncated) | 31946 ms / 461 | 2015 ms / 36 |
| `retrieval_snapshot` status-1l1 (47, truncated) | 26612 ms / 416 | 2411 ms / 38 |
| `bead_connections` (typical) | ~450 ms / ~11 | ~250–350 ms / 2–3 |
| Event-loop stall during `bead_connections` (worst gap, main → branch) | 1227–1267 ms (status-6ow, question-7eb), 853 ms (project-rjp5), 282 ms (task-1rk93) | 7–8 ms |
| Event-loop stall during `retrieval_snapshot` task-1rk93 | 365 ms gap, 26.3 s total | 11 ms gap, 2.35 s total |

Output was byte-identical in every run (rendered text and JSON).

## Access denied for a SQL user (mini0 incident, 2026-12)

Symptom: `server.err.log` fills with
`[sql-fallback] <tool>: Access denied for user '<name>' — using bd subprocess path`
and every bead read spawns `bd`. Dolt grants are per user **and** source host,
so a user that works through the tailnet address can be refused on
`127.0.0.1` (the connection then arrives as `<user>@localhost`, which can carry a
different password). On mini0 the bridge `.env` named `brain_app` with a stale
password on `127.0.0.1`.

Fix pattern (what was done on mini0): do not reuse the bd write user for the
reader. Create a dedicated SELECT-only user for the host the bridge connects
from, and point `.env` at the Dolt server's tailnet address:

```sql
CREATE USER 'bridge_ro_mini0'@'100.84.99.99' IDENTIFIED BY '<generated>';
GRANT SELECT ON brain_unified.* TO 'bridge_ro_mini0'@'100.84.99.99';
```

```
BEADS_BRIDGE_SQL_HOST=100.84.99.99
BEADS_BRIDGE_SQL_USER=bridge_ro_mini0
BEADS_BRIDGE_SQL_PASSWORD=<from a 0600 file; never on a command line>
```

Run the SQL from a file on stdin (`dolt sql < file`), not with `-q`, so the
password never appears in a process listing. Verify the user can `SELECT` and
that `CREATE TABLE` is refused with error 1142. Then restart the bridge
(`kill` its pid; launchd `KeepAlive` brings it back) and confirm no new
`Access denied` lines.

Known limit after the login works: a multi-token `retrieval_search` over every
store is one `UNION ALL` of per-store scans (issues, wisps, comments) that Dolt
runs serially; broad queries can exceed `BEADS_BRIDGE_SQL_TIMEOUT_MS` (10 s) or
the `RANK_CAP` and still fall back to bd. That is a query-shape cost, not a login problem.
