// search_everywhere: one question, two answers side by side — Beads (every
// bead store, through the unchanged federatedSearch) and Infinitary (tasks,
// cards and knowledge, through the Infinitary connector's loopback MCP Jungle
// group). Served only on /search/mcp (src/routes/search.ts), never on /mcp:
// the chatgpt, grok and gemini groups include the beads-bridge server whole,
// so a tool on /mcp would reach them too.
//
// Each half runs under its own deadline and its own failure: a half that
// fails, times out or is refused prints one line naming why, and the other
// half still answers. The Infinitary half is plain JSON-RPC over HTTP (no MCP
// client package), the same hop infinitary-forward.ts makes.
import {
  federatedSearch,
  formatSearchRow,
  pickRetrievalStores,
  RETRIEVAL_MAX_LIMIT,
  RETRIEVAL_MAX_PER_STORE,
  RETRIEVAL_MAX_STORES,
  type RetrievalRow,
  type StoreError,
} from './retrieval'
import { parseDateBounds, QueryOrderError, type DateBounds } from './query-order'
import { INFINITARY_UPSTREAM, infinitaryServerName, parseRpc } from './infinitary-forward'

export const SEARCH_EVERYWHERE_TOOL = 'search_everywhere'
export const SEARCH_HALF_TIMEOUT_MS = 8000
export const SEARCH_DEFAULT_LIMIT = 10
export const SEARCH_MAX_LIMIT = 30
export const SEARCH_MAX_QUERY = 200
export type SearchStatus = 'open' | 'closed' | 'all'
export type SearchSection = 'beads' | 'infinitary'
export type InfinitaryKind = 'task' | 'card' | 'knowledge'
const KIND_LABEL: Record<InfinitaryKind, string> = { task: 'tasks', card: 'cards', knowledge: 'knowledge' }

export const SEARCH_EVERYWHERE_DESCRIPTION = [
  'Try this first for find, where did I and what do we know questions.',
  'One call searches Beads (every bead store) and Infinitary (tasks, cards and saved knowledge) at once and answers in two labeled sections, each in the retrieval_search row format.',
  'limit is rows per section (default 10, max 30). status open, closed or all (default all) keeps rows whose status is exactly that; Infinitary statuses read as Beads ones: running is in_progress, open or idle is open, done or dropped is closed.',
  'updated_after (RFC3339 UTC or YYYY-MM-DD as UTC midnight, exclusive) bounds beads and Infinitary cards; tasks and knowledge carry no time, so it does not narrow them.',
  'sections picks beads, infinitary or both (default both).',
  'Each half has its own 8-second limit: a half that fails, times out or is refused prints one line saying why, and the other half still answers.',
  'For one store, labels or paging use retrieval_search or query_store.',
].join(' ')

export interface SearchEverywhereInput {
  query: string
  limit?: number
  status?: SearchStatus
  updated_after?: string
  sections?: SearchSection[]
}

/** The Beads half's search, injectable for tests; production is federatedSearch. */
export type BeadsSearch = (query: string, opts: { stores: string[]; status?: string; perStore: number; limit: number; bounds?: DateBounds }) => Promise<{
  rows: RetrievalRow[]
  errors: StoreError[]
  stores: string[]
}>

export interface SearchDeps {
  beadsSearch?: BeadsSearch
  /** The bead stores the Beads half asks, in order; production is the bridge's store registry. */
  beadsStores?: string[]
  /** Loopback MCP Jungle group endpoint for the Infinitary connector. */
  infinitaryUpstream?: string
  timeoutMs?: number
  now?: () => number
}

type Half<T> = { ok: true; value: T } | { ok: false; why: string }

interface BeadsAnswer {
  rows: RetrievalRow[]
  errors: StoreError[]
  stores: string[]
  /** Rows that matched beyond the section's limit. */
  more: number
}

interface InfinitaryPart {
  kind: InfinitaryKind
  rows: RetrievalRow[]
  /** Set when this part did not answer; the other parts still print. */
  why?: string
}

interface InfinitaryAnswer {
  parts: InfinitaryPart[]
  notes: string[]
}

export interface SearchEverywhereResult {
  query: string
  limit: number
  status: SearchStatus
  updatedAfter?: string
  sections: SearchSection[]
  beads?: Half<BeadsAnswer>
  infinitary?: Half<InfinitaryAnswer>
  readAt: number
}

/** Thrown for bad input before either half runs. */
export class SearchInputError extends Error {}

/**
 * The Infinitary group endpoint. BRIDGE_SEARCH_INFINITARY_UPSTREAM moves it
 * to another loopback port (a scratch gateway for proof runs); it is held to
 * 127.0.0.1 because Jungle's group endpoints carry no auth of their own.
 */
export function infinitaryUpstream(): string {
  const u = process.env.BRIDGE_SEARCH_INFINITARY_UPSTREAM?.trim() || INFINITARY_UPSTREAM
  const host = new URL(u).hostname
  if (host !== '127.0.0.1') throw new Error(`search Infinitary upstream must be 127.0.0.1, got ${host}`)
  return u
}

// Infinitary task status (open, active, done, dropped) and activity
// (starting, running, idle, interrupted) read as one Beads status: work a
// crewmate is running is in_progress, anything else not closed is open.
export function taskStatus(status: unknown, activity: unknown): string {
  if (status === 'done' || status === 'dropped') return 'closed'
  if (activity === 'running' || activity === 'starting') return 'in_progress'
  return 'open'
}

// The connector's search tool (state open|active|done|dropped for tasks,
// open|closed for cards) carries no activity, so active work is in_progress.
export function searchRowStatus(state: unknown): string | undefined {
  if (state === 'done' || state === 'dropped' || state === 'closed') return 'closed'
  if (state === 'active' || state === 'running') return 'in_progress'
  if (state === 'open' || state === 'idle') return 'open'
  return undefined
}

const oneLine = (s: unknown, max = 200): string =>
  String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max)

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => oneLine(x, 60)) : []

function taskRow(t: Record<string, unknown>): RetrievalRow | null {
  const key = typeof t.key === 'string' ? t.key : undefined
  if (!key) return null
  return {
    store: 'infinitary:task',
    id: key,
    title: oneLine(t.title) || '(untitled)',
    status: taskStatus(t.status, t.activity),
    labels: [t.status, t.activity, t.closed_reason].filter((x): x is string => typeof x === 'string' && x !== ''),
  }
}

function cardRow(c: Record<string, unknown>): RetrievalRow | null {
  const id = typeof c.id === 'string' ? c.id : undefined
  if (!id) return null
  return {
    store: 'infinitary:card',
    id,
    title: oneLine(c.title) || '(untitled)',
    status: c.status === 'closed' ? 'closed' : c.status === 'open' ? 'open' : undefined,
    labels: [c.from, c.task].filter((x): x is string => typeof x === 'string' && x !== ''),
    updatedAt: typeof c.updated === 'string' ? c.updated : undefined,
  }
}

function knowledgeRow(k: Record<string, unknown>): RetrievalRow | null {
  const id = typeof k.id === 'string' ? k.id : undefined
  if (!id) return null
  return {
    store: 'infinitary:knowledge',
    id,
    title: oneLine(k.title ?? k.name) || '(untitled)',
    labels: strings(k.aliases),
  }
}

// One row of the connector's search answer (rows of kind, id, key, title,
// state, project, when, where, snippet). key is a task's key, and a card
// carries its task's key, so only a task row is named by key; a card row is
// named by its own id and lists its task's key as a label, as the cards read
// does.
function searchToolRow(r: Record<string, unknown>): { kind: InfinitaryKind; row: RetrievalRow } | null {
  const kind = r.kind === 'task' || r.kind === 'card' || r.kind === 'knowledge' ? r.kind : null
  const key = typeof r.key === 'string' && r.key ? r.key : undefined
  const ownId = typeof r.id === 'string' && r.id ? r.id : undefined
  const id = kind === 'task' ? key ?? ownId : ownId
  if (!kind || !id) return null
  // when: milliseconds since the epoch, or null.
  const when = typeof r.when === 'number' && Number.isFinite(r.when) ? new Date(r.when).toISOString() : undefined
  return {
    kind,
    row: {
      store: `infinitary:${kind}`,
      id,
      title: oneLine(r.title) || '(untitled)',
      status: kind === 'knowledge' ? undefined : searchRowStatus(r.state),
      labels: [kind === 'knowledge' ? undefined : r.state, kind === 'card' ? key : undefined, r.project].filter(
        (x): x is string => typeof x === 'string' && x !== '',
      ),
      updatedAt: when,
    },
  }
}

// ---- JSON-RPC over the loopback group endpoint ----

// An error whose message is already the one line a section prints, such as
// "refused: <the connector's words>".
class Reason extends Error {}

interface RpcClient {
  call(method: string, params: unknown): Promise<Record<string, unknown>>
}

async function openRpc(upstream: string, signal: AbortSignal): Promise<RpcClient> {
  let session: string | undefined
  let nextId = 1
  const post = async (method: string, params: unknown, notify = false): Promise<Record<string, unknown> | undefined> => {
    const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
    if (session) headers['mcp-session-id'] = session
    const id = notify ? undefined : nextId++
    const res = await fetch(upstream, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', ...(id !== undefined ? { id } : {}), method, params }),
      signal,
    })
    const text = await res.text()
    session = res.headers.get('mcp-session-id') ?? session
    if (res.status === 401 || res.status === 403) throw new Reason(`refused: HTTP ${res.status} ${oneLine(text, 160)}`)
    if (!res.ok) throw new Error(`HTTP ${res.status} ${oneLine(text, 160)}`)
    if (notify) return undefined
    let msg: Record<string, unknown>
    try {
      msg = parseRpc(text)
    } catch {
      throw new Error(`unreadable answer to ${method}: ${oneLine(text, 120) || '(empty)'}`)
    }
    if (msg.error) {
      const e = msg.error as { code?: unknown; message?: unknown }
      throw new Reason(`refused: ${oneLine(e.message ?? JSON.stringify(msg.error), 200)}${typeof e.code === 'number' ? ` (${e.code})` : ''}`)
    }
    return msg
  }
  const init = await post('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'beads-bridge-search', version: '1' },
  })
  if (!init?.result) throw new Error('initialize answered no result')
  await post('notifications/initialized', {}, true)
  return { call: async (method, params) => (await post(method, params)) as Record<string, unknown> }
}

/** One tools/call; answers the parsed JSON value of its text content. */
async function callTool(client: RpcClient, name: string, args: Record<string, unknown>): Promise<unknown> {
  const msg = await client.call('tools/call', { name, arguments: args })
  const result = msg.result as { content?: Array<{ type?: string; text?: string }>; isError?: boolean } | undefined
  const text = (result?.content ?? []).filter((c) => c.type === 'text' && typeof c.text === 'string').map((c) => c.text).join('\n')
  if (result?.isError) throw new Reason(`refused: ${oneLine(text, 200) || '(no words)'}`)
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`answer was not JSON: ${oneLine(text, 120) || '(empty)'}`)
  }
}

const whyOf = (e: unknown): string => {
  if (e instanceof Reason) return e.message
  const m = e instanceof Error ? e.message : String(e)
  return `failed: ${oneLine(m, 200)}`
}

// Rows the section shows, shared fairly: one from each kind in turn until the
// limit, so many matching tasks never crowd out the one matching card.
export function fairShare(lists: RetrievalRow[][], limit: number): RetrievalRow[][] {
  const out = lists.map(() => [] as RetrievalRow[])
  const at = lists.map(() => 0)
  let taken = 0
  while (taken < limit) {
    let moved = false
    for (let k = 0; k < lists.length && taken < limit; k++) {
      if (at[k] < lists[k].length) {
        out[k].push(lists[k][at[k]++])
        taken++
        moved = true
      }
    }
    if (!moved) break
  }
  return out
}

interface InfinitaryQuery {
  query: string
  limit: number
  status: SearchStatus
  bounds: DateBounds
}

const keepStatus = (status: SearchStatus) => (r: RetrievalRow): boolean => status === 'all' || r.status === status

async function viaThreeTools(client: RpcClient, q: InfinitaryQuery, listed: Set<string>, notes: string[]): Promise<InfinitaryPart[]> {
  const server = infinitaryServerName()
  const cardFilter: Record<string, unknown> = {
    status: q.status,
    or: [{ title: { contains: q.query } }, { body: { contains: q.query } }],
  }
  if (q.bounds.updatedAfter) cardFilter.updated = { after: q.bounds.updatedAfter.flag }
  const asks: Array<{ kind: InfinitaryKind; tool: string; args: Record<string, unknown>; rows: (v: unknown) => RetrievalRow[] }> = [
    {
      kind: 'task',
      tool: 'tasks',
      args: { search: q.query },
      rows: (v) => ((v as { tasks?: unknown[] })?.tasks ?? []).map((t) => taskRow(t as Record<string, unknown>)).filter((r): r is RetrievalRow => !!r),
    },
    {
      kind: 'card',
      tool: 'cards',
      args: { filter: cardFilter, limit: q.limit },
      rows: (v) => ((v as { cards?: unknown[] })?.cards ?? []).map((c) => cardRow(c as Record<string, unknown>)).filter((r): r is RetrievalRow => !!r),
    },
    {
      kind: 'knowledge',
      tool: 'knowledge',
      args: { query: q.query },
      rows: (v) => ((v as { concepts?: unknown[] })?.concepts ?? []).map((k) => knowledgeRow(k as Record<string, unknown>)).filter((r): r is RetrievalRow => !!r),
    },
  ]
  if (asks.every((a) => !listed.has(`${server}__${a.tool}`))) {
    throw new Reason(`not listed: the infinitary group lists none of ${server}__tasks, ${server}__cards or ${server}__knowledge`)
  }
  if (q.status !== 'all') notes.push(`knowledge entries carry no status, so status ${q.status} does not narrow them`)
  if (q.bounds.updatedAfter) notes.push('tasks and knowledge carry no time, so updated_after narrows only cards')
  return Promise.all(asks.map(async (a): Promise<InfinitaryPart> => {
    const name = `${server}__${a.tool}`
    if (!listed.has(name)) return { kind: a.kind, rows: [], why: `not listed: the ${server} server's ${a.tool} tool is not in the infinitary group` }
    try {
      const rows = a.rows(await callTool(client, name, a.args))
      return { kind: a.kind, rows: a.kind === 'knowledge' ? rows : rows.filter(keepStatus(q.status)) }
    } catch (e) {
      return { kind: a.kind, rows: [], why: whyOf(e) }
    }
  }))
}

// The connector's search sends only words and limit; status and
// updated_after are applied here, to the rows it answers, so they narrow
// exactly what the three plain reads narrow.
async function viaSearchTool(client: RpcClient, name: string, q: InfinitaryQuery, notes: string[]): Promise<InfinitaryPart[]> {
  const v = (await callTool(client, name, { words: q.query, limit: Math.min(50, q.limit * 3) })) as { rows?: unknown[]; building?: unknown }
  // A still-building index may leave out rows it has not reached, which would
  // read as nothing matched; the three plain reads do not depend on it.
  if (v?.building === true) throw new Reason('answered while its index is still building, so rows may be missing')
  const parts: Record<InfinitaryKind, RetrievalRow[]> = { task: [], card: [], knowledge: [] }
  for (const raw of v?.rows ?? []) {
    const got = searchToolRow(raw as Record<string, unknown>)
    if (got) parts[got.kind].push(got.row)
  }
  const after = q.bounds.updatedAfter ? Date.parse(q.bounds.updatedAfter.flag) : undefined
  if (after !== undefined) {
    parts.card = parts.card.filter((r) => r.updatedAt !== undefined && Date.parse(r.updatedAt) > after)
    notes.push('updated_after narrows only cards')
  }
  if (q.status !== 'all') notes.push(`knowledge entries carry no status, so status ${q.status} does not narrow them`)
  return (['task', 'card', 'knowledge'] as const).map((kind) => ({
    kind,
    rows: kind === 'knowledge' ? parts[kind] : parts[kind].filter(keepStatus(q.status)),
  }))
}

async function infinitaryHalf(q: InfinitaryQuery, upstream: string, signal: AbortSignal): Promise<InfinitaryAnswer> {
  const client = await openRpc(upstream, signal)
  const listedMsg = await client.call('tools/list', {})
  const tools = ((listedMsg.result as { tools?: Array<{ name?: unknown }> } | undefined)?.tools ?? [])
  const listed = new Set(tools.map((t) => t.name).filter((n): n is string => typeof n === 'string'))
  const notes: string[] = []
  // When the connector serves its own search, one call answers all three
  // kinds; if it fails, the three plain reads still answer.
  const searchName = `${infinitaryServerName()}__search`
  let parts: InfinitaryPart[] | undefined
  if (listed.has(searchName)) {
    try {
      parts = await viaSearchTool(client, searchName, q, notes)
    } catch (e) {
      notes.push(`${searchName} ${whyOf(e)}; read tasks, cards and knowledge instead`)
    }
  }
  if (!parts) parts = await viaThreeTools(client, q, listed, notes)
  // Every part failed: the section has nothing to show, so it prints one line.
  if (parts.every((p) => p.why)) {
    const whys = [...new Set(parts.map((p) => p.why))]
    throw new Reason(whys.length === 1 ? whys[0]! : parts.map((p) => `${KIND_LABEL[p.kind]} ${p.why}`).join('; '))
  }
  const kept = fairShare(parts.map((p) => p.rows), q.limit)
  const cut = parts.reduce((n, p, i) => n + p.rows.length - kept[i].length, 0)
  if (cut > 0) notes.push(`${cut} more Infinitary rows matched; raise limit (max ${SEARCH_MAX_LIMIT}) or narrow the words`)
  return { parts: parts.map((p, i) => ({ ...p, rows: kept[i] })), notes }
}

// federatedSearch joins its rows store by store and cuts the join at
// RETRIEVAL_MAX_LIMIT, so one call over every store lets the first stores fill
// the cut and the later ones never reach the section. The stores are asked in
// groups, all at once, each small enough that every store's whole read fits
// under that cut and within the RETRIEVAL_MAX_STORES named stores
// federatedSearch keeps; the section then shares its limit across stores in
// turn. Each store reads twice the section's limit (at most
// RETRIEVAL_MAX_PER_STORE), so one store can fill the section and the note
// can still count rows left out.
async function beadsHalf(search: BeadsSearch, q: InfinitaryQuery, registry: string[]): Promise<BeadsAnswer> {
  const perStore = Math.min(RETRIEVAL_MAX_PER_STORE, 2 * q.limit)
  const size = Math.min(RETRIEVAL_MAX_STORES, Math.floor(RETRIEVAL_MAX_LIMIT / perStore))
  const groups: string[][] = []
  for (let i = 0; i < registry.length; i += size) groups.push(registry.slice(i, i + size))
  const answers = await Promise.all(
    groups.map((stores) =>
      search(q.query, {
        stores,
        status: q.status === 'all' ? undefined : q.status,
        perStore,
        limit: RETRIEVAL_MAX_LIMIT,
        bounds: q.bounds,
      }),
    ),
  )
  const rows = answers.flatMap((a) => a.rows)
  const errors = answers.flatMap((a) => a.errors)
  const stores = answers.flatMap((a) => a.stores)
  // Every store failed: no row could have matched, so the section prints one
  // line naming why instead of "No beads matched." over a list of errors.
  if (stores.length && !rows.length && stores.every((s) => errors.some((e) => e.store === s))) {
    const whys = [...new Set(errors.map((e) => oneLine(e.error, 160)))]
    const shown = whys.slice(0, 3).join('; ') + (whys.length > 3 ? `; and ${whys.length - 3} more` : '')
    throw new Reason(`every store failed (${stores.length}): ${shown}`)
  }
  const byStore = new Map<string, RetrievalRow[]>()
  for (const r of rows) byStore.set(r.store, [...(byStore.get(r.store) ?? []), r])
  const kept = fairShare([...byStore.values()], q.limit).flat()
  return { rows: kept, errors, stores, more: rows.length - kept.length }
}

const defaultBeadsSearch: BeadsSearch = (query, opts) => federatedSearch(query, opts)

// A half's own deadline. The abort reaches the Infinitary fetches; the Beads
// half's store reads carry their own timeouts and finish in the background,
// their answer dropped.
async function within<T>(ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<Half<T>> {
  const ctl = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = Symbol('late')
  const deadline = new Promise<typeof late>((resolve) => {
    timer = setTimeout(() => {
      ctl.abort()
      resolve(late)
    }, ms)
  })
  try {
    const out = await Promise.race([work(ctl.signal), deadline])
    if (out === late) return { ok: false, why: `timed out after ${Math.round(ms / 1000)} s` }
    return { ok: true, value: out as T }
  } catch (e) {
    if (ctl.signal.aborted) return { ok: false, why: `timed out after ${Math.round(ms / 1000)} s` }
    return { ok: false, why: whyOf(e) }
  } finally {
    clearTimeout(timer)
  }
}

export async function searchEverywhere(input: SearchEverywhereInput, deps: SearchDeps = {}): Promise<SearchEverywhereResult> {
  const query = input.query?.trim() ?? ''
  if (!query) throw new SearchInputError('query is required: name the words to look for')
  if (query.length > SEARCH_MAX_QUERY) throw new SearchInputError(`query is at most ${SEARCH_MAX_QUERY} characters`)
  const limit = Math.min(SEARCH_MAX_LIMIT, Math.max(1, Math.floor(input.limit ?? SEARCH_DEFAULT_LIMIT)))
  const status: SearchStatus = input.status ?? 'all'
  let bounds: DateBounds
  try {
    bounds = parseDateBounds({ updatedAfter: input.updated_after })
  } catch (e) {
    throw new SearchInputError(e instanceof QueryOrderError ? e.message : String(e))
  }
  const sections: SearchSection[] = input.sections?.length ? [...new Set(input.sections)] : ['beads', 'infinitary']
  const ms = deps.timeoutMs ?? SEARCH_HALF_TIMEOUT_MS
  const q: InfinitaryQuery = { query, limit, status, bounds }
  const [beads, infinitary] = await Promise.all([
    sections.includes('beads')
      ? within(ms, () => beadsHalf(deps.beadsSearch ?? defaultBeadsSearch, q, deps.beadsStores ?? pickRetrievalStores().stores))
      : undefined,
    sections.includes('infinitary')
      ? within(ms, (signal) => infinitaryHalf(q, deps.infinitaryUpstream ?? infinitaryUpstream(), signal))
      : undefined,
  ])
  return {
    query,
    limit,
    status,
    updatedAfter: bounds.updatedAfter?.flag,
    sections,
    beads,
    infinitary,
    readAt: deps.now?.() ?? Date.now(),
  }
}

export function formatSearchEverywhere(r: SearchEverywhereResult): string {
  const now = r.readAt
  const filters = [r.status !== 'all' ? `status ${r.status}` : '', r.updatedAfter ? `updated after ${r.updatedAfter}` : '']
    .filter(Boolean)
    .join(', ')
  const lines = [
    `# search everywhere — "${r.query}"`,
    `read at ${new Date(now).toISOString()} — every age below is relative to this read; up to ${r.limit} rows per section${filters ? `; ${filters}` : ''}`,
    ``,
  ]

  if (!r.beads) {
    lines.push(`## Beads — not asked (sections named only infinitary)`)
  } else if (!r.beads.ok) {
    lines.push(`## Beads — no answer: ${r.beads.why}`)
  } else {
    const b = r.beads.value
    lines.push(`## Beads (${b.rows.length} across ${b.stores.length} stores)`)
    if (!b.rows.length) lines.push(`No beads matched.`)
    for (const row of b.rows) lines.push(formatSearchRow(row, now))
    for (const e of b.errors) lines.push(`error [${e.store}]: ${oneLine(e.error)}`)
    if (b.more > 0) lines.push(`note: ${b.more} more beads matched; raise limit (max ${SEARCH_MAX_LIMIT}) or narrow the words`)
  }
  lines.push(``)

  if (!r.infinitary) {
    lines.push(`## Infinitary — not asked (sections named only beads)`)
  } else if (!r.infinitary.ok) {
    lines.push(`## Infinitary — no answer: ${r.infinitary.why}`)
  } else {
    const { parts, notes } = r.infinitary.value
    const count = (k: InfinitaryKind) => parts.find((p) => p.kind === k)?.rows.length ?? 0
    lines.push(`## Infinitary (tasks ${count('task')}, cards ${count('card')}, knowledge ${count('knowledge')})`)
    if (parts.every((p) => !p.rows.length)) lines.push(`No Infinitary tasks, cards or knowledge matched.`)
    for (const p of parts) for (const row of p.rows) lines.push(formatSearchRow(row, now, 'source'))
    for (const p of parts) if (p.why) lines.push(`${KIND_LABEL[p.kind]}: ${p.why}`)
    for (const n of notes) lines.push(`note: ${n}`)
  }
  return lines.join('\n')
}
