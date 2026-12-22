// search_everywhere's two halves against a stand-in Infinitary group endpoint
// (spec items 3-5 and 8 of the approved search plan): rows, nothing, a hang,
// refusals and unreadable answers, plus a failing and a slow Beads half.
//
// The stand-in speaks the MCP Jungle group's JSON-RPC over HTTP with the
// Infinitary connector's answer shapes: tool names `infinitary__<tool>`, each
// answer a JSON text block (connector.ts), refusals as isError text, and an
// unavailable connector as JSON-RPC error -32001.
//
// Unit tests: FUNNEL_BASE=https://example.test bun test src/lib/search-everywhere.test.ts
import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  SearchInputError,
  formatSearchEverywhere,
  infinitaryUpstream,
  searchEverywhere,
  type BeadsSearch,
} from './search-everywhere'
import { RETRIEVAL_MAX_LIMIT, RETRIEVAL_MAX_PER_STORE, RETRIEVAL_MAX_STORES, type RetrievalRow, type StoreError } from './retrieval'

// ── Stand-in Infinitary group endpoint ─────────────────────────────────────

type Reply = { json: unknown } | { status: number; body: string } | { hang: true }

interface StandIn {
  url: string
  methods: string[]
  calls: { name: string; args: Record<string, unknown> }[]
}

const servers: Server[] = []
const hung: ServerResponse[] = []
afterEach(() => {
  for (const r of hung.splice(0)) r.destroy()
  for (const s of servers.splice(0)) s.close()
})

const ok = (id: unknown, result: unknown): Reply => ({ json: { jsonrpc: '2.0', id, result } })
const answer = (id: unknown, value: unknown): Reply => ok(id, { content: [{ type: 'text', text: JSON.stringify(value) }] })
const refusal = (id: unknown, words: string): Reply => ok(id, { isError: true, content: [{ type: 'text', text: words }] })

const THREE = ['infinitary__home', 'infinitary__tasks', 'infinitary__task', 'infinitary__cards', 'infinitary__card', 'infinitary__knowledge']

// Rows in the connector's own shapes: taskLine (key, title, status,
// closed_reason, activity), searchedCards (id, title, status, from, task,
// created, updated, version) and knowledge concepts (id, title, aliases).
const TASKS = {
  tasks: [
    { key: 'DOC-7', title: 'Write the deploy notes for the search door', status: 'active', activity: 'running' },
    { key: 'DOC-9', title: 'Search door wording review', status: 'open', activity: 'idle' },
    { key: 'DOC-3', title: 'First search door draft', status: 'done', closed_reason: 'merged' },
    { key: 'DOC-4', title: 'Old search door idea', status: 'dropped' },
  ],
}
const CARDS = {
  cards: [
    {
      id: 'card-5f1c2a90-search-door-plan',
      title: 'Plan for the search door',
      status: 'open',
      from: 'crewmate',
      task: 'DOC-7',
      created: '2026-12-21T18:00:00.000Z',
      updated: '2026-12-21T19:00:00.000Z',
      version: 'a1/b2',
    },
    {
      id: 'card-77d0e3b1-search-door-merged',
      title: 'Search door draft merged',
      status: 'closed',
      from: 'crewmate',
      task: 'DOC-3',
      created: '2026-12-20T08:00:00.000Z',
      ended: '2026-12-22T10:40:00.000Z',
      updated: '2026-12-22T10:40:00.000Z',
      version: 'c3/d4',
    },
  ],
}
const KNOWLEDGE = {
  concepts: [{ id: 'concept-search-door', title: 'Search door', aliases: ['search everywhere', 'find tool'], explanation: 'One question over every record.' }],
}

function rowsHandler(method: string, params: any, id: unknown): Reply {
  if (method === 'initialize') return ok(id, { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'mcpjungle', version: '0.4.7' } })
  if (method === 'tools/list') return ok(id, { tools: THREE.map((name) => ({ name, inputSchema: { type: 'object' } })) })
  if (method === 'tools/call') {
    if (params.name === 'infinitary__tasks') return answer(id, TASKS)
    if (params.name === 'infinitary__cards') return answer(id, CARDS)
    if (params.name === 'infinitary__knowledge') return answer(id, KNOWLEDGE)
  }
  return { status: 400, body: 'unexpected' }
}

async function standIn(handle: (method: string, params: any, id: unknown) => Reply = rowsHandler): Promise<StandIn> {
  const seen: StandIn = { url: '', methods: [], calls: [] }
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const msg = JSON.parse(raw)
    seen.methods.push(msg.method)
    if (msg.method === 'tools/call') seen.calls.push({ name: msg.params.name, args: msg.params.arguments })
    if (msg.id === undefined) {
      res.writeHead(202).end()
      return
    }
    const reply = handle(msg.method, msg.params ?? {}, msg.id)
    if ('hang' in reply) {
      hung.push(res)
      return
    }
    if ('json' in reply) {
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'stand-in-session' }).end(JSON.stringify(reply.json))
      return
    }
    res.writeHead(reply.status, { 'content-type': 'text/plain' }).end(reply.body)
  })
  servers.push(server)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  seen.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v0/groups/infinitary/mcp`
  return seen
}

const swap = (over: Partial<Record<string, (params: any, id: unknown) => Reply>>) =>
  (method: string, params: any, id: unknown): Reply => {
    const key = method === 'tools/call' ? `call:${params.name}` : method
    const f = over[key]
    return f ? f(params, id) : rowsHandler(method, params, id)
  }

// ── Beads half stand-in: rows as federatedSearch answers them ──────────────

const BEAD_ROWS: RetrievalRow[] = [
  { store: 'task', id: 'task-qgplz', title: 'Capability and version contract for the search door', status: 'closed', labels: ['bridge', 'mcp'], updatedAt: '2026-12-20T09:15:00Z' },
  { store: 'inbox', id: 'inbox-ne9t', title: 'Search door for Claude and Duet', status: 'open', labels: [], updatedAt: '2026-12-22T10:00:00Z' },
]

const THREE_STORES = ['task', 'inbox', 'brain']

type BeadsStandIn = BeadsSearch & { asked: { query: string; opts: Parameters<BeadsSearch>[1] }[]; registry: string[] }

// Answers as federatedSearch does: the whole registry when no store is named,
// else at most RETRIEVAL_MAX_STORES named stores; each store's rows up to
// perStore, joined store by store, the join cut at limit (at most
// RETRIEVAL_MAX_LIMIT).
function beads(rows: RetrievalRow[] = BEAD_ROWS, errors: StoreError[] = [], registry: string[] = THREE_STORES): BeadsStandIn {
  const asked: BeadsStandIn['asked'] = []
  const search: BeadsSearch = async (query, opts) => {
    asked.push({ query, opts })
    const stores = opts.stores?.length ? opts.stores.slice(0, RETRIEVAL_MAX_STORES) : registry
    const perStore = Math.min(RETRIEVAL_MAX_PER_STORE, Math.max(1, opts.perStore))
    const joined = stores.flatMap((store) => rows.filter((r) => r.store === store).slice(0, perStore))
    return {
      rows: joined.slice(0, Math.min(RETRIEVAL_MAX_LIMIT, Math.max(1, opts.limit))),
      errors: errors.filter((e) => stores.includes(e.store)),
      stores,
    }
  }
  return Object.assign(search, { asked, registry })
}

const NOW = Date.parse('2026-12-22T11:00:00.000Z')

async function run(
  input: Parameters<typeof searchEverywhere>[0],
  s: StandIn,
  b: BeadsSearch & { registry?: string[] } = beads(),
  timeoutMs?: number,
): Promise<string> {
  const beadsStores = b.registry ?? THREE_STORES
  return formatSearchEverywhere(await searchEverywhere(input, { beadsSearch: b, beadsStores, infinitaryUpstream: s.url, now: () => NOW, timeoutMs }))
}

const section = (text: string, name: 'Beads' | 'Infinitary'): string[] => {
  const lines = text.split('\n')
  const start = lines.findIndex((l) => l.startsWith(`## ${name}`))
  assert.ok(start >= 0, `no ${name} section in:\n${text}`)
  const end = lines.findIndex((l, i) => i > start && l.startsWith('## '))
  return lines.slice(start, end < 0 ? undefined : end).filter((l) => l !== '')
}

// ── Rows ───────────────────────────────────────────────────────────────────

describe('search_everywhere: both halves answer', () => {
  it('prints Beads and Infinitary sections in the retrieval_search row format, statuses mapped', async () => {
    const s = await standIn()
    const out = await run({ query: 'search door' }, s)
    assert.deepEqual(section(out, 'Beads'), [
      '## Beads (2 across 3 stores)',
      '- task-qgplz [task] — Capability and version contract for the search door [closed] (bridge, mcp) — touched 2026-12-20T09:15:00.000Z (2 days ago, touch time — not the action\'s own time)',
      '- inbox-ne9t [inbox] — Search door for Claude and Duet [open] — touched 2026-12-22T10:00:00.000Z (1 hour ago, touch time — not the action\'s own time)',
    ])
    assert.deepEqual(section(out, 'Infinitary'), [
      '## Infinitary (tasks 4, cards 2, knowledge 1)',
      '- DOC-7 [infinitary:task] — Write the deploy notes for the search door [in_progress] (active, running) — no time given',
      '- DOC-9 [infinitary:task] — Search door wording review [open] (open, idle) — no time given',
      '- DOC-3 [infinitary:task] — First search door draft [closed] (done, merged) — no time given',
      '- DOC-4 [infinitary:task] — Old search door idea [closed] (dropped) — no time given',
      '- card-5f1c2a90-search-door-plan [infinitary:card] — Plan for the search door [open] (crewmate, DOC-7) — at 2026-12-21T19:00:00.000Z (16 hours ago)',
      '- card-77d0e3b1-search-door-merged [infinitary:card] — Search door draft merged [closed] (crewmate, DOC-3) — at 2026-12-22T10:40:00.000Z (20 minutes ago)',
      '- concept-search-door [infinitary:knowledge] — Search door (search everywhere, find tool) — no time given',
    ])
  })

  it('asks tasks with search, cards with status plus title-or-body contains, and knowledge with query', async () => {
    const s = await standIn()
    await run({ query: 'search door' }, s)
    const byName = Object.fromEntries(s.calls.map((c) => [c.name, c.args]))
    assert.deepEqual(Object.keys(byName).sort(), ['infinitary__cards', 'infinitary__knowledge', 'infinitary__tasks'])
    assert.deepEqual(byName.infinitary__tasks, { search: 'search door' })
    assert.deepEqual(byName.infinitary__cards, {
      filter: { status: 'all', or: [{ title: { contains: 'search door' } }, { body: { contains: 'search door' } }] },
      limit: 10,
    })
    assert.deepEqual(byName.infinitary__knowledge, { query: 'search door' })
    assert.deepEqual(s.methods.slice(0, 3), ['initialize', 'notifications/initialized', 'tools/list'])
  })

  it('status closed narrows both halves and passes the cards filter its status', async () => {
    const s = await standIn()
    const b = beads()
    const out = await run({ query: 'search door', status: 'closed' }, s, b)
    assert.equal(b.asked[0].opts.status, 'closed')
    assert.equal((s.calls.find((c) => c.name === 'infinitary__cards')!.args.filter as { status: string }).status, 'closed')
    // The stand-in answers every card whatever the filter, so this proves the
    // bridge's own narrowing too.
    const inf = section(out, 'Infinitary')
    assert.equal(inf[0], '## Infinitary (tasks 2, cards 1, knowledge 1)')
    assert.ok(inf.some((l) => l.startsWith('- DOC-3 ')))
    assert.ok(inf.some((l) => l.startsWith('- DOC-4 ')))
    assert.ok(!inf.some((l) => l.startsWith('- DOC-7 ') || l.startsWith('- DOC-9 ')))
    assert.ok(inf.includes('note: knowledge entries carry no status, so status closed does not narrow them'))
  })

  it('updated_after reaches Beads as a bound and the cards filter as updated.after', async () => {
    const s = await standIn()
    const b = beads()
    const out = await run({ query: 'search door', updated_after: '2026-12-21' }, s, b)
    assert.equal(b.asked[0].opts.bounds?.updatedAfter?.flag, '2026-12-21T00:00:00Z')
    assert.deepEqual((s.calls.find((c) => c.name === 'infinitary__cards')!.args.filter as { updated: unknown }).updated, { after: '2026-12-21T00:00:00Z' })
    assert.ok(out.includes('note: tasks and knowledge carry no time, so updated_after narrows only cards'))
  })

  it('shares a small limit across kinds and says how many more matched', async () => {
    const s = await standIn()
    const out = await run({ query: 'search door', limit: 3 }, s)
    assert.deepEqual(section(out, 'Infinitary').filter((l) => l.startsWith('- ')).map((l) => l.split(' ')[1]), [
      'DOC-7',
      'card-5f1c2a90-search-door-plan',
      'concept-search-door',
    ])
    assert.ok(out.includes('note: 4 more Infinitary rows matched; raise limit (max 30) or narrow the words'))
  })

  // federatedSearch answers its rows store by store (all of task's, then
  // inbox's, then brain's), so a plain cut would show only the first store.
  it('shares the Beads section across stores and says how many more matched', async () => {
    const s = await standIn()
    const touched = '2026-12-21T16:00:00Z'
    const b = beads([
      { store: 'task', id: 'task-qgplz', title: 'Capability and version contract for the search door', status: 'closed', labels: [], updatedAt: touched },
      { store: 'task', id: 'task-lwckw', title: 'Search door start_session contract', status: 'closed', labels: [], updatedAt: touched },
      { store: 'task', id: 'task-hdiyo', title: 'Search door refresh hint', status: 'open', labels: [], updatedAt: touched },
      { store: 'task', id: 'task-dglgi2', title: 'Search door agent directory', status: 'open', labels: [], updatedAt: touched },
      { store: 'inbox', id: 'inbox-ne9t', title: 'Search door for Claude and Duet', status: 'open', labels: [], updatedAt: touched },
      { store: 'brain', id: 'brain-k3x9', title: 'Why the search door has its own endpoint', status: 'open', labels: [], updatedAt: touched },
    ])
    const out = await run({ query: 'search door', limit: 3 }, s, b)
    const beadsLines = section(out, 'Beads')
    assert.equal(beadsLines[0], '## Beads (3 across 3 stores)')
    assert.deepEqual(beadsLines.filter((l) => l.startsWith('- ')).map((l) => l.split(' ')[1]), ['task-qgplz', 'inbox-ne9t', 'brain-k3x9'])
    assert.ok(beadsLines.includes('note: 3 more beads matched; raise limit (max 30) or narrow the words'), beadsLines.join('\n'))
  })

  // Seven stores that each match more than a store reads: one federatedSearch
  // call over all of them fills its 100-row cut with the first five stores.
  it('every store reaches the Beads section, even past federatedSearch\'s 100-row cut', async () => {
    const s = await standIn()
    const registry = ['applications', 'assertions', 'brain', 'inbox', 'projects', 'stories', 'task']
    const rows = registry.flatMap((store) =>
      Array.from({ length: 25 }, (_, i): RetrievalRow => ({
        store,
        id: `${store}-sd${(i + 1).toString(36)}`,
        title: `Search door ${store} note ${i + 1}`,
        status: 'open',
        labels: [],
        updatedAt: '2026-12-21T16:00:00Z',
      })),
    )
    const out = await run({ query: 'search door' }, s, beads(rows, [], registry))
    const beadsLines = section(out, 'Beads')
    assert.equal(beadsLines[0], '## Beads (10 across 7 stores)')
    assert.deepEqual(beadsLines.filter((l) => l.startsWith('- ')).map((l) => l.split(' ')[1]), [
      'applications-sd1',
      'applications-sd2',
      'assertions-sd1',
      'assertions-sd2',
      'brain-sd1',
      'brain-sd2',
      'inbox-sd1',
      'projects-sd1',
      'stories-sd1',
      'task-sd1',
    ])
  })
})

// ── Empty ──────────────────────────────────────────────────────────────────

describe('search_everywhere: nothing matched', () => {
  it('prints zero counts and one line per empty section', async () => {
    const s = await standIn(swap({
      'call:infinitary__tasks': (_p, id) => answer(id, { tasks: [] }),
      'call:infinitary__cards': (_p, id) => answer(id, { cards: [], note: 'Only open cards were read, since the filter names no status; add "status": "closed" or "all" for ended ones.' }),
      'call:infinitary__knowledge': (_p, id) => answer(id, { concepts: [] }),
    }))
    const out = await run({ query: 'zebra crossing' }, s, beads([]))
    assert.deepEqual(section(out, 'Beads'), ['## Beads (0 across 3 stores)', 'No beads matched.'])
    assert.deepEqual(section(out, 'Infinitary'), ['## Infinitary (tasks 0, cards 0, knowledge 0)', 'No Infinitary tasks, cards or knowledge matched.'])
  })
})

// ── A half that fails, hangs, is refused or answers garbage ────────────────

describe('search_everywhere: one half fails, the other answers', () => {
  it('a hung Infinitary half gives up at 8 s and Beads still answers', { timeout: 15000 }, async () => {
    const s = await standIn(swap({ 'tools/list': () => ({ hang: true }) }))
    const started = Date.now()
    const out = await run({ query: 'search door' }, s)
    const took = Date.now() - started
    assert.ok(took >= 7900 && took < 9500, `took ${took} ms`)
    assert.equal(section(out, 'Beads')[0], '## Beads (2 across 3 stores)')
    assert.deepEqual(section(out, 'Infinitary'), ['## Infinitary — no answer: timed out after 8 s'])
  })

  it('a hung Beads half times out on its own deadline and Infinitary still answers', { timeout: 15000 }, async () => {
    const s = await standIn()
    const never: BeadsSearch = () => new Promise(() => {})
    const out = await run({ query: 'search door' }, s, never, 1000)
    assert.deepEqual(section(out, 'Beads'), ['## Beads — no answer: timed out after 1 s'])
    assert.equal(section(out, 'Infinitary')[0], '## Infinitary (tasks 4, cards 2, knowledge 1)')
  })

  it('a failing Beads half prints why and Infinitary still answers', async () => {
    const s = await standIn()
    const broken: BeadsSearch = async () => {
      throw new Error('store guard refused task: workspace resolves to brain')
    }
    const out = await run({ query: 'search door' }, s, broken)
    assert.deepEqual(section(out, 'Beads'), ['## Beads — no answer: failed: store guard refused task: workspace resolves to brain'])
    assert.equal(section(out, 'Infinitary')[0], '## Infinitary (tasks 4, cards 2, knowledge 1)')
  })

  // Read from a scratch bridge whose stores had no shared store host set up.
  const NO_HOST = 'missing shared store host config'

  it('every store failing is one line naming why, not "No beads matched."', async () => {
    const s = await standIn()
    const out = await run({ query: 'search door' }, s, beads([], ['task', 'inbox', 'brain'].map((store) => ({ store, error: NO_HOST }))))
    assert.deepEqual(section(out, 'Beads'), [`## Beads — no answer: every store failed (3): ${NO_HOST}`])
    assert.equal(section(out, 'Infinitary')[0], '## Infinitary (tasks 4, cards 2, knowledge 1)')
  })

  it('some stores failing keeps the rows that answered and names each failed store', async () => {
    const s = await standIn()
    const out = await run({ query: 'search door' }, s, beads([BEAD_ROWS[0]], ['inbox', 'brain'].map((store) => ({ store, error: NO_HOST }))))
    assert.deepEqual(section(out, 'Beads').slice(0, 1).concat(section(out, 'Beads').slice(2)), [
      '## Beads (1 across 3 stores)',
      `error [inbox]: ${NO_HOST}`,
      `error [brain]: ${NO_HOST}`,
    ])
  })

  it('an unavailable connector (-32001) is one refused line', async () => {
    const s = await standIn(swap({
      'tools/list': (_p, id) => ({ json: { jsonrpc: '2.0', id, error: { code: -32001, message: 'Infinitary is not running on this computer' } } }),
    }))
    const out = await run({ query: 'search door' }, s)
    assert.deepEqual(section(out, 'Infinitary'), ['## Infinitary — no answer: refused: Infinitary is not running on this computer (-32001)'])
    assert.equal(section(out, 'Beads')[0], '## Beads (2 across 3 stores)')
  })

  it('a gateway that refuses the bridge (HTTP 401) is one refused line', async () => {
    const s = await standIn(() => ({ status: 401, body: 'unauthorized' }))
    const out = await run({ query: 'search door' }, s)
    assert.deepEqual(section(out, 'Infinitary'), ['## Infinitary — no answer: refused: HTTP 401 unauthorized'])
  })

  it('one refused tool prints its reason and the other kinds still show', async () => {
    const s = await standIn(swap({
      'call:infinitary__cards': (_p, id) => refusal(id, 'This program may not read cards; the captain allows it in Settings, Integrations'),
    }))
    const inf = section(await run({ query: 'search door' }, s), 'Infinitary')
    assert.equal(inf[0], '## Infinitary (tasks 4, cards 0, knowledge 1)')
    assert.ok(inf.includes('cards: refused: This program may not read cards; the captain allows it in Settings, Integrations'), inf.join('\n'))
  })

  it('every tool refused alike is one line, not three', async () => {
    const words = 'Infinitary refuses programs it started'
    const s = await standIn(swap({
      'call:infinitary__tasks': (_p, id) => refusal(id, words),
      'call:infinitary__cards': (_p, id) => refusal(id, words),
      'call:infinitary__knowledge': (_p, id) => refusal(id, words),
    }))
    assert.deepEqual(section(await run({ query: 'search door' }, s), 'Infinitary'), [`## Infinitary — no answer: refused: ${words}`])
  })

  it('tool answers that are not JSON are one failed line', async () => {
    const garbage = (_p: unknown, id: unknown) => ok(id, { content: [{ type: 'text', text: '<html>502 Bad Gateway</html>' }] })
    const s = await standIn(swap({ 'call:infinitary__tasks': garbage, 'call:infinitary__cards': garbage, 'call:infinitary__knowledge': garbage }))
    assert.deepEqual(section(await run({ query: 'search door' }, s), 'Infinitary'), [
      '## Infinitary — no answer: failed: answer was not JSON: <html>502 Bad Gateway</html>',
    ])
  })

  it('an unreadable JSON-RPC envelope is one failed line', async () => {
    const s = await standIn(() => ({ status: 200, body: 'upstream connect error or disconnect/reset before headers' }))
    assert.deepEqual(section(await run({ query: 'search door' }, s), 'Infinitary'), [
      '## Infinitary — no answer: failed: unreadable answer to initialize: upstream connect error or disconnect/reset before headers',
    ])
  })

  it('a group without the Infinitary server says it is not listed', async () => {
    const s = await standIn(swap({ 'tools/list': (_p, id) => ok(id, { tools: [{ name: 'beads-bridge__whoami' }] }) }))
    assert.deepEqual(section(await run({ query: 'search door' }, s), 'Infinitary'), [
      '## Infinitary — no answer: not listed: the infinitary group lists none of infinitary__tasks, infinitary__cards or infinitary__knowledge',
    ])
  })
})

// ── The connector's own search tool (once the group lists one) ────────────

describe('search_everywhere: the connector search tool', () => {
  // The connector search answer's shape (rows, total, next, building): a
  // card's key is its task's key, and knowledge carries no key or project.
  const SEARCH_ROWS = {
    rows: [
      { kind: 'task', id: '3f9a2c10', key: 'DOC-7', title: 'Write the deploy notes for the search door', state: 'active', project: 'docs', when: Date.parse('2026-12-22T09:00:00Z'), where: 'title', snippet: 'Write the deploy notes for the search door' },
      { kind: 'card', id: 'card-5f1c2a90-search-door-plan', key: 'DOC-7', title: 'Plan for the search door', state: 'open', project: 'docs', when: Date.parse('2026-12-21T19:00:00Z'), where: 'title', snippet: 'Plan for the search door' },
      { kind: 'knowledge', id: 'concept-search-door', key: null, title: 'Search door', state: 'active', project: null, when: Date.parse('2026-12-01T12:00:00Z'), where: 'title', snippet: 'One question over every record.' },
    ],
    total: 3,
    next: null,
    building: false,
  }
  const withSearch = swap({
    'tools/list': (_p, id) => ok(id, { tools: [...THREE, 'infinitary__search'].map((name) => ({ name })) }),
    'call:infinitary__search': (_p, id) => answer(id, SEARCH_ROWS),
  })

  it('calls search instead of the three reads', async () => {
    const s = await standIn(withSearch)
    const out = await run({ query: 'search door' }, s)
    assert.deepEqual(s.calls, [{ name: 'infinitary__search', args: { words: 'search door', limit: 30 } }])
    assert.deepEqual(section(out, 'Infinitary'), [
      '## Infinitary (tasks 1, cards 1, knowledge 1)',
      '- DOC-7 [infinitary:task] — Write the deploy notes for the search door [in_progress] (active, docs) — at 2026-12-22T09:00:00.000Z (2 hours ago)',
      '- card-5f1c2a90-search-door-plan [infinitary:card] — Plan for the search door [open] (open, DOC-7, docs) — at 2026-12-21T19:00:00.000Z (16 hours ago)',
      '- concept-search-door [infinitary:knowledge] — Search door — at 2026-12-01T12:00:00.000Z (20 days ago)',
    ])
  })

  it('falls back to the three reads when search fails, and says so', async () => {
    const s = await standIn(swap({
      'tools/list': (_p, id) => ok(id, { tools: [...THREE, 'infinitary__search'].map((name) => ({ name })) }),
      'call:infinitary__search': (_p, id) => refusal(id, 'search index is rebuilding'),
    }))
    const inf = section(await run({ query: 'search door' }, s), 'Infinitary')
    assert.equal(inf[0], '## Infinitary (tasks 4, cards 2, knowledge 1)')
    assert.ok(inf.includes('note: infinitary__search refused: search index is rebuilding; read tasks, cards and knowledge instead'), inf.join('\n'))
  })

  it('reads tasks, cards and knowledge instead while the search index is still building', async () => {
    const s = await standIn(swap({
      'tools/list': (_p, id) => ok(id, { tools: [...THREE, 'infinitary__search'].map((name) => ({ name })) }),
      'call:infinitary__search': (_p, id) => answer(id, { rows: [], total: 0, next: null, building: true }),
    }))
    const inf = section(await run({ query: 'search door' }, s), 'Infinitary')
    assert.equal(inf[0], '## Infinitary (tasks 4, cards 2, knowledge 1)')
    assert.ok(
      inf.includes('note: infinitary__search answered while its index is still building, so rows may be missing; read tasks, cards and knowledge instead'),
      inf.join('\n'),
    )
  })
})

// ── Input and wiring ───────────────────────────────────────────────────────

describe('search_everywhere: input', () => {
  it('needs words and caps limit at 30', async () => {
    const s = await standIn()
    await assert.rejects(searchEverywhere({ query: '   ' }, { beadsSearch: beads(), infinitaryUpstream: s.url }), SearchInputError)
    const r = await searchEverywhere({ query: 'search door', limit: 500 }, { beadsSearch: beads(), infinitaryUpstream: s.url })
    assert.equal(r.limit, 30)
  })

  it('sections beads asks Infinitary nothing', async () => {
    const s = await standIn()
    const out = await run({ query: 'search door', sections: ['beads'] }, s)
    assert.deepEqual(s.methods, [])
    assert.deepEqual(section(out, 'Infinitary'), ['## Infinitary — not asked (sections named only beads)'])
  })

  it('refuses an Infinitary upstream off loopback', () => {
    const was = process.env.BRIDGE_SEARCH_INFINITARY_UPSTREAM
    try {
      process.env.BRIDGE_SEARCH_INFINITARY_UPSTREAM = 'http://gateway.example:8338/v0/groups/infinitary/mcp'
      assert.throws(() => infinitaryUpstream(), /must be 127\.0\.0\.1/)
      delete process.env.BRIDGE_SEARCH_INFINITARY_UPSTREAM
      assert.equal(infinitaryUpstream(), 'http://127.0.0.1:8338/v0/groups/infinitary/mcp')
    } finally {
      if (was === undefined) delete process.env.BRIDGE_SEARCH_INFINITARY_UPSTREAM
      else process.env.BRIDGE_SEARCH_INFINITARY_UPSTREAM = was
    }
  })

})
