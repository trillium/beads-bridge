import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { createTagger, keptInput, replyOk, taskNamed, toolCalls } from './event'
import { createTap, doorOf } from './tap'

// Bun's server, typed by hand: the project carries no Bun types.
declare const Bun: { serve(o: object): { port: number; stop(now?: boolean): void } }

const has = (got: Record<string, string>, want: Record<string, string>) =>
  assert.deepEqual(Object.fromEntries(Object.keys(want).map((k) => [k, got[k]])), want)

const call = (name: string, args: unknown, id = 1) =>
  JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })
const reply = (result: unknown, id = 1) => JSON.stringify({ jsonrpc: '2.0', id, result })

function attrs(log: any): Record<string, string> {
  const list = log.resourceLogs[0].scopeLogs[0].logRecords[0].attributes
  return Object.fromEntries(list.map((a: any) => [a.key, a.value.stringValue ?? a.value.intValue]))
}

/** A tap between a stand-in gateway and a stand-in listener. */
function rig(answer: () => Response, listener: () => Promise<Response> = async () => new Response('{}')) {
  const reports: Record<string, string>[] = []
  const seen: string[] = []
  const fake = (async (url: any, init: any) => {
    if (String(url).endsWith('/v1/logs')) {
      assert.equal(init.headers.authorization, 'Bearer t0')
      reports.push(attrs(JSON.parse(init.body)))
      return listener()
    }
    seen.push(String(url))
    return answer()
  }) as unknown as typeof fetch
  const tap = createTap({ upstream: 'http://gw:1', otlpUrl: 'http://ear/v1/logs', token: 't0', fetch: fake })
  const post = async (body: string) => {
    const headers = { 'mcp-session-id': 's1' }
    const res = await tap(new Request('http://tap/v0/groups/duet/mcp', { method: 'POST', body, headers }))
    const text = await res.text()
    await new Promise((r) => setTimeout(r, 5))
    return { status: res.status, text }
  }
  return { post, reports, seen }
}

describe('tap', () => {
  test('passes the call and reply through unchanged and reports one event', async () => {
    const sse = `: keepalive\n\nevent: message\ndata: ${reply({ content: [] })}\n\n`
    const { post, reports, seen } = rig(() => new Response(sse))
    const out = await post(call('fleet-shell__shell-mini1__run', { command: 'ls' }))
    assert.deepEqual(out, { status: 200, text: sse })
    assert.deepEqual(seen, ['http://gw:1/v0/groups/duet/mcp'])
    assert.equal(reports.length, 1)
    has(reports[0], {
      'event.name': 'mcp_call',
      tool_name: 'fleet-shell__shell-mini1__run',
      'session.id': 's1',
      source: 'duet',
      success: 'true',
      'infinitary.computer': 'mini1',
      'fleet_shell.tool': 'fleet-shell__shell-mini1__run',
      'fleet_shell.computer': 'mini1',
      'process.exit.code': '0',
      decision_type: 'loose',
    })
  })

  test('a failed tool call is a failure, in either form', async () => {
    const bad = rig(() => new Response(reply({ isError: true })))
    await bad.post(call('x__y', {}))
    assert.equal(bad.reports[0].success, 'false')
    const rpc = rig(() => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32602 } })))
    await rpc.post(call('x__y', {}))
    assert.equal(rpc.reports[0].success, 'false')
  })

  test('a reply too big to read is still reported', async () => {
    const { post, reports } = rig(() => new Response(reply({ content: 'x'.repeat(400_000) })))
    await post(call('x__y', {}))
    assert.equal(reports.length, 1)
    assert.ok(Number(reports[0].tool_result_size_bytes) > 400_000)
  })

  test('other requests are not reported', async () => {
    const { post, reports } = rig(() => new Response('{}'))
    await post(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))
    assert.equal(reports.length, 0)
  })

  test('a listener that is down changes nothing for the caller', async () => {
    const down = async (): Promise<Response> => {
      throw new Error('down')
    }
    const { post } = rig(() => new Response(reply({})), down)
    assert.deepEqual(await post(call('x__y', {})), { status: 200, text: reply({}) })
  })

  test('a gateway that is down answers 502 and is reported', async () => {
    const { post, reports } = rig(() => {
      throw new Error('refused')
    })
    assert.equal((await post(call('x__y', {}))).status, 502)
    has(reports[0], { success: 'false', error_type: 'gateway_unreachable' })
  })

  test('over real sockets, the first bytes arrive before the reply ends', async () => {
    let finish!: () => void
    const gate = new Promise<void>((r) => (finish = r))
    const encode = (s: string) => new TextEncoder().encode(s)
    const stream = new ReadableStream({
      async start(c) {
        c.enqueue(encode(': keepalive\n\n'))
        await gate
        c.enqueue(encode(`data: ${reply({})}\n\n`))
        c.close()
      },
    })
    const gateway = Bun.serve({ port: 0, fetch: () => new Response(stream) })
    const upstream = `http://127.0.0.1:${gateway.port}`
    const tap = Bun.serve({ port: 0, fetch: createTap({ upstream, otlpUrl: null, token: null }) })
    try {
      const res = await fetch(`http://127.0.0.1:${tap.port}/mcp`, { method: 'POST', body: call('x__y', {}) })
      const reader = res.body!.getReader()
      assert.equal(new TextDecoder().decode((await reader.read()).value), ': keepalive\n\n')
      finish()
      assert.ok(new TextDecoder().decode((await reader.read()).value).includes('"result"'))
    } finally {
      tap.stop(true)
      gateway.stop(true)
    }
  })
})

describe('events', () => {
  test('task tag: named, then carried within the session, else loose', () => {
    let t = 0
    const tag = createTagger(() => t)
    assert.deepEqual(tag('a', { words: 'hi' }), { task: null, how: 'loose' })
    assert.deepEqual(tag('a', { task: 'BEB-42' }), { task: 'BEB-42', how: 'named' })
    assert.deepEqual(tag('a', { command: 'ls' }), { task: 'BEB-42', how: 'carried' })
    assert.deepEqual(tag('b', {}), { task: null, how: 'loose' })
    t = 31 * 60 * 1000
    assert.deepEqual(tag('a', {}), { task: null, how: 'loose' })
  })

  test('only task keys and bead ids count as a named task', () => {
    assert.equal(taskNamed({ id: 'brain-1s5xp' }), 'brain-1s5xp')
    assert.equal(taskNamed({ key: 'DOTF-259' }), 'DOTF-259')
    assert.equal(taskNamed({ id: 'claude-code' }), null)
    assert.equal(taskNamed({ key: 'Enter' }), null)
  })

  test('secrets are hidden, words to agents are kept longer than other text', () => {
    const long = 'word '.repeat(400)
    assert.ok(keptInput('infinitary__talk_to_first_mate', { words: long }).includes(long))
    assert.ok(keptInput('x__y', { text: long }).length < 400)
    assert.ok(!keptInput('x__y', { token: 'abc123' }).includes('abc123'))
  })

  test('batches, bad bodies, replies for other ids', () => {
    assert.equal(toolCalls(`[${call('a__b', {}, 1)},${call('c__d', {}, 2)}]`).length, 2)
    assert.deepEqual(toolCalls('not json'), [])
    assert.equal(replyOk(reply({}, 9), 1), null)
    assert.equal(doorOf('/mcp'), 'all')
  })
})
