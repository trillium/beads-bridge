// Read-only Infinitary connector tools behind the `capability` wildcard
// (task-fxgzht scope addition, decision: read tools only).
//
// The Infinitary connector (`infinitary-axi mcp --as mcpjungle-mini0`) is
// already registered on MCP Jungle and reachable at the loopback `infinitary`
// group endpoint that `/infinitary/mcp` proxies to. This module lets the
// wildcard forward a call to that SAME endpoint: no new public route, no new
// grant (the connector's own per-ability grants still decide what answers),
// and no new auth — the loopback group endpoint is reached exactly as the
// scoped door reaches it.
//
// Boundary: the forwardable tools are the fixed allowlist below. Writes
// (answer, talk, run, note, …) are deliberately NOT here and stay reachable
// only through `/infinitary/mcp`. A capability def never names a remote tool;
// the wildcard ids are derived from this list in code, so a caller can never
// steer a call to a tool outside it.
//
// The list is also bounded by what the gateway actually serves. The gateway's
// `infinitary` server is a relay whose filter passes only cards, card, tasks,
// task, conversation and talk_to_first_mate; any other tool is missing from the
// gateway's catalog and every call to it fails (task-m4179o). So this list is
// the read tools of that set: widen the relay's filter first, then add here.
import { assertLoopbackUpstream } from './scoped-door'
import { INFINITARY_UPSTREAM } from '../routes/infinitary'

export const INFINITARY_READ_TOOLS = [
  { tool: 'cards', blurb: 'list the open cards (questions, approvals, reports)' },
  { tool: 'card', blurb: 'one card in plain words with its buttons and questions' },
  { tool: 'conversation', blurb: 'the conversation with the first mate' },
  { tool: 'tasks', blurb: 'list tasks as the board lanes them' },
  { tool: 'task', blurb: 'one task and its record' },
] as const

export type InfinitaryReadTool = typeof INFINITARY_READ_TOOLS[number]['tool']

export const FORWARD_RESULT_CHARS = 8000
export const FORWARD_ARGS_CHARS = 1500
const FORWARD_TIMEOUT_MS = 20_000

export type ForwardCaller = (tool: InfinitaryReadTool, args: Record<string, unknown>) => Promise<string>

let activeCaller: ForwardCaller | undefined

/** Test seam: install a fake forwarder (undefined restores the loopback default). */
export function setInfinitaryForwarder(f: ForwardCaller | undefined): void {
  activeCaller = f
}

/** Gateway tool naming is `<server>__<tool>`; the server name is the one registered on Jungle. */
export function remoteToolName(tool: InfinitaryReadTool): string {
  return `${process.env.BRIDGE_INFINITARY_SERVER_NAME?.trim() || 'infinitary'}__${tool}`
}

function parseRpc(body: string): Record<string, unknown> {
  const t = body.trim()
  if (t.startsWith('{')) return JSON.parse(t)
  // SSE: take the last data: line that parses.
  const datas = t.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim())
  for (let i = datas.length - 1; i >= 0; i--) {
    try { return JSON.parse(datas[i]) } catch { /* try earlier */ }
  }
  throw new Error('gateway answer had no JSON-RPC message')
}

async function rpc(session: string | undefined, id: number | undefined, method: string, params: unknown): Promise<{ msg?: Record<string, unknown>; session?: string }> {
  const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
  if (session) headers['mcp-session-id'] = session
  const res = await fetch(INFINITARY_UPSTREAM, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', ...(id !== undefined ? { id } : {}), method, params }),
    signal: AbortSignal.timeout(FORWARD_TIMEOUT_MS),
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`infinitary gateway ${method}: HTTP ${res.status} ${text.slice(0, 200)}`)
  return { msg: id !== undefined ? parseRpc(text) : undefined, session: res.headers.get('mcp-session-id') ?? session }
}

const loopbackCaller: ForwardCaller = async (tool, args) => {
  assertLoopbackUpstream(INFINITARY_UPSTREAM)
  const init = await rpc(undefined, 1, 'initialize', {
    protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'beads-bridge-capability', version: '1' },
  })
  if (init.msg?.error) throw new Error(`infinitary gateway initialize: ${JSON.stringify(init.msg.error).slice(0, 200)}`)
  await rpc(init.session, undefined, 'notifications/initialized', {})
  const call = await rpc(init.session, 2, 'tools/call', { name: remoteToolName(tool), arguments: args })
  const msg = call.msg ?? {}
  if (msg.error) throw new Error(`infinitary ${tool}: ${JSON.stringify(msg.error).slice(0, 300)}`)
  const result = msg.result as { content?: Array<{ type?: string; text?: string }>; isError?: boolean } | undefined
  const text = (result?.content ?? []).filter((c) => c.type === 'text' && typeof c.text === 'string').map((c) => c.text).join('\n')
  if (result?.isError) throw new Error(`infinitary ${tool} answered an error: ${text.slice(0, 300)}`)
  return text
}

export async function forwardInfinitaryRead(tool: InfinitaryReadTool, argumentsJson: string | undefined): Promise<{ text: string }> {
  if (!INFINITARY_READ_TOOLS.some((t) => t.tool === tool)) throw new Error(`'${tool}' is not an allowlisted read tool`)
  let args: Record<string, unknown> = {}
  if (argumentsJson !== undefined && argumentsJson.trim() !== '') {
    let v: unknown
    try { v = JSON.parse(argumentsJson) } catch { throw new Error('arguments must be a JSON object string, e.g. {"limit":5}') }
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error('arguments must be a JSON object, e.g. {"limit":5}')
    args = v as Record<string, unknown>
  }
  const out = await (activeCaller ?? loopbackCaller)(tool, args)
  if (out.length <= FORWARD_RESULT_CHARS) return { text: out || '(empty answer)' }
  return { text: `${out.slice(0, FORWARD_RESULT_CHARS)}\n\n… truncated: answer was ${out.length} chars, showing ${FORWARD_RESULT_CHARS}. Narrow it with arguments (e.g. a limit or key).` }
}
