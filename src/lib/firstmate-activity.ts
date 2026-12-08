// First-mate activity feed (task-fxgzht): the logic behind the read-only
// `firstmate_activity_since` capability in ./wildcard. An outside assistant
// asks "what has the first mate done since I last asked?" and the SERVER keeps
// the cursor, keyed on the caller name the wildcard handler receives.
//
// Cursor semantics (two-phase, so a dropped reply is re-sent):
//   - `cursor`  = committed position. Everything strictly after it is unseen.
//   - `pending` = newest event time included in the LAST reply. It is only
//     promoted to `cursor` when the NEXT non-peek call arrives, so a reply the
//     caller never received is simply delivered again by `peek` (reads from
//     the committed cursor without moving anything) or by `since`.
//   - `reset` sets the committed cursor to an ISO time and drops pending.
//
// Data source is injected (`FirstmateReader`). The only shipped reader runs
// the fixed read-only command `infinitary-axi activity --json` on the host
// named by BRIDGE_FIRSTMATE_SSH_HOST over ssh (BatchMode, no prompt, constant
// remote argv, host validated). With the variable unset the reader fails with
// an explicit "no read path configured" error — it never guesses a host.
// Read-only throughout: only the local cursor file is ever written.
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'

export type ActivityEvent = { when: string; kind: string; text: string; task?: string }

export type FirstmateRead = {
  /** Events in any order; the reader's own window may be bounded. */
  events: ActivityEvent[]
  /** True when the source returned its full window (older events may be missing). */
  windowFull: boolean
}

export type FirstmateReader = () => Promise<FirstmateRead>

export const ACTIVITY_MAX_EVENTS = 30
export const ACTIVITY_TEXT_CHARS = 300
export const ACTIVITY_REPLY_CHARS = 8000
const SOURCE_LIMIT = 200
const READ_TIMEOUT_MS = 20_000

type CursorEntry = { cursor?: string; pending?: string; updated: string }
type CursorFile = Record<string, CursorEntry>

export function cursorFilePath(): string {
  return process.env.BRIDGE_FIRSTMATE_CURSOR_PATH ??
    join(process.env.HOME ?? tmpdir(), 'data', 'beads-bridge', 'firstmate-cursors.json')
}

function loadCursors(): CursorFile {
  const p = cursorFilePath()
  if (!existsSync(p)) return {}
  try {
    const v = JSON.parse(readFileSync(p, 'utf8'))
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as CursorFile) : {}
  } catch {
    throw new Error(`cursor file ${p} is unreadable JSON; refusing to guess a cursor (fix or remove it)`)
  }
}

function saveCursors(all: CursorFile): void {
  const p = cursorFilePath()
  mkdirSync(dirname(p), { recursive: true })
  const tmp = `${p}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(all, null, 2) + '\n')
  renameSync(tmp, p)
}

// ---- readers --------------------------------------------------------------

let activeReader: FirstmateReader | undefined

/** Test seam: install a fake reader (undefined restores the ssh default). */
export function setFirstmateReader(r: FirstmateReader | undefined): void {
  activeReader = r
}

const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,100}$/
const REMOTE_CMD = `~/.local/bin/infinitary-axi activity --limit ${SOURCE_LIMIT} --json`

export function parseActivityJson(raw: string): FirstmateRead {
  const doc = JSON.parse(raw) as { activity?: unknown }
  const arr = Array.isArray(doc.activity) ? doc.activity : null
  if (!arr) throw new Error('infinitary-axi activity: no "activity" array in the answer')
  const events: ActivityEvent[] = []
  for (const e of arr) {
    if (!e || typeof e !== 'object') continue
    const r = e as Record<string, unknown>
    if (typeof r.when !== 'string' || Number.isNaN(Date.parse(r.when))) continue
    events.push({
      when: r.when,
      kind: typeof r.kind === 'string' ? r.kind : 'info',
      text: typeof r.text === 'string' ? r.text : '',
      ...(typeof r.task === 'string' ? { task: r.task } : {}),
    })
  }
  return { events, windowFull: arr.length >= SOURCE_LIMIT }
}

const sshReader: FirstmateReader = () => {
  const host = (process.env.BRIDGE_FIRSTMATE_SSH_HOST ?? '').trim()
  if (!host) {
    return Promise.reject(new Error(
      'no read path to the first mate is configured: set BRIDGE_FIRSTMATE_SSH_HOST to a host whose ' +
      'ssh login (key, BatchMode) can run `infinitary-axi activity`. Nothing was read.',
    ))
  }
  if (!HOST_RE.test(host)) return Promise.reject(new Error('BRIDGE_FIRSTMATE_SSH_HOST is not a plain host name'))
  return new Promise((resolve, reject) => {
    execFile(
      'ssh',
      ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '--', host, REMOTE_CMD],
      { timeout: READ_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) return reject(new Error(`ssh ${host} infinitary-axi activity failed: ${(stderr || error.message).trim().slice(0, 300)}`))
        try { resolve(parseActivityJson(stdout)) } catch (e) { reject(e instanceof Error ? e : new Error(String(e))) }
      },
    )
  })
}

// ---- the capability body ---------------------------------------------------

export type ActivityInput = { peek?: boolean; reset?: string; since?: string }

function isoOrThrow(label: string, v: string): string {
  const t = Date.parse(v)
  if (Number.isNaN(t)) throw new Error(`${label} '${v.slice(0, 60)}' is not an ISO-8601 time (e.g. 2026-12-08T12:00:00Z)`)
  return new Date(t).toISOString()
}

const ms = (iso: string) => Date.parse(iso)

function clip(s: string, n: number): string {
  const one = s.replace(/\s+/g, ' ').trim()
  return one.length > n ? `${one.slice(0, n - 1)}…` : one
}

export async function firstmateActivitySince(
  input: ActivityInput,
  caller: string,
  now: Date = new Date(),
): Promise<{ text: string; receipt?: never }> {
  if (input.reset !== undefined && (input.since !== undefined || input.peek)) {
    throw new Error('reset cannot be combined with since or peek')
  }
  const key = caller.trim() || 'anonymous'
  const all = loadCursors()
  const entry = all[key] ?? { updated: now.toISOString() }

  if (input.reset !== undefined) {
    const at = isoOrThrow('reset', input.reset)
    all[key] = { cursor: at, updated: now.toISOString() }
    saveCursors(all)
    return { text: `cursor for ${key} reset to ${at}. The next call returns first-mate activity after that time.` }
  }

  const explicit = input.since !== undefined ? isoOrThrow('since', input.since) : undefined
  // Phase 2 of the previous reply: this call arriving proves it landed.
  const committed = input.peek ? entry.cursor : (entry.pending ?? entry.cursor)
  const base = explicit ?? committed

  const read = await (activeReader ?? sshReader)()
  const fresh = read.events
    .filter((e) => base === undefined || ms(e.when) > ms(base))
    .sort((a, b) => ms(a.when) - ms(b.when))

  const lines: string[] = []
  let used = 0
  let taken = 0
  for (const e of fresh) {
    const line = `- ${e.when}${e.task ? ` [${e.task}]` : ''} (${e.kind}) ${clip(e.text, ACTIVITY_TEXT_CHARS)}`
    if (taken >= ACTIVITY_MAX_EVENTS || used + line.length > ACTIVITY_REPLY_CHARS) break
    lines.push(line)
    used += line.length + 1
    taken++
  }
  const more = fresh.length - taken
  const last = taken ? fresh[taken - 1].when : undefined
  const gap = read.windowFull && base !== undefined && read.events.length > 0 &&
    ms(read.events.reduce((m, e) => (ms(e.when) < ms(m) ? e.when : m), read.events[0].when)) > ms(base)

  if (!input.peek) {
    all[key] = {
      cursor: explicit ?? committed,
      pending: last ?? explicit ?? committed,
      updated: now.toISOString(),
    }
    saveCursors(all)
  }

  const tasks = [...new Set(fresh.slice(0, taken).map((e) => e.task).filter((t): t is string => !!t))]
  const out: string[] = []
  out.push(
    taken
      ? `summary: ${taken} new first-mate event${taken === 1 ? '' : 's'}${tasks.length ? ` across ${tasks.join(', ')}` : ''}, ${fresh[0].when} to ${last}.`
      : `summary: nothing new from the first mate since ${base ?? 'the start of the feed'}.`,
  )
  if (more > 0) out.push(`more available: ${more} further event${more === 1 ? '' : 's'} not shown — call again (no payload) for the next batch.`)
  if (gap) out.push(`warning: the source only keeps its newest ${SOURCE_LIMIT} events and the oldest one is newer than your cursor, so some events in between may be missing.`)
  out.push(
    input.peek
      ? `cursor: unchanged (peek). committed=${entry.cursor ?? 'none'}`
      : `cursor: moves to ${last ?? explicit ?? committed ?? 'none'} on your NEXT call; until then peek or since re-reads this window.`,
  )
  if (lines.length) out.push('', ...lines)
  return { text: out.join('\n') }
}
