// FUNNEL_BASE=https://example.test bun test src/lib/firstmate-activity.test.ts
// Fake reader only: no ssh, no first mate. Pins cursor semantics, caps, errors.
import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ACTIVITY_MAX_EVENTS,
  cursorFilePath,
  firstmateActivitySince,
  parseActivityJson,
  setFirstmateReader,
  type ActivityEvent,
} from './firstmate-activity'
import { findWildcard, formatWildcardDescribe, invokeWildcard, listWildcards, searchWildcards } from './wildcard'
import { FORWARD_RESULT_CHARS, setInfinitaryForwarder } from './infinitary-forward'

const CTX = { caller: 'chatgpt' }
const ev = (n: number, task = 'INA-1'): ActivityEvent => ({
  when: new Date(Date.UTC(2026, 11, 8, 12, 0, n)).toISOString(),
  kind: 'info',
  text: `event ${n}`,
  task,
})

let events: ActivityEvent[] = []
let windowFull = false

beforeEach(() => {
  process.env.BRIDGE_FIRSTMATE_CURSOR_PATH = join(mkdtempSync(join(tmpdir(), 'fm-activity-')), 'cursors.json')
  events = []
  windowFull = false
  setFirstmateReader(async () => ({ events: [...events].reverse(), windowFull }))
})
afterEach(() => setFirstmateReader(undefined))

describe('cursor semantics', () => {
  it('first call returns the whole window oldest-first with a summary', async () => {
    events = [ev(1), ev(2, 'INA-2'), ev(3)]
    const { text } = await firstmateActivitySince({}, 'a')
    assert.match(text, /^summary: 3 new first-mate events across INA-1, INA-2/)
    assert.ok(text.indexOf('event 1') < text.indexOf('event 3'))
  })
  it('advances only when the next call arrives; peek re-sends a dropped reply', async () => {
    events = [ev(1), ev(2)]
    await firstmateActivitySince({}, 'a')
    const dropped = await firstmateActivitySince({ peek: true }, 'a')
    assert.match(dropped.text, /2 new first-mate events/, 'uncommitted reply is re-readable')
    assert.match(dropped.text, /cursor: unchanged \(peek\)/)
    events.push(ev(3))
    const next = await firstmateActivitySince({}, 'a')
    assert.match(next.text, /1 new first-mate event /)
    assert.ok(next.text.includes('event 3') && !next.text.includes('event 2'))
    const again = await firstmateActivitySince({}, 'a')
    assert.match(again.text, /nothing new/)
  })
  it('keys the cursor by caller', async () => {
    events = [ev(1)]
    await firstmateActivitySince({}, 'a')
    await firstmateActivitySince({}, 'a')
    assert.match((await firstmateActivitySince({}, 'a')).text, /nothing new/)
    assert.match((await firstmateActivitySince({}, 'b')).text, /1 new/)
  })
  it('since overrides the stored cursor; reset sets it and returns no feed', async () => {
    events = [ev(1), ev(2), ev(3)]
    const s = await firstmateActivitySince({ since: ev(2).when }, 'a')
    assert.match(s.text, /1 new/)
    const r = await firstmateActivitySince({ reset: ev(1).when }, 'a')
    assert.match(r.text, /reset to 2026-12-08T12:00:01.000Z/)
    assert.match((await firstmateActivitySince({}, 'a')).text, /2 new/)
  })
  it('rejects bad times and reset+peek/since combos', async () => {
    await assert.rejects(firstmateActivitySince({ since: 'yesterday-ish' }, 'a'), /not an ISO-8601/)
    await assert.rejects(firstmateActivitySince({ reset: ev(1).when, peek: true }, 'a'), /cannot be combined/)
  })
  it('refuses to guess when the cursor file is corrupt', async () => {
    writeFileSync(cursorFilePath(), '{nope')
    await assert.rejects(firstmateActivitySince({}, 'a'), /unreadable JSON/)
  })
})

describe('limits', () => {
  it('caps a batch and says more available, then delivers the rest', async () => {
    events = Array.from({ length: ACTIVITY_MAX_EVENTS + 5 }, (_, i) => ev(i + 1))
    const first = await firstmateActivitySince({}, 'a')
    assert.match(first.text, /more available: 5 further events/)
    assert.equal(first.text.split('\n').filter((l) => l.startsWith('- ')).length, ACTIVITY_MAX_EVENTS)
    const second = await firstmateActivitySince({}, 'a')
    assert.match(second.text, /5 new first-mate events/)
    assert.ok(!second.text.includes('more available'))
  })
  it('warns when the source window may have dropped events', async () => {
    events = [ev(10), ev(11)]
    windowFull = true
    const { text } = await firstmateActivitySince({ since: ev(1).when }, 'a')
    assert.match(text, /warning: .*may be missing/)
  })
  it('peek writes nothing', async () => {
    events = [ev(1)]
    await firstmateActivitySince({ peek: true }, 'a')
    assert.throws(() => readFileSync(cursorFilePath()))
  })
})

describe('reader', () => {
  it('parses infinitary-axi activity --json and skips malformed rows', () => {
    const r = parseActivityJson(JSON.stringify({ activity: [{ when: ev(1).when, kind: 'info', text: 'x', task: 'T' }, { when: 'bad' }, null], count: '3 of 200' }))
    assert.equal(r.events.length, 1)
    assert.throws(() => parseActivityJson('{}'), /no "activity" array/)
  })
  it('fails explicitly when no read path is configured', async () => {
    setFirstmateReader(undefined)
    delete process.env.BRIDGE_FIRSTMATE_SSH_HOST
    await assert.rejects(firstmateActivitySince({}, 'a'), /no read path to the first mate is configured/)
  })
})

describe('capability registration', () => {
  it('is discoverable by intent, read-only, and points at the guide bead', () => {
    const hits = searchWildcards('what happened since last time')
    assert.equal(hits[0]?.def.id, 'firstmate_activity_since')
    const def = findWildcard('firstmate_activity_since')
    assert.ok(def && def.effect === 'read')
    assert.match(formatWildcardDescribe(def), /brain-vxo3x/)
  })
  it('invokes through the wildcard with strict payload and explicit failures', async () => {
    events = [ev(1)]
    const r = await invokeWildcard('firstmate_activity_since', {}, CTX)
    assert.ok(r.ok && r.text.includes('1 new first-mate event'))
    const bad = await invokeWildcard('firstmate_activity_since', { cursor: 'x' }, CTX)
    assert.ok(!bad.ok && bad.code === 'invalid_payload')
    const failing = await invokeWildcard('firstmate_activity_since', { reset: 'nope' }, CTX)
    assert.ok(!failing.ok && failing.code === 'capability_failed')
  })
})

describe('infinitary read-only forwarding', () => {
  // task-m4179o: the gateway's relay passes only cards, card, tasks, task,
  // conversation and talk_to_first_mate, so the read capabilities are those
  // five; home, activity and knowledge were listed but always failed.
  it('registers exactly the read tools the gateway relay serves, all effect=read, no write tools', async () => {
    const ids = listWildcards().map((d) => d.id).filter((i) => i.startsWith('infinitary_')).sort()
    assert.deepEqual(ids, ['infinitary_card', 'infinitary_cards', 'infinitary_conversation', 'infinitary_task', 'infinitary_tasks'])
    for (const i of ids) assert.equal(findWildcard(i)?.effect, 'read')
    for (const w of ['answer', 'talk', 'run', 'note', 'choose', 'talk_to_first_mate']) assert.equal(findWildcard(`infinitary_${w}`), undefined)
  })
  it('refuses the tools the relay never serves before any gateway call', async () => {
    const calls: string[] = []
    setInfinitaryForwarder(async (tool) => { calls.push(tool); return 'x' })
    try {
      for (const t of ['home', 'activity', 'knowledge']) {
        const r = await invokeWildcard(`infinitary_${t}`, {}, CTX)
        assert.ok(!r.ok && r.code === 'unknown_capability', `infinitary_${t} should be unknown`)
      }
      assert.deepEqual(calls, [])
    } finally {
      setInfinitaryForwarder(undefined)
    }
  })
  it('forwards parsed arguments through the injected caller and caps the answer', async () => {
    let seen: unknown
    setInfinitaryForwarder(async (tool, args) => { seen = { tool, args }; return 'x'.repeat(FORWARD_RESULT_CHARS + 50) })
    try {
      const r = await invokeWildcard('infinitary_cards', { arguments: '{"limit":5}' }, CTX)
      assert.deepEqual(seen, { tool: 'cards', args: { limit: 5 } })
      assert.ok(r.ok && r.text.includes('truncated'))
      const bad = await invokeWildcard('infinitary_cards', { arguments: '[1]' }, CTX)
      assert.ok(!bad.ok && bad.code === 'capability_failed' && /JSON object/.test(bad.message))
      const none = await invokeWildcard('infinitary_conversation', {}, CTX)
      assert.deepEqual(seen, { tool: 'conversation', args: {} })
      assert.ok(none.ok)
    } finally {
      setInfinitaryForwarder(undefined)
    }
  })
})
