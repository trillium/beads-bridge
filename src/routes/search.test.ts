// /search/mcp: the bridge's second endpoint serves search_everywhere behind
// the same two gates as /mcp (spec item 6 of the approved search plan), and
// /mcp itself never lists it — the chatgpt, grok and gemini gateway groups
// include /mcp whole.
//
// Unit tests: FUNNEL_BASE=https://example.test bun test src/routes/search.test.ts
import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import express from 'express'
import { BASE, toolKey } from '../config'
import { audienceResources, mcpResource, mintTokenPair, normalizeResource, searchResource } from '../lib/oauth'
import { recentEvents, resetActivity } from '../lib/activity'
import { mcpRouter } from './mcp'
import { oauthRouter } from './oauth'
import { SEARCH_PATH, searchRouter } from './search'

beforeEach(() => {
  process.env.OAUTH_STORE_PATH = join(mkdtempSync(join(tmpdir(), 'search-auth-test-')), 'store.json')
  process.env.MCP_TELEMETRY_DIR = mkdtempSync(join(tmpdir(), 'search-auth-tel-'))
})

const closers: Server[] = []
afterEach(() => {
  for (const s of closers.splice(0)) s.close()
})

async function listen(handler: Parameters<typeof createServer>[1]): Promise<string> {
  const server = createServer(handler)
  closers.push(server)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

async function bridge(): Promise<string> {
  const app = express()
  app.use(express.json({ limit: '2mb' }))
  app.use(oauthRouter)
  app.use(searchRouter)
  app.use(mcpRouter)
  return listen(app)
}

async function rpc(url: string, body: unknown, headers: Record<string, string> = {}, sessionId?: string): Promise<{ status: number; headers: Headers; json: any }> {
  const h: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }
  if (sessionId) h['mcp-session-id'] = sessionId
  const res = await fetch(url, { method: 'POST', headers: h, body: JSON.stringify(body) })
  const text = await res.text()
  let json: any = null
  if ((res.headers.get('content-type') ?? '').includes('application/json')) {
    try {
      json = JSON.parse(text)
    } catch {
      json = null
    }
  } else {
    const line = text.split('\n').find((l) => l.startsWith('data:'))
    json = line ? JSON.parse(line.slice(5).trim()) : null
  }
  return { status: res.status, headers: res.headers, json }
}

const INIT = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'search-test', version: '0' } } }
const LIST = { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }
const bearer = (t: string) => ({ authorization: `Bearer ${t}` })
const FORWARDED = { 'x-forwarded-for': '203.0.113.7', 'x-forwarded-proto': 'https' }

async function tools(url: string, headers: Record<string, string>): Promise<Array<{ name: string; description?: string }>> {
  const init = await rpc(url, INIT, headers)
  assert.equal(init.status, 200, `initialize at ${url}: ${JSON.stringify(init.json)?.slice(0, 200)}`)
  const listed = await rpc(url, LIST, headers, init.headers.get('mcp-session-id') ?? undefined)
  assert.equal(listed.status, 200)
  return listed.json.result.tools
}

describe('/search/mcp gates', () => {
  it('refuses anonymous and garbage callers with a challenge naming its own metadata', async () => {
    const base = await bridge()
    for (const headers of [{}, bearer('bb_at_nope')]) {
      const r = await rpc(`${base}${SEARCH_PATH}`, LIST, headers)
      assert.equal(r.status, 401)
      assert.match(r.headers.get('www-authenticate') ?? '', /oauth-protected-resource\/search\/mcp/)
    }
  })

  it('serves its own discovery metadata, so a client can sign in for it', async () => {
    const base = await bridge()
    const res = await fetch(`${base}/.well-known/oauth-protected-resource/search/mcp`)
    assert.equal(res.status, 200)
    assert.equal(((await res.json()) as { resource?: string }).resource, `${BASE}/search/mcp`)
    assert.equal((await fetch(`${base}/.well-known/oauth-authorization-server/search/mcp`)).status, 200)
    // The OAuth server grants it as an audience (authorize and token both
    // read normalizeResource), or a client could never get a token for it.
    assert.equal(normalizeResource(BASE, `${BASE}/search/mcp`), `${BASE}/search/mcp`)
  })

  it('refuses a token minted for every other audience', async () => {
    const base = await bridge()
    const others = audienceResources(BASE).filter((r) => r !== searchResource(BASE))
    assert.ok(others.includes(mcpResource(BASE)) && others.length >= 10, others.join(' '))
    for (const resource of others) {
      const pair = mintTokenPair('search-vs-other', ['mcp'], resource)
      const r = await rpc(`${base}${SEARCH_PATH}`, INIT, bearer(pair.accessToken))
      assert.equal(r.status, 401, `a ${resource} token must not open /search/mcp`)
    }
  })

  it('refuses the service key when the request carries forwarding headers', async () => {
    const base = await bridge()
    const r = await rpc(`${base}${SEARCH_PATH}`, INIT, { ...bearer(toolKey), ...FORWARDED })
    assert.equal(r.status, 401)
  })

  it('logs the jungle-bearer-mismatch marker for a rejected loopback bearer, as /mcp does', async () => {
    const base = await bridge()
    const logged: string[] = []
    const log = console.log
    console.log = (...a: unknown[]) => void logged.push(a.join(' '))
    try {
      // A key from before a rotation, sent by the gateway on loopback.
      assert.equal((await rpc(`${base}${SEARCH_PATH}`, INIT, bearer('bk_before_rotation'))).status, 401)
      // The same bearer forwarded from outside is not the gateway: no marker.
      assert.equal((await rpc(`${base}${SEARCH_PATH}`, INIT, { ...bearer('bk_before_rotation'), ...FORWARDED })).status, 401)
    } finally {
      console.log = log
    }
    const marks = logged.filter((l) => l.includes('jungle-bearer-mismatch'))
    assert.equal(marks.length, 1, logged.join('\n'))
    assert.match(marks[0], /jungle-bearer-mismatch 401 POST \/search\/mcp — .*ops\/jungle-register-bearer\.sh/)
  })

  it('a search token never opens /mcp', async () => {
    const base = await bridge()
    const pair = mintTokenPair('search-only', ['mcp'], searchResource(BASE))
    assert.equal((await rpc(`${base}/mcp`, INIT, bearer(pair.accessToken))).status, 401)
  })

  it('the loopback service key and its own audience list exactly search_everywhere, with try-it-first guidance', async () => {
    const base = await bridge()
    const own = mintTokenPair('search-client', ['mcp'], searchResource(BASE))
    for (const headers of [bearer(toolKey), bearer(own.accessToken)]) {
      const listed = await tools(`${base}${SEARCH_PATH}`, headers)
      assert.deepEqual(listed.map((t) => t.name), ['search_everywhere'])
      assert.match(listed[0].description ?? '', /^Try this first for find, where did I and what do we know questions\./)
    }
  })
})

describe('/mcp never lists search_everywhere', () => {
  it('is absent from the main endpoint the chatgpt, grok and gemini groups include whole', async () => {
    const base = await bridge()
    const pair = mintTokenPair('mcp-client', ['mcp'], mcpResource(BASE))
    const names = (await tools(`${base}/mcp`, bearer(pair.accessToken))).map((t) => t.name)
    assert.ok(names.includes('retrieval_search'), 'the /mcp list was read')
    assert.ok(!names.some((n) => n === 'search_everywhere' || n.endsWith('__search_everywhere')), names.join(', '))
  })
})

describe('/search/mcp answers a call', () => {
  it('runs search_everywhere through the gateway service key', { timeout: 15000 }, async () => {
    // A stand-in Infinitary group that answers nothing matched.
    const inf = await listen(async (req, res) => {
      let raw = ''
      for await (const c of req) raw += c
      const msg = JSON.parse(raw)
      if (msg.id === undefined) return void res.writeHead(202).end()
      const result =
        msg.method === 'initialize' ? { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'mcpjungle', version: '0.4.7' } }
        : msg.method === 'tools/list' ? { tools: ['infinitary__tasks', 'infinitary__cards', 'infinitary__knowledge'].map((name) => ({ name })) }
        : { content: [{ type: 'text', text: JSON.stringify(msg.params.name === 'infinitary__tasks' ? { tasks: [] } : msg.params.name === 'infinitary__cards' ? { cards: [] } : { concepts: [] }) }] }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }))
    })
    const was = process.env.BRIDGE_SEARCH_INFINITARY_UPSTREAM
    process.env.BRIDGE_SEARCH_INFINITARY_UPSTREAM = `${inf}/v0/groups/infinitary/mcp`
    try {
      const base = await bridge()
      const url = `${base}${SEARCH_PATH}`
      resetActivity()
      const init = await rpc(url, INIT, bearer(toolKey))
      const call = await rpc(url, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'search_everywhere', arguments: { query: 'zebra crossing', sections: ['infinitary'] } },
      }, bearer(toolKey), init.headers.get('mcp-session-id') ?? undefined)
      assert.equal(call.status, 200)
      const text: string = call.json.result.content[0].text
      assert.match(text, /^# search everywhere — "zebra crossing"/)
      assert.ok(text.includes('## Beads — not asked (sections named only infinitary)'), text)
      assert.ok(text.includes('## Infinitary (tasks 0, cards 0, knowledge 0)'), text)
      // The call shows on /live like a /mcp call, named for the gateway caller.
      const calls = recentEvents().filter((e) => e.tool === 'search_everywhere')
      assert.equal(calls.length, 1, JSON.stringify(recentEvents()))
      assert.equal(calls[0].caller, 'loopback-local')
      assert.equal(calls[0].outcome, 'ok')
    } finally {
      if (was === undefined) delete process.env.BRIDGE_SEARCH_INFINITARY_UPSTREAM
      else process.env.BRIDGE_SEARCH_INFINITARY_UPSTREAM = was
    }
  })
})
