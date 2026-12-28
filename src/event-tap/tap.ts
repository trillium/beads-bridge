// A pass-through in front of MCP Jungle that reports each tool call to an
// OpenTelemetry listener. Every connector door ends at Jungle, so one tap sees
// them all. It never changes or delays a call: reports are sent on the side,
// and a listener that is down only loses reports.
import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { createTagger, keptInput, replyOk, toolCalls, type Call, type Tag } from './event'

export type TapOptions = {
  upstream: string // http://host:port of MCP Jungle
  otlpUrl: string | null // the listener's /v1/logs; null reports nothing
  token: string | null
  fetch?: typeof fetch
}

const READ_CHARS = 256 * 1024
const TAIL_CHARS = 4096
const MAX_SENDING = 50
const DROP_REQUEST = ['host', 'connection', 'content-length', 'accept-encoding']
const DROP_RESPONSE = ['connection', 'content-length', 'content-encoding', 'transfer-encoding']

/** The door a request came through, from Jungle's group path. */
export function doorOf(path: string): string {
  return /^\/v0\/groups\/([^/]+)\//.exec(path)?.[1] ?? 'all'
}

type Seen = {
  call: Call
  tag: Tag
  session: string | null
  door: string
  started: number
  ok: boolean | null
  bytes: number
  error: string | null
}

export function otlpLog(s: Seen, endedAt: number): unknown {
  const str = (key: string, v: string) => ({ key, value: { stringValue: v } })
  const int = (key: string, v: number) => ({ key, value: { intValue: String(v) } })
  const computer = /^fleet-shell__shell-([a-z0-9]+)__/.exec(s.call.tool)?.[1]
  const input = keptInput(s.call.tool, s.call.args)
  const callId = randomUUID()
  // Only names the listener's on-disk allow list already keeps. The fleet_shell
  // and process ones are what its tool-event readers show as a row.
  const attributes = [
    str('event.name', 'mcp_call'),
    str('fleet_shell.tool', s.call.tool),
    str('fleet_shell.call_id', callId),
    ...(computer ? [str('fleet_shell.computer', computer)] : []),
    ...(s.ok === null ? [] : [int('process.exit.code', s.ok ? 0 : 1)]),
    str('event.timestamp', new Date(s.started).toISOString()),
    str('tool_name', s.call.tool),
    str('tool_use_id', callId),
    str('tool_input', input),
    str('source', s.door),
    str('decision_type', s.tag.how),
    int('duration_ms', endedAt - s.started),
    int('tool_result_size_bytes', s.bytes),
    ...(s.session ? [str('session.id', s.session)] : []),
    ...(s.tag.task ? [str('infinitary.task.key', s.tag.task)] : []),
    ...(computer ? [str('infinitary.computer', computer)] : []),
    ...(s.ok === null ? [] : [str('success', String(s.ok))]),
    ...(s.error ? [str('error_type', s.error)] : []),
  ]
  return {
    resourceLogs: [
      {
        resource: { attributes: [str('service.name', 'mcp-tap'), str('host.name', hostname())] },
        scopeLogs: [
          { scope: { name: 'event-tap' }, logRecords: [{ timeUnixNano: `${s.started}000000`, body: { stringValue: `${s.door}: ${input}` }, attributes }] },
        ],
      },
    ],
  }
}

/**
 * A `fetch` to Jungle that reports the tool calls in what it sends. It takes and
 * answers exactly what `fetch` does, so whatever already forwards to Jungle can
 * use it in place.
 */
export function createReportingFetch(opts: Omit<TapOptions, 'upstream'>) {
  const send = opts.fetch ?? fetch
  const tagger = createTagger()
  let sending = 0
  let lost = 0

  const dropped = () => {
    if (lost++ % 100 === 0) console.warn(`event-tap: ${lost} report(s) not delivered`)
  }

  function report(s: Seen): void {
    if (!opts.otlpUrl) return
    if (sending >= MAX_SENDING) return dropped()
    sending++
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (opts.token) headers.authorization = `Bearer ${opts.token}`
    Promise.resolve()
      .then(() =>
        send(opts.otlpUrl!, {
          method: 'POST',
          headers,
          body: JSON.stringify(otlpLog(s, Date.now())),
          signal: AbortSignal.timeout(3000),
        }),
      )
      .then((r) => {
        if (!r.ok) dropped()
      })
      .catch(dropped)
      .finally(() => sending--)
  }

  /** Passes `body` on chunk by chunk, reporting each call once its reply is seen. */
  function watch(body: ReadableStream<Uint8Array>, waiting: Seen[]): ReadableStream<Uint8Array> {
    const reader = body.getReader()
    const decoder = new TextDecoder()
    let head = ''
    let tail = ''
    let bytes = 0

    const settle = (s: Seen, ok: boolean | null, error: string | null) => {
      waiting.splice(waiting.indexOf(s), 1)
      report({ ...s, ok, bytes, error })
    }
    const finish = (error: string) => {
      const tooBig = head.length >= READ_CHARS
      for (const s of [...waiting]) {
        const ok = replyOk(head, s.call.msgId)
        if (ok !== null) settle(s, ok, null)
        // Too big to parse: an error flag is still visible at either end.
        else if (/"isError":\s*true/.test(head + tail)) settle(s, false, null)
        else settle(s, null, tooBig ? null : error)
      }
    }

    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read()
          if (done) {
            finish('no_reply')
            return controller.close()
          }
          bytes += value.byteLength
          const text = decoder.decode(value, { stream: true })
          tail = (tail + text).slice(-TAIL_CHARS)
          if (head.length < READ_CHARS) {
            head += text
            if (text.endsWith('\n') || text.endsWith('}') || text.endsWith(']')) {
              for (const s of [...waiting]) {
                const ok = replyOk(head, s.call.msgId)
                if (ok !== null) settle(s, ok, null)
              }
            }
          }
          controller.enqueue(value)
        } catch (e) {
          finish('broken_stream')
          controller.error(e)
        }
      },
      cancel(reason) {
        finish('caller_left')
        return reader.cancel(reason)
      },
    })
  }

  return async function reportingFetch(url: string, init: RequestInit): Promise<Response> {
    const raw = init.method === 'POST' && init.body ? (init.body as ArrayBuffer | string) : null
    const calls = raw ? toolCalls(typeof raw === 'string' ? raw : new TextDecoder().decode(raw)) : []
    if (!calls.length) return send(url, init)

    const session = new Headers(init.headers).get('mcp-session-id')
    const door = doorOf(new URL(url).pathname)
    const waiting: Seen[] = calls.map((call) => ({
      call,
      tag: tagger(session, call.args),
      session,
      door,
      started: Date.now(),
      ok: null,
      bytes: 0,
      error: null,
    }))

    let res: Response
    try {
      res = await send(url, init)
    } catch (e) {
      for (const s of waiting) report({ ...s, ok: false, error: 'gateway_unreachable' })
      throw e
    }
    if (res.status >= 400) {
      for (const s of waiting) report({ ...s, ok: false, error: `http_${res.status}` })
      return res
    }
    if (!res.body) {
      for (const s of waiting) report({ ...s, error: 'no_reply' })
      return res
    }
    return new Response(watch(res.body, waiting), {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    })
  }
}

/** The stand-alone form: a pass-through server in front of Jungle. */
export function createTap(opts: TapOptions) {
  const forward = createReportingFetch(opts)

  return async function tap(req: Request): Promise<Response> {
    const url = new URL(req.url)
    const headers = new Headers(req.headers)
    for (const h of DROP_REQUEST) headers.delete(h)
    const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.arrayBuffer()

    let res: Response
    try {
      res = await forward(opts.upstream + url.pathname + url.search, {
        method: req.method,
        headers,
        body,
        redirect: 'manual',
        signal: req.signal,
        // Bun: tool calls may outlast fetch's own five-minute limit.
        timeout: false,
      } as RequestInit)
    } catch {
      return new Response('event-tap: the gateway did not answer\n', { status: 502 })
    }

    const out = new Headers(res.headers)
    for (const h of DROP_RESPONSE) out.delete(h)
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: out })
  }
}
