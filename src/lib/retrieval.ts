// Self-retrieval primitives: federated full-text search, federated
// recent-activity, and bounded project-reconstruction snapshots.
//
// All store access is shell-free argv over execStdout (never a shell string)
// with bounded fan-out via mapLimit. Reads only — no mutations here.
// Pure builders/parsers/formatters stay subprocess-free for unit tests.
import { execStdout, beadText, mapLimit } from './exec'
import { withSqlFallback } from './sql'
import { sqlBeadsById, sqlResolvePartialIds, sqlListSweep, sqlSearchSweep, type BdRow, type SqlDepEdge } from './sql-beads'
import { loadGraphNodes, loadLabelPeers } from './graph-sql'
import { formatAge, humanAge, parseStampMs, renderStamp, stampFieldsOf } from './age'
import { STORES, BASE } from '../config'
import { storeFromId, extractLinks } from '../util'
import { resolveStoreName } from './store-aliases'
import { cleanLabel } from '../routes/query/params'
import { listArgs } from '../routes/query/store'
import { runListAsync } from '../routes/query/store'
import { appendBdDateFlags, type DateBounds } from './query-order'

export interface RetrievalRow {
  store: string
  id: string
  title: string
  status?: string
  labels: string[]
  updatedAt?: string
  createdAt?: string
  commentCount?: number
  closeReason?: string
  assignee?: string
  startedAt?: string
}

export interface StoreError {
  store: string
  error: string
}

export const RETRIEVAL_MAX_STORES = 10
export const RETRIEVAL_MAX_PER_STORE = 50
export const RETRIEVAL_MAX_LIMIT = 100

export function pickRetrievalStores(wanted?: string[], registry: string[] = STORES): { stores: string[]; unknown: string[] } {
  if (!wanted || !wanted.length) return { stores: [...registry], unknown: [] }
  const stores: string[] = []
  const unknown: string[] = []
  for (const w of wanted) {
    const r = resolveStoreName(w, registry)
    if (r.kind === 'exact' || r.kind === 'alias') {
      if (!stores.includes(r.store)) stores.push(r.store)
    } else if (r.kind === 'ambiguous') {
      unknown.push(`${r.requested} (ambiguous: ${r.candidates.join(', ')})`)
    } else {
      unknown.push(w)
    }
  }
  return { stores: stores.slice(0, RETRIEVAL_MAX_STORES), unknown }
}

export function cleanLabels(labels?: string[]): string[] {
  return (labels ?? []).map(cleanLabel).filter((x): x is string => !!x).slice(0, 10)
}

export function clampLimit(v: unknown, def: number): number {
  const n = typeof v === 'string' ? parseInt(v, 10) : typeof v === 'number' ? v : NaN
  if (!Number.isFinite(n)) return def
  return Math.min(RETRIEVAL_MAX_LIMIT, Math.max(1, Math.floor(n as number)))
}

// ---- row parsing (shared by search + activity) ----

export function parseRetrievalRows(stdout: string, store: string): RetrievalRow[] {
  let arr: unknown[]
  try {
    const d = JSON.parse(stdout || 'null')
    arr = Array.isArray(d) ? d : []
  } catch {
    return []
  }
  return arr
    .filter((x): x is Record<string, unknown> => typeof x === 'object' && x !== null)
    .map((x) => ({
      store,
      id: String(x.id ?? x.bead_id ?? '?'),
      title: String(x.title ?? '').slice(0, 160),
      status: typeof x.status === 'string' ? x.status : undefined,
      labels: Array.isArray(x.labels) ? (x.labels as unknown[]).map(String) : [],
      updatedAt: typeof x.updated_at === 'string' ? x.updated_at : undefined,
      createdAt: typeof x.created_at === 'string' ? x.created_at : undefined,
      commentCount: typeof x.comment_count === 'number' ? x.comment_count : undefined,
      closeReason: typeof x.close_reason === 'string' ? x.close_reason.slice(0, 160) : undefined,
      assignee: typeof x.assignee === 'string' && x.assignee ? x.assignee.slice(0, 120) : undefined,
      startedAt: typeof x.started_at === 'string' ? x.started_at : undefined,
    }))
    .filter((x) => x.id !== '?')
}

// SQL rows are bd-shaped; running them through the SAME parser as the bd
// stdout keeps typing, slicing and defaults byte-identical across both paths.
export function rowsFromSql(rows: BdRow[], store: string): RetrievalRow[] {
  return parseRetrievalRows(JSON.stringify(rows), store)
}

// ---- 1. federated full-text search ----

export interface SearchOpts {
  stores?: string[]
  status?: string
  labels?: string[]
  perStore?: number
  limit?: number
  bounds?: DateBounds
}

// Blank query falls back to list-all (store discovery), mirroring query_store.
export function searchArgs(query: string, opts: { status?: string; labels?: string[]; perStore: number; bounds?: DateBounds }): string[] {
  const q = query.trim()
  if (!q) {
    return listArgs([], [], {
      exclude: [],
      status: opts.status,
      limit: opts.perStore,
      allStates: !opts.status,
      bounds: opts.bounds,
    })
  }
  const args = ['search', q, '--json', '--limit', String(opts.perStore)]
  for (const l of opts.labels ?? []) args.push('--label', l)
  args.push('--status', opts.status ?? 'all')
  appendBdDateFlags(args, opts.bounds)
  return args
}

export async function federatedSearch(
  query: string,
  opts: SearchOpts = {},
): Promise<{ rows: RetrievalRow[]; errors: StoreError[]; stores: string[]; unknownStores: string[] }> {
  const { stores, unknown } = pickRetrievalStores(opts.stores)
  const labels = cleanLabels(opts.labels)
  const perStore = Math.min(RETRIEVAL_MAX_PER_STORE, Math.max(1, opts.perStore ?? 20))
  const limit = Math.min(RETRIEVAL_MAX_LIMIT, Math.max(1, opts.limit ?? 30))
  const status = opts.status?.trim().slice(0, 64) || undefined
  const args = searchArgs(query, { status, labels, perStore, bounds: opts.bounds })
  const viaBd = (): Promise<{ rows: RetrievalRow[]; error?: string }[]> =>
    mapLimit(stores, 6, async (store): Promise<{ rows: RetrievalRow[]; error?: string }> => {
      try {
        return { rows: parseRetrievalRows(await execStdout(store, args, 15000), store) }
      } catch (e) {
        return { rows: [], error: (e instanceof Error ? e.message : String(e)).slice(0, 200) }
      }
    })
  // The whole sweep over the SQL pool instead of one `bd search` process per store.
  const viaSql = async (): Promise<{ rows: RetrievalRow[]; error?: string }[]> => {
    const q = query.trim()
    const dateSql = {
      createdAfter: opts.bounds?.createdAfter?.sql,
      createdBefore: opts.bounds?.createdBefore?.sql,
      updatedAfter: opts.bounds?.updatedAfter?.sql,
      updatedBefore: opts.bounds?.updatedBefore?.sql,
    }
    const byStore = q
      ? await sqlSearchSweep(stores, q, { limit: perStore, status: status ?? 'all', labels, ...dateSql })
      : await sqlListSweep(stores, { limit: perStore, status, allStates: !status, ...dateSql })
    return stores.map((s) => ({ rows: rowsFromSql(byStore.get(s) ?? [], s) }))
  }
  const per = await withSqlFallback('retrieval_search', viaSql, viaBd)
  const rows: RetrievalRow[] = []
  const errors: StoreError[] = []
  per.forEach((r, i) => {
    rows.push(...r.rows)
    if (r.error) errors.push({ store: stores[i], error: r.error })
  })
  return { rows: rows.slice(0, limit), errors, stores, unknownStores: unknown }
}

export function formatSearch(
  query: string,
  rows: RetrievalRow[],
  errors: StoreError[],
  stores: string[],
  unknownStores: string[] = [],
  now: number = Date.now(),
): string {
  const lines = [
    `# federated search — "${query.trim() || '(all)'}" (${rows.length} across ${stores.length} stores)`,
    `read at ${new Date(now).toISOString()} — every age below is relative to this read`,
    ``,
  ]
  if (!rows.length) {
    lines.push(`No beads matched — widen the query or drop filters.`, ``)
  }
  for (const r of rows) lines.push(formatSearchRow(r, now))
  if (unknownStores.length) lines.push(``, `Skipped unknown stores: ${unknownStores.join(', ')}`)
  for (const e of errors) lines.push(``, `error [${e.store}]: ${e.error}`)
  return lines.join('\n')
}

// One search result line. search_everywhere prints its Infinitary rows with
// this same line; 'source' is for rows whose time is the record's own change
// time rather than a store touch, and whose answer may carry no time at all.
export function formatSearchRow(r: RetrievalRow, now: number = Date.now(), basis: 'touch' | 'source' = 'touch'): string {
  const when = r.updatedAt
    ? ` — ${renderStamp(r.updatedAt, now, basis)}`
    : basis === 'touch' ? ' — touch time unknown' : ' — no time given'
  return `- ${r.id} [${r.store}] — ${r.title}${r.status ? ` [${r.status}]` : ''}${r.labels.length ? ` (${r.labels.slice(0, 4).join(', ')})` : ''}${when}`
}

// ---- 2. federated recent-activity ----

export interface ActivityOpts {
  stores?: string[]
  limit?: number
  status?: string
  labels?: string[]
  since?: string
  bounds?: DateBounds
}

export function activityArgs(opts: { limit: number; status?: string; labels?: string[]; since?: string; bounds?: DateBounds }): string[] {
  const args = ['list', '--json', '--limit', String(opts.limit), '--sort', 'updated']
  for (const l of opts.labels ?? []) args.push('--label', l)
  if (opts.status) args.push('--status', opts.status)
  else args.push('--all')
  // since stays the raw caller string. A normalized updated_after replaces it.
  if (opts.bounds?.updatedAfter) args.push('--updated-after', opts.bounds.updatedAfter.flag)
  else if (opts.since) args.push('--updated-after', opts.since)
  if (opts.bounds?.updatedBefore) args.push('--updated-before', opts.bounds.updatedBefore.flag)
  if (opts.bounds?.createdAfter) args.push('--created-after', opts.bounds.createdAfter.flag)
  if (opts.bounds?.createdBefore) args.push('--created-before', opts.bounds.createdBefore.flag)
  return args
}

// Globally newest-first; rows without timestamps sort last, stable by id.
export function mergeByUpdated(lists: RetrievalRow[][]): RetrievalRow[] {
  const key = (r: RetrievalRow): string => r.updatedAt ?? r.createdAt ?? ''
  return lists
    .flat()
    .sort((a, b) => (key(b) < key(a) ? -1 : key(b) > key(a) ? 1 : a.id < b.id ? -1 : 1))
}

export async function recentActivity(
  opts: ActivityOpts = {},
): Promise<{ rows: RetrievalRow[]; errors: StoreError[]; stores: string[]; unknownStores: string[] }> {
  const { stores, unknown } = pickRetrievalStores(opts.stores)
  const labels = cleanLabels(opts.labels)
  const limit = clampLimit(opts.limit, 20)
  const status = opts.status?.trim().slice(0, 64) || undefined
  const since = opts.since?.trim().slice(0, 64) || undefined
  const perStore = Math.min(RETRIEVAL_MAX_PER_STORE, Math.max(limit, 10))
  const args = activityArgs({ limit: perStore, status, labels, since, bounds: opts.bounds })
  const viaBd = (): Promise<{ rows: RetrievalRow[]; error?: string }[]> =>
    mapLimit(stores, 6, async (store): Promise<{ rows: RetrievalRow[]; error?: string }> => {
      try {
        return { rows: parseRetrievalRows(await execStdout(store, args, 15000), store) }
      } catch (e) {
        return { rows: [], error: (e instanceof Error ? e.message : String(e)).slice(0, 200) }
      }
    })
  const viaSql = async (): Promise<{ rows: RetrievalRow[]; error?: string }[]> => {
    const byStore = await sqlListSweep(stores, {
      limit: perStore,
      sort: 'updated',
      labels,
      status,
      allStates: !status,
      since: opts.bounds?.updatedAfter ? undefined : since,
      createdAfter: opts.bounds?.createdAfter?.sql,
      createdBefore: opts.bounds?.createdBefore?.sql,
      updatedAfter: opts.bounds?.updatedAfter?.sql,
      updatedBefore: opts.bounds?.updatedBefore?.sql,
    })
    return stores.map((s) => ({ rows: rowsFromSql(byStore.get(s) ?? [], s) }))
  }
  const per = await withSqlFallback('retrieval_activity', viaSql, viaBd)
  const errors: StoreError[] = []
  const lists = per.map((r, i) => {
    if (r.error) errors.push({ store: stores[i], error: r.error })
    return r.rows
  })
  return { rows: mergeByUpdated(lists).slice(0, limit), errors, stores, unknownStores: unknown }
}

// Compact change info: last history entries collapsed to one line.
// Null when the bead has no history (or history is unreachable).
export async function historyLine(store: string, id: string, maxEntries = 3): Promise<string | null> {
  let out: string
  try {
    out = await execStdout(store, ['history', id, '--limit', String(Math.max(1, Math.min(10, maxEntries)))], 12000)
  } catch {
    return null
  }
  const lines = out.split('\n').map((l) => l.trim()).filter(Boolean)
  if (!lines.length) return null
  const body = (lines[0].startsWith('📜') ? lines.slice(1) : lines).join(' | ').replace(/\s+/g, ' ')
  return body.slice(0, 240) || null
}

export async function attachHistory(rows: RetrievalRow[], maxEntries = 2): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  await mapLimit(rows, 6, async (r) => {
    const line = await historyLine(r.store, r.id, maxEntries)
    if (line) out.set(r.id, line)
  })
  return out
}

export function formatActivity(
  rows: RetrievalRow[],
  errors: StoreError[],
  stores: string[],
  unknownStores: string[] = [],
  history?: Map<string, string>,
  now: number = Date.now(),
): string {
  const lines = [
    `# recent activity — newest first (${rows.length} across ${stores.length} stores)`,
    `read at ${new Date(now).toISOString()} — each age is this store's own updated_at measured against this read (source time, not a bridge touch)`,
    ``,
  ]
  if (!rows.length) lines.push(`No activity in scope — widen stores, limit, or filters.`, ``)
  for (const r of rows) {
    lines.push(
      `- ${r.id} [${r.store}] — ${r.title}${r.status ? ` [${r.status}]` : ''}${r.updatedAt ? ` — ${renderStamp(r.updatedAt, now)}` : ' — updated at unknown'}${r.closeReason ? ` (receipt: ${r.closeReason})` : ''}`,
    )
    const h = history?.get(r.id)
    if (h) lines.push(`  change: ${h}`)
  }
  if (unknownStores.length) lines.push(``, `Skipped unknown stores: ${unknownStores.join(', ')}`)
  for (const e of errors) lines.push(``, `error [${e.store}]: ${e.error}`)
  return lines.join('\n')
}

// ---- 3. federated claimed-bead activity (inbox-l6ki) ----
//
// Claim semantics (verified against bd list --json): claiming sets
// status=in_progress with assignee + started_at. There is no separate
// claimed_at field, so claim timestamp ~= started_at (fallback updated_at,
// then created_at). CLAIMED means evidence of agent hands only — never
// completion, progress, or freshness. Stale/abandoned/completed are NOT
// inferred here; raw ages are exposed and the caller judges.

// ---- 3a. claim-state taxonomy (task-5w84p.4) ----
//
// Four independent concepts, never conflated. A claimed row must never
// read as done:
//   - claimed   = evidence an agent took it (assignee/started_at timestamp)
//                 + claim timestamp/age. Fresh claim, no holder recorded.
//   - active    = fresh claim (age < stale-after) with a recorded holder:
//                 in-flight right now as far as anyone can tell.
//   - stale     = claim age >= the stale-after threshold. Needs a check —
//                 NOT abandonment, NOT completion.
//   - abandoned = explicit release evidence only (abandoned/released/
//                 superseded labels). NEVER inferred from silence/age.
//   - completed = explicit close evidence only (closed/done status or a
//                 close reason). NEVER inferred from silence/age.
//   - unknown   = no claim timestamp could be anchored at all.
//
// Stale threshold: default 48h (2d), matching the fm-ledger 2d heuristic
// from the task-5w84p exploration. Overridable per query via staleAfterMs
// (retrieval_claimed stale_after_hours / GET /retrieval/claimed
// ?stale_after_hours=). Completed/abandoned are never inferred from
// silence alone — only from explicit close/release evidence.
export type ClaimState = 'claimed' | 'active' | 'stale' | 'abandoned' | 'completed' | 'unknown'

export const CLAIM_STALE_AFTER_MS = 2 * 24 * 3600_000
export const CLAIM_STALE_AFTER_HOURS = 48

export interface ClaimedRow extends RetrievalRow {
  claimAt: string | null
  claimAgeMs: number | null
  /** Computed taxonomy state — see classifyClaim. Independent of status. */
  state: ClaimState
  /** Human-readable evidence notes behind the state (never a completion claim). */
  evidence: string[]
}

export function claimAnchorMs(r: RetrievalRow, now = Date.now()): number | null {
  for (const t of [r.startedAt, r.updatedAt, r.createdAt]) {
    if (!t) continue
    const ms = Date.parse(t)
    if (!Number.isNaN(ms)) return ms
  }
  return null
}

// Age vocabulary lives in age.ts (task-60f3z) so heartbeat, relay-status,
// and retrieval render deltas from one place; re-exported here because
// retrieval's public surface has always owned this formatter.
export { humanAge } from './age'

export function toClaimedRow(r: RetrievalRow, now = Date.now(), staleAfterMs = CLAIM_STALE_AFTER_MS): ClaimedRow {
  const anchor = claimAnchorMs(r, now)
  const base = {
    ...r,
    claimAt: anchor == null ? null : new Date(anchor).toISOString(),
    claimAgeMs: anchor == null ? null : Math.max(0, now - anchor),
  }
  const { state, evidence } = classifyClaim(base, undefined, now, staleAfterMs)
  return { ...base, state, evidence }
}

const CLAIM_CLOSED_STATUSES = new Set(['closed', 'done', 'completed'])
const CLAIM_ABANDONED_LABELS = new Set(['abandoned', 'released', 'superseded', 'dispatch:released', 'lifecycle:released'])
const CLAIM_ABANDONED_STATE_RE = /^state:(abandoned|released|superseded|done|completed|closed)$/i

/** Hours → ms for the stale-after override; falls back to the default on junk. */
export function staleAfterMsFromHours(v: unknown, def = CLAIM_STALE_AFTER_MS): number {
  const n = typeof v === 'string' ? parseFloat(v) : typeof v === 'number' ? v : NaN
  if (!Number.isFinite(n) || n <= 0) return def
  return Math.min(30 * 24 * 3600_000, Math.max(3600_000, Math.floor(n * 3600_000)))
}

/**
 * Pure taxonomy verdict over one claimed row plus optional live detail.
 * Priority: completed > abandoned > stale > active > claimed > unknown.
 * Completed/abandoned fire ONLY on explicit close/release evidence —
 * age and silence can only ever yield stale, never done or gone.
 */
export function classifyClaim(
  r: Pick<RetrievalRow, 'status' | 'labels' | 'assignee' | 'closeReason'> &
    Pick<ClaimedRow, 'claimAt' | 'claimAgeMs'>,
  live?: { status?: string; labels?: string[]; closeReason?: string } | null,
  now = Date.now(),
  staleAfterMs = CLAIM_STALE_AFTER_MS,
): { state: ClaimState; evidence: string[] } {
  void now
  const status = live?.status ?? r.status
  const labels = live?.labels?.length ? live.labels : (r.labels ?? [])
  const closeReason = live?.closeReason ?? r.closeReason
  const evidence: string[] = []
  evidence.push(r.assignee ? `assignee:@${r.assignee}` : 'assignee:unassigned')
  evidence.push(r.claimAt ? `claim-ts:${r.claimAt}` : 'claim-ts:unknown')
  evidence.push(r.claimAgeMs != null ? `age:${humanAge(r.claimAgeMs)}` : 'age:unknown')
  if (live?.status && live.status !== r.status) evidence.push(`live-status:${live.status}`)
  // Completed: explicit close evidence only.
  if ((status && CLAIM_CLOSED_STATUSES.has(status.toLowerCase())) || (closeReason && closeReason.trim())) {
    if (closeReason && closeReason.trim()) evidence.push(`close-reason:${closeReason.slice(0, 80)}`)
    else evidence.push(`status:${status}`)
    return { state: 'completed', evidence }
  }
  // Abandoned: explicit release evidence only.
  const releaseLabel = labels.find(
    (l) => CLAIM_ABANDONED_LABELS.has(l.toLowerCase()) || CLAIM_ABANDONED_STATE_RE.test(l),
  )
  if (releaseLabel) {
    evidence.push(`label:${releaseLabel}`)
    return { state: 'abandoned', evidence }
  }
  // Stale: age past the threshold — a prompt to check, nothing more.
  if (r.claimAgeMs != null && r.claimAgeMs >= staleAfterMs) {
    evidence.push(`age ${humanAge(r.claimAgeMs)} ≥ stale-after ${humanAge(staleAfterMs)}`)
    return { state: 'stale', evidence }
  }
  if (r.claimAgeMs == null) {
    evidence.push('no claim timestamp — state unknown, not done')
    return { state: 'unknown', evidence }
  }
  if (r.assignee) {
    evidence.push('in-flight holder recorded, within stale-after window')
    return { state: 'active', evidence }
  }
  evidence.push('fresh claim, no holder recorded')
  return { state: 'claimed', evidence }
}

export async function claimedBeads(opts: { stores?: string[]; limit?: number; staleAfterMs?: number } = {}): Promise<{
  rows: ClaimedRow[]
  errors: StoreError[]
  stores: string[]
  unknownStores: string[]
}> {
  const { stores, unknown } = pickRetrievalStores(opts.stores)
  const limit = clampLimit(opts.limit, 20)
  const perStore = Math.min(RETRIEVAL_MAX_PER_STORE, Math.max(limit, 10))
  const now = Date.now()
  const staleAfterMs = opts.staleAfterMs ?? CLAIM_STALE_AFTER_MS
  const toClaimed = (list: RetrievalRow[]): ClaimedRow[] => {
    const rows = list.map((r) => toClaimedRow(r, now, staleAfterMs))
    // Oldest claims first — abandoned work surfaces at the top.
    rows.sort((a, b) => (b.claimAgeMs ?? -1) - (a.claimAgeMs ?? -1))
    return rows
  }
  const viaBd = (): Promise<{ rows: ClaimedRow[]; error?: string }[]> =>
    mapLimit(stores, 6, async (store): Promise<{ rows: ClaimedRow[]; error?: string }> => {
      try {
        const out = await execStdout(store, ['list', '--json', '--status', 'in_progress', '--limit', String(perStore), '--sort', 'updated'], 15000)
        return { rows: toClaimed(parseRetrievalRows(out, store)) }
      } catch (e) {
        return { rows: [], error: (e instanceof Error ? e.message : String(e)).slice(0, 200) }
      }
    })
  const viaSql = async (): Promise<{ rows: ClaimedRow[]; error?: string }[]> => {
    const byStore = await sqlListSweep(stores, { limit: perStore, status: 'in_progress', sort: 'updated' })
    return stores.map((s) => ({ rows: toClaimed(rowsFromSql(byStore.get(s) ?? [], s)) }))
  }
  const per = await withSqlFallback('retrieval_claimed', viaSql, viaBd)
  const errors: StoreError[] = []
  const rows = per.flatMap((r, i) => {
    if (r.error) errors.push({ store: stores[i], error: r.error })
    return r.rows
  })
  rows.sort((a, b) => (b.claimAgeMs ?? -1) - (a.claimAgeMs ?? -1))
  return { rows: rows.slice(0, limit), errors, stores, unknownStores: unknown }
}

export function formatClaimed(
  rows: ClaimedRow[],
  errors: StoreError[],
  stores: string[],
  unknownStores: string[] = [],
  detail?: Map<string, ClaimedDetail>,
  history?: Map<string, string>,
  staleAfterMs = CLAIM_STALE_AFTER_MS,
): string {
  const lines = [`# claimed beads — oldest claim first (${rows.length} across ${stores.length} stores)`, ``]
  lines.push(`Claimed = evidence of agent hands only, never completion or freshness.`, ``)
  lines.push(`Claim time ~= started_at; updated_at is claim-blind (comments bump it) — corroborate staleness with history.`, ``)
  lines.push(
    `States: claimed (fresh, no holder) | active (fresh, holder recorded) | stale (age ≥ ${humanAge(staleAfterMs)}) | abandoned (explicit release label) | completed (explicit close) | unknown (no claim timestamp). ` +
      `Completed/abandoned fire on explicit close/release evidence only — never inferred from age or silence. ` +
      `Stale-after default ${humanAge(CLAIM_STALE_AFTER_MS)} (fm-ledger 2d heuristic), overridable per query.`,
    ``,
  )
  if (!rows.length) lines.push(`Nothing claimed in scope.`, ``)
  for (const r of rows) {
    // Re-run the verdict against live detail when present: a bead that
    // closed or was released after the scan must read completed/abandoned.
    const d = detail?.get(r.id)
    const verdict = d ? classifyClaim(r, d, Date.now(), staleAfterMs) : { state: r.state, evidence: r.evidence }
    lines.push(
      `- ${r.id} [${r.store}] — ${r.title}${r.status ? ` [${r.status}]` : ''} @${r.assignee ?? 'unassigned'} [state=${verdict.state}]` +
        `${r.claimAt ? ` (claimed ${r.claimAt}, ${r.claimAgeMs != null ? humanAge(r.claimAgeMs) + ' ago' : 'age unknown'})` : ' (claim time unknown)'}` +
        `${r.labels.length ? ` {${r.labels.slice(0, 4).join(', ')}}` : ''}`,
    )
    lines.push(`  evidence: ${verdict.evidence.join(' · ')}`)
    if (d) {
      const bits: string[] = []
      if (d.status && d.status !== r.status) bits.push(`live status: ${d.status}`)
      if (d.labels?.length) bits.push(`labels: ${d.labels.slice(0, 6).join(', ')}`)
      if (d.excerpt) bits.push(d.excerpt)
      if (bits.length) lines.push(`  detail: ${bits.join(' | ')}`)
    }
    const h = history?.get(r.id)
    if (h) lines.push(`  change: ${h}`)
  }
  if (unknownStores.length) lines.push(``, `Skipped unknown stores: ${unknownStores.join(', ')}`)
  for (const e of errors) lines.push(``, `error [${e.store}]: ${e.error}`)
  return lines.join('\n')
}

// ---- 3b. bounded claimed-detail enrichment ----
//
// One live `show` per bead (status/labels via showRowJson, description
// excerpt via beadText), capped at CLAIMED_DETAIL_MAX_BEADS with
// concurrency CLAIMED_DETAIL_FANOUT. Never rebuilds the federated scan —
// callers pass claimedBeads() rows straight in.
export const CLAIMED_DETAIL_MAX_BEADS = 20
export const CLAIMED_DETAIL_FANOUT = 4
export const CLAIMED_EXCERPT_LEN = 240

export interface ClaimedDetail {
  status?: string
  labels: string[]
  excerpt: string
  closeReason?: string
}

export function excerptText(text: string, max = CLAIMED_EXCERPT_LEN): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, Math.max(1, max))
}

export async function attachClaimedDetail(
  rows: ClaimedRow[],
  maxBeads = CLAIMED_DETAIL_MAX_BEADS,
): Promise<Map<string, ClaimedDetail>> {
  const out = new Map<string, ClaimedDetail>()
  const capped = rows.slice(0, Math.max(1, Math.min(CLAIMED_DETAIL_MAX_BEADS, maxBeads)))
  await mapLimit(capped, CLAIMED_DETAIL_FANOUT, async (r) => {
    const [live, body] = await Promise.all([
      showRowJson(r.store, r.id),
      beadText(r.store, ['show', r.id]),
    ])
    // Skip the JSON echo of the header line: beadText show starts with the
    // title/id block, so excerpt from the body past the first line.
    const pastHeader = body.split('\n').slice(1).join('\n') || body
    const excerpt = excerptText(pastHeader)
    if (!live && !excerpt) return
    out.set(r.id, {
      status: live?.status ?? r.status,
      labels: live?.labels?.length ? live.labels : r.labels,
      excerpt,
      closeReason: live?.closeReason ?? r.closeReason,
    })
  })
  return out
}

// ---- 4. bounded reconstruction snapshot ----

export const SNAPSHOT_DEFAULT_DEPTH = 2
export const SNAPSHOT_MAX_DEPTH = 4
export const SNAPSHOT_DEFAULT_CAP = 60
export const SNAPSHOT_MAX_CAP = 200

export interface SnapshotNode extends RetrievalRow {
  depth: number
  via: string
}

export interface Snapshot {
  root: string
  alternatives?: string[]
  beads: SnapshotNode[]
  truncated: boolean
  error?: string
}

export interface NeighborSet {
  meta: RetrievalRow
  neighbors: { id: string; via: string }[]
}

export type NeighborFetcher = (id: string) => Promise<NeighborSet | null>

// Deterministic BFS: depth cap + bead cap, visited dedupe, stable order.
// Pure over the injected fetcher — unit-testable without stores.
export async function walkGraph(
  rootId: string,
  fetch: NeighborFetcher,
  maxDepth: number,
  maxBeads: number,
  prefetch?: (ids: string[]) => Promise<void>,
): Promise<{ nodes: SnapshotNode[]; truncated: boolean }> {
  const seen = new Set<string>([rootId])
  const nodes: SnapshotNode[] = []
  let truncated = false
  let frontier: { id: string; depth: number; via: string }[] = [{ id: rootId, depth: 0, via: 'root' }]
  while (frontier.length) {
    const next: { id: string; depth: number; via: string }[] = []
    // Batched fetchers load the whole level up front; their errors propagate
    // (unlike fetch() errors below) so the caller can fall back to the bd walk.
    if (prefetch) await prefetch(frontier.map((f) => f.id))
    for (const { id, depth, via } of frontier) {
      if (nodes.length >= maxBeads) {
        truncated = true
        return { nodes, truncated }
      }
      let set: NeighborSet | null = null
      try {
        set = await fetch(id)
      } catch {
        set = null
      }
      if (!set) continue
      nodes.push({ ...set.meta, depth, via })
      if (depth < maxDepth) {
        for (const n of set.neighbors) {
          if (seen.has(n.id)) continue
          seen.add(n.id)
          // Queue cap: nodes already emitted + nodes queued. The
          // nodes.length check at the top of the loop still enforces the
          // hard cap, so already-queued beads are visited while room lasts.
          // (Do NOT break the frontier loop here: a truncation flagged while
          // expanding one bead must not skip other queued beads under cap.)
          if (nodes.length + next.length >= maxBeads) {
            truncated = true
            break
          }
          next.push({ id: n.id, depth: depth + 1, via: n.via })
        }
      }
    }
    frontier = next
  }
  return { nodes, truncated }
}

async function showRow(store: string, id: string): Promise<RetrievalRow | null> {
  return showRowJson(store, id)
}

// Exported live re-read: single `show --json` per bead, used by detail
// enrichment to refresh status/labels without rebuilding the scan.
export async function showRowJson(store: string, id: string): Promise<RetrievalRow | null> {
  try {
    const out = await execStdout(store, ['show', id, '--json'], 12000)
    const d = JSON.parse(out || 'null')
    const row = (Array.isArray(d) ? d[0] : d) as Record<string, unknown> | null
    if (!row || typeof row !== 'object') return null
    const [parsed] = parseRetrievalRows(JSON.stringify([row]), store)
    return parsed ?? null
  } catch {
    return null
  }
}

async function depEdges(store: string, id: string, direction: 'down' | 'up'): Promise<{ id: string; via: string }[]> {
  try {
    const out = await execStdout(store, ['dep', 'list', id, `--direction=${direction}`, '--json'], 12000)
    const arr: unknown = JSON.parse(out || '[]')
    if (!Array.isArray(arr)) return []
    const out2: { id: string; via: string }[] = []
    for (const r of arr) {
      if (typeof r !== 'object' || r === null) continue
      const rec = r as Record<string, unknown>
      if (typeof rec.id !== 'string' || !rec.id || rec.id === id) continue
      out2.push({
        id: rec.id,
        via: typeof rec.dependency_type === 'string' && rec.dependency_type
          ? rec.dependency_type
          : direction === 'down' ? 'depends-on' : 'depended-on-by',
      })
    }
    return out2
  } catch {
    return []
  }
}

function mentionedIn(store: string, id: string, text: string): string[] {
  const out: string[] = []
  for (const link of extractLinks(text)) {
    if (!link.startsWith(`${BASE}/`)) continue
    for (const part of link.slice(BASE.length + 1).split(/[+/?&]/)) {
      const clean = part.trim()
      if (clean && clean !== id && storeFromId(clean) && !out.includes(clean)) out.push(clean)
    }
    if (out.length >= 20) break
  }
  return out
}

type Edge = { id: string; via: string }

// Edge assembly shared by the bd path and the SQL path, so neighbor order,
// dedupe and the 60-neighbor caps cannot drift between them.
async function assembleNeighbors(
  store: string,
  id: string,
  meta: RetrievalRow,
  down: Edge[],
  up: Edge[],
  childIds: string[],
  text: string,
  peers: (label: string, store: string) => Promise<string[]>,
): Promise<NeighborSet> {
  const neighbors: Edge[] = [...down, ...up]
  // Children: explicit --parent listing plus dotted-suffix dependents.
  for (const cid of childIds) if (cid !== id) neighbors.push({ id: cid, via: 'child' })
  for (const c of up) {
    if (c.via === 'parent-child' && c.id.startsWith(`${id}.`)) {
      neighbors.push({ id: c.id, via: 'child' })
    }
  }
  // Dotted suffix → parent edge (child → parent upward).
  const pm = id.match(/^(.+)\.\d+$/)
  if (pm && storeFromId(pm[1])) neighbors.push({ id: pm[1], via: 'parent' })
  // Same project: project: labels join beads across task/stories + own store.
  const projectLabels = meta.labels.filter((l) => l.startsWith('project:')).slice(0, 3)
  const searchStores = snapshotSearchStores(store)
  for (const label of projectLabels) {
    for (const s of searchStores) {
      for (const pid of await peers(label, s)) {
        if (pid !== id) neighbors.push({ id: pid, via: `label:${label}` })
      }
      if (neighbors.length >= 60) break
    }
    if (neighbors.length >= 60) break
  }
  for (const m of mentionedIn(store, id, text)) neighbors.push({ id: m, via: 'mentioned' })
  // Dedupe neighbor edges, keep first via.
  const seen = new Set<string>()
  const deduped = neighbors.filter((n) => (seen.has(n.id) ? false : (seen.add(n.id), true)))
  return { meta, neighbors: deduped.slice(0, 60) }
}

function snapshotSearchStores(store: string): string[] {
  return [...new Set([store, 'task', 'stories'])].filter((s) => STORES.includes(s)).slice(0, 3)
}

// Live neighbor fetcher: parent/child/dependency/mentioned/project edges.
// (bd-subprocess path; the SQL path is sqlNeighborFetcher below.)
export async function snapshotNeighbors(id: string): Promise<NeighborSet | null> {
  const store = storeFromId(id)
  if (!store) return null
  const [meta, down, up, text] = await Promise.all([
    showRow(store, id),
    depEdges(store, id, 'down'),
    depEdges(store, id, 'up'),
    beadText(store, ['show', id]).then((body) =>
      beadText(store, ['comments', id]).then((c) => (c ? `${body}\n\n${c}` : body)),
    ),
  ])
  if (!meta) return null
  const childIds: string[] = []
  try {
    const out = await execStdout(store, ['list', '--json', '--limit', '50', '--parent', id], 12000)
    for (const r of parseRetrievalRows(out, store)) childIds.push(r.id)
  } catch { /* children are best-effort */ }
  return assembleNeighbors(store, id, meta, down, up, childIds, text, async (label, s) => {
    const { rows } = await runListAsync(s, [label], [], { exclude: [], status: undefined, limit: 8, allStates: true })
    return rows.map((r) => r.id)
  })
}

const edgeOf = (e: SqlDepEdge, self: string, dir: 'down' | 'up'): Edge | null =>
  !e.id || e.id === self ? null : { id: e.id, via: e.type || (dir === 'down' ? 'depends-on' : 'depended-on-by') }

// SQL neighbor fetcher: `prefetch` loads a whole BFS level in a few
// statements (errors PROPAGATE so the caller can fall back to the bd walk —
// walkGraph swallows fetch() errors), `fetch` then answers from that cache.
export function sqlNeighborFetcher(): { fetch: NeighborFetcher; prefetch: (ids: string[]) => Promise<void> } {
  const cache = new Map<string, NeighborSet | null>()
  const peerCache = new Map<string, Map<string, BdRow[]>>()
  return {
    async prefetch(ids) {
      const refs = [...new Set(ids)]
        .filter((id) => !cache.has(id))
        .map((id) => ({ id, store: storeFromId(id) }))
      for (const r of refs) if (!r.store) cache.set(r.id, null)
      const todo = refs.filter((r): r is { id: string; store: string } => !!r.store)
      if (!todo.length) return
      const nodes = await loadGraphNodes(todo, 'retrieval_snapshot')
      // Peers: one statement per distinct project label across the level.
      const wanted = new Map<string, Set<string>>()
      for (const n of nodes.values()) {
        if (!n.meta) continue
        const labels = (n.meta.labels ?? []).filter((l) => l.startsWith('project:')).slice(0, 3)
        for (const l of labels) {
          const set = wanted.get(l) ?? new Set<string>()
          for (const s of snapshotSearchStores(n.store)) set.add(s)
          wanted.set(l, set)
        }
      }
      for (const [label, stores] of wanted) {
        const have = peerCache.get(label)
        const missing = [...stores].filter((s) => !have?.has(s))
        if (!missing.length) continue
        const got = (await loadLabelPeers([label], missing)).get(label)!
        peerCache.set(label, new Map([...(have ?? []), ...got]))
      }
      for (const n of nodes.values()) {
        if (!n.meta) {
          cache.set(n.id, null)
          continue
        }
        const [meta] = rowsFromSql([n.meta], n.store)
        const set = await assembleNeighbors(
          n.store,
          n.id,
          meta,
          n.down.map((e) => edgeOf(e, n.id, 'down')).filter((e): e is Edge => !!e),
          n.up.map((e) => edgeOf(e, n.id, 'up')).filter((e): e is Edge => !!e),
          n.children.map((c) => c.id),
          n.text,
          async (label, s) => (peerCache.get(label)?.get(s) ?? []).map((r) => r.id),
        )
        cache.set(n.id, set)
      }
    },
    async fetch(id) {
      if (!cache.has(id)) throw new Error(`sql snapshot: ${id} was not prefetched`)
      return cache.get(id) ?? null
    },
  }
}

export interface SnapshotOpts {
  depth?: number
  cap?: number
}

export async function reconstructSnapshot(input: string, opts: SnapshotOpts = {}): Promise<Snapshot> {
  const depth = Math.min(SNAPSHOT_MAX_DEPTH, Math.max(0, opts.depth ?? SNAPSHOT_DEFAULT_DEPTH))
  const cap = Math.min(SNAPSHOT_MAX_CAP, Math.max(1, opts.cap ?? SNAPSHOT_DEFAULT_CAP))
  const clean = input.trim()
  if (!clean) return { root: '', beads: [], truncated: false, error: 'Give a bead id or search phrase.' }
  let root = clean
  let alternatives: string[] | undefined
  if (!storeFromId(clean)) {
    // Search phrase in — top hit becomes the root.
    const { rows } = await federatedSearch(clean, { perStore: 5, limit: 5 })
    if (!rows.length) return { root: clean, beads: [], truncated: false, error: `No beads matched "${clean}" — nothing to reconstruct.` }
    root = rows[0].id
    alternatives = rows.slice(1).map((r) => r.id)
  } else {
    const store = storeFromId(clean)!
    const meta = await withSqlFallback(
      'retrieval_snapshot',
      async () => {
        // bd's `show` resolves a truncated root id by unique hash substring.
        let want = clean
        let row = (await sqlBeadsById([want])).get(want)
        if (!row) {
          want = (await sqlResolvePartialIds([{ store, id: clean }])).get(clean) ?? clean
          if (want !== clean) row = (await sqlBeadsById([want])).get(want)
        }
        return row ? (rowsFromSql([row], store)[0] ?? null) : null
      },
      () => showRow(store, clean),
    )
    if (!meta) return { root: clean, beads: [], truncated: false, error: `Bead not found: ${clean}` }
  }
  const { nodes, truncated } = await withSqlFallback(
    'retrieval_snapshot',
    () => {
      const nf = sqlNeighborFetcher()
      return walkGraph(root, nf.fetch, depth, cap, nf.prefetch)
    },
    () => walkGraph(root, snapshotNeighbors, depth, cap),
  )
  return { root, alternatives, beads: nodes, truncated }
}

export function formatSnapshot(snap: Snapshot, now: number = Date.now()): string {
  if (snap.error) return [`# reconstruction snapshot`, ``, snap.error].join('\n')
  const lines = [
    `# reconstruction snapshot — ${snap.root} (${snap.beads.length} beads${snap.truncated ? ', truncated at cap' : ''})`,
    `read at ${new Date(now).toISOString()} — each touch below is the store's last update (comments included), aged against this read`,
    ``,
  ]
  if (snap.alternatives?.length) lines.push(`Other matches for the phrase: ${snap.alternatives.join(', ')}`, ``)
  const byDepth = new Map<number, SnapshotNode[]>()
  for (const b of snap.beads) {
    const arr = byDepth.get(b.depth) ?? []
    arr.push(b)
    byDepth.set(b.depth, arr)
  }
  for (const d of [...byDepth.keys()].sort((a, b) => a - b)) {
    lines.push(`## depth ${d}`, ``)
    for (const b of byDepth.get(d)!) {
      lines.push(
        `- ${b.id} [${b.store}] — ${b.title}${b.status ? ` [${b.status}]` : ''}${b.updatedAt ? ` — ${renderStamp(b.updatedAt, now, 'touch')}` : ' — touch time unknown'} (via ${b.via})`,
      )
    }
    lines.push(``)
  }
  return lines.join('\n')
}
