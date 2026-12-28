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

const TASK_ARGS = ['task', 'task_key', 'key', 'bead', 'bead_id', 'id']
// A task key (BEB-42) or a bead id (brain-1s5xp).
const TASK_REF = /^(?:[A-Z]{2,10}-\d{1,7}|[a-z]+(?:_[a-z]+)*-(?=[a-z]*\d)[a-z0-9]{3,8}(?:\.\d+)*)$/

/** Whether the call itself named a task. One that did not gets none. */
export type Tag = { task: string | null; how: 'named' | 'loose' }

// Some bead ids are letters only (duet-aqt), which reads like any hyphenated
// word. The `id` of a beads tool is a bead id, so there it counts.
const BEAD_TOOL = /^beads-bridge__bead_/
const BEAD_ID = /^[a-z]+(?:_[a-z]+)*-[a-z0-9]{3,8}(?:\.\d+)*$/

export function taskNamed(args: unknown, tool = ''): string | null {
  if (typeof args !== 'object' || args === null) return null
  for (const name of TASK_ARGS) {
    const v = (args as Record<string, unknown>)[name]
    if (typeof v !== 'string') continue
    if (TASK_REF.test(v) || (name === 'id' && BEAD_TOOL.test(tool) && BEAD_ID.test(v))) return v
  }
  return null
}

/**
 * Only what this call says. An earlier call's task is not copied on: one session
 * covers many asks, and a copied key reads like a real one. A view that wants to
 * guess can, from session.id and the named calls before it.
 */
export function tagOf(args: unknown, tool = ''): Tag {
  const task = taskNamed(args, tool)
  return { task, how: task ? 'named' : 'loose' }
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
