// Unit tests: pure presence helpers only (no pilot I/O — live coverage
// needs AGENT_MAIL_LIVE=1, see below).
// FUNNEL_BASE=https://example.test bun test src/lib/agent-mail.test.ts
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  AGENT_MAIL_UPSTREAM,
  agentList,
  agentRowFromEntry,
  formatAgentList,
  classifyWhoisError,
  formatPresence,
  parsePilotTs,
  verdictFromProfile,
} from './agent-mail'

describe('agent-mail upstream pin', () => {
  it('stays loopback — never off-host', () => {
    assert.equal(AGENT_MAIL_UPSTREAM, 'http://127.0.0.1:18765/mcp/')
  })
})

describe('parsePilotTs', () => {
  it('parses SQLite-naive UTC datetimes', () => {
    const ms = parsePilotTs('2026-09-25 22:19:27.429687')
    assert.ok(typeof ms === 'number')
    assert.equal(new Date(ms as number).toISOString(), '2026-09-25T22:19:27.429Z')
  })
  it('rejects garbage', () => {
    assert.equal(parsePilotTs('yesterday'), null)
    assert.equal(parsePilotTs(123), null)
    assert.equal(parsePilotTs(''), null)
  })
})

describe('classifyWhoisError', () => {
  it('token-gated reads are credentialed, never existence claims', () => {
    assert.equal(
      classifyWhoisError("Error calling tool 'whois': whois requires registration_token for agent 'x'"),
      'credentialed',
    )
  })
  it('anything else is unknown', () => {
    assert.equal(classifyWhoisError("Agent 'nope' not found in project 'p'."), 'unknown')
  })
})

describe('verdictFromProfile', () => {
  const NOW = Date.parse('2026-10-05T16:00:00Z')
  it('retired_at set means retired regardless of activity', () => {
    const v = verdictFromProfile({ retired_at: '2026-09-26 22:52:40', last_active_ts: '2026-10-05 15:59:00' }, NOW, 15 * 60 * 1000)
    assert.equal(v.status, 'retired')
  })
  it('fresh last_active means active', () => {
    const v = verdictFromProfile({ last_active_ts: '2026-10-05 15:55:00', contact_policy: 'auto' }, NOW, 15 * 60 * 1000)
    assert.equal(v.status, 'active')
    assert.equal(v.contactPolicy, 'auto')
    assert.ok((v.ageMs ?? -1) >= 0 && (v.ageMs ?? -1) <= 15 * 60 * 1000)
  })
  it('old last_active means stale', () => {
    const v = verdictFromProfile({ last_active_ts: '2026-09-25 22:19:27' }, NOW, 15 * 60 * 1000)
    assert.equal(v.status, 'stale')
  })
  it('missing timestamp degrades to stale, never active', () => {
    const v = verdictFromProfile({}, NOW, 15 * 60 * 1000)
    assert.equal(v.status, 'stale')
  })
})

describe('formatPresence', () => {
  it('renders the full readout without leaking the token', () => {
    const text = formatPresence({
      status: 'active', agent: 'worker_42', project: 'relays',
      lastActive: '2026-10-05 15:55:00', ageMs: 5 * 60 * 1000,
      contactPolicy: 'auto', unread: 3, unreadTruncated: false,
      note: 'home and draining mail.',
    })
    assert.match(text, /worker_42 @ relays/)
    assert.match(text, /status: active/)
    assert.match(text, /unread inbox: 3/)
    assert.ok(!text.includes('tok'), 'no token material in output')
  })
  it('renders credentialed without an existence claim', () => {
    const text = formatPresence({ status: 'credentialed', agent: 'x', project: 'p', note: 'Supply the token. No existence claim.' })
    assert.match(text, /status: credentialed/)
    assert.ok(!/exists|registered/i.test(text.split('\n').slice(0, 4).join(' ')), 'header must not claim existence')
  })
})

describe('agent_list', () => {
  const NOW = Date.parse('2026-12-16T00:00:00Z')
  const SECRET = 'tok_SECRET_0123456789abcdef'
  const directory: Record<string, unknown> = {
    'resource://tooling/projects': [{ id: 1, slug: 'proj-a', human_key: '/x/a' }, { id: 2, slug: 'proj-b', human_key: '/x/b' }],
    'resource://agents/proj-a': {
      project: { slug: 'proj-a' },
      agents: [
        { name: 'alpha', program: 'pi', task_description: 'doing things', last_active_ts: '2026-12-15T23:55:00+00:00', unread_count: 2, registration_token: SECRET, token: SECRET },
        { name: 'beta', last_active_ts: '2026-12-10T00:00:00+00:00', registration_token: SECRET },
      ],
      retired_agents: [{ name: 'gamma', retired_at: '2026-12-01T00:00:00+00:00', last_active_ts: '2026-11-30T00:00:00+00:00', registration_token: SECRET }],
    },
  }
  const realFetch = globalThis.fetch
  function stubPilot() {
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body))
      const json = (o: unknown, extra: Record<string, string> = {}) =>
        new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json', ...extra } })
      if (body.method === 'initialize') return json({ jsonrpc: '2.0', id: 1, result: {} }, { 'mcp-session-id': 's1' })
      const uri = body.params.uri as string
      if (uri in directory) return json({ jsonrpc: '2.0', id: 2, result: { contents: [{ uri, text: JSON.stringify(directory[uri]) }] } })
      return json({ jsonrpc: '2.0', id: 2, error: { code: -32002, message: `unknown ${uri}` } })
    }) as typeof fetch
  }

  it('lists project, agent, presence and how to message — never a token', async () => {
    stubPilot()
    try {
      const l = await agentList(NOW)
      assert.deepEqual(l.agents.map((a) => [a.project, a.agent, a.presence]), [
        ['proj-a', 'alpha', 'active'], ['proj-a', 'beta', 'stale'], ['proj-a', 'gamma', 'retired'],
      ])
      assert.deepEqual(l.failedProjects.map((f) => f.project), ['proj-b'])
      assert.match(l.agents[0].howToMessage, /send_message\(project_key="proj-a".*to=\["alpha"\]/)
      assert.match(l.agents[2].howToMessage, /unretire_agent/)
      const text = formatAgentList(l, { includeRetired: true })
      const json = JSON.stringify(l)
      for (const out of [text, json]) {
        assert.ok(!out.includes(SECRET), 'token value leaked')
        assert.ok(!/token/i.test(out.replace('registration tokens are never listed here', '').replace('registration_token', '').replace(/target.s token/, '')), 'token field leaked')
      }
      assert.ok(!formatAgentList(l).includes('gamma'), 'retired hidden by default')
      assert.match(formatAgentList(l), /\+1 retired hidden/)
    } finally {
      globalThis.fetch = realFetch
    }
  })

  it('row builder only carries whitelisted fields', () => {
    const row = agentRowFromEntry('p', { name: 'a', registration_token: SECRET, secret: SECRET, last_active_ts: '2026-12-15T23:59:00+00:00' }, false, NOW)
    assert.ok(row)
    assert.ok(!JSON.stringify(row).includes(SECRET))
    assert.deepEqual(Object.keys(row as object).filter((k) => /token|secret/i.test(k)), [])
    assert.equal(agentRowFromEntry('p', { no: 'name' }, false), null)
  })
})
