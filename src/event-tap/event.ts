// One event per MCP tools/call: what was asked, which task it belongs to, and
// how it ended. Pure, so the tap (./tap.ts) stays a thin pass-through.
import { redactValue } from '../lib/redact'

/** Calls whose arguments are words said to an agent. These keep more text. */
export const MESSAGE_TOOLS = new Set([
  'infinitary__talk_to_first_mate',
  'infinitary__chat_send',
  'infinitary__reply',
])

const ARG_CHARS = 300
const WORDS_CHARS = 4000
const INPUT_CHARS = 8000
const CARRY_MS = 30 * 60 * 1000
const MAX_SESSIONS = 500

const TASK_ARGS = ['task', 'task_key', 'key', 'bead', 'bead_id', 'id']
// A task key (BEB-42) or a bead id (brain-1s5xp).
const TASK_REF = /^(?:[A-Z]{2,10}-\d{1,7}|[a-z]+(?:_[a-z]+)*-(?=[a-z]*\d)[a-z0-9]{3,8}(?:\.\d+)*)$/

/** How the event got its task: the call named it, the session's last one, or none. */
export type Tag = { task: string | null; how: 'named' | 'carried' | 'loose' }

export function taskNamed(args: unknown): string | null {
  if (typeof args !== 'object' || args === null) return null
  for (const name of TASK_ARGS) {
    const v = (args as Record<string, unknown>)[name]
    if (typeof v === 'string' && TASK_REF.test(v)) return v
  }
  return null
}

/** Remembers each session's last named task, for calls that name none. */
export function createTagger(now: () => number = Date.now) {
  const last = new Map<string, { task: string; at: number }>()
  return (sessionId: string | null, args: unknown): Tag => {
    const named = taskNamed(args)
    const at = now()
    const seen = sessionId ? last.get(sessionId) : undefined
    const task = named ?? (seen && at - seen.at <= CARRY_MS ? seen.task : null)
    if (sessionId && task) {
      last.delete(sessionId) // re-insert: the map's order is the eviction order
      last.set(sessionId, { task, at })
      if (last.size > MAX_SESSIONS) last.delete(last.keys().next().value as string)
    }
    return { task, how: named ? 'named' : task ? 'carried' : 'loose' }
  }
}

function cut(v: unknown, max: number): unknown {
  if (typeof v === 'string') return v.length > max ? `${v.slice(0, max)}…` : v
  if (Array.isArray(v)) return v.map((x) => cut(x, max))
  if (typeof v !== 'object' || v === null) return v
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, cut(x, max)]))
}

/** The arguments as kept: secrets hidden first, then each text cut short. */
export function keptInput(tool: string, args: unknown): string {
  const max = MESSAGE_TOOLS.has(tool) ? WORDS_CHARS : ARG_CHARS
  return (JSON.stringify(cut(redactValue(args ?? {}), max)) ?? '{}').slice(0, INPUT_CHARS)
}

export type Call = { msgId: string | number; tool: string; args: unknown }

/** The tools/call requests in a JSON-RPC body (one message or a batch). */
export function toolCalls(body: string): Call[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return []
  }
  return (Array.isArray(parsed) ? parsed : [parsed]).flatMap((m) => {
    if (m?.method !== 'tools/call' || typeof m.params?.name !== 'string') return []
    if (typeof m.id !== 'string' && typeof m.id !== 'number') return []
    return [{ msgId: m.id, tool: m.params.name, args: m.params.arguments }]
  })
}

/**
 * Whether the reply to `msgId` in a JSON or SSE body says the call worked.
 * null while that reply is not (wholly) there.
 */
export function replyOk(text: string, msgId: string | number): boolean | null {
  const chunks = /^(?:event|data|id|retry|:)/.test(text)
    ? text.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5))
    : [text]
  for (const chunk of chunks) {
    let parsed: any
    try {
      parsed = JSON.parse(chunk)
    } catch {
      continue
    }
    for (const m of Array.isArray(parsed) ? parsed : [parsed]) {
      if (m?.id !== msgId) continue
      if (m.error) return false
      if (m.result) return m.result.isError !== true
    }
  }
  return null
}
