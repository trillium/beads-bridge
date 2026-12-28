// Runs the tap (./tap.ts). Loopback only: MCP Jungle behind it takes no sign-in.
import { readFileSync } from 'node:fs'
import { createTap } from './tap'

// The project carries no Bun types.
declare const Bun: { serve(options: object): unknown }

const env = process.env
const port = Number(env.EVENT_TAP_PORT ?? 8336)
const upstream = env.EVENT_TAP_UPSTREAM ?? 'http://127.0.0.1:8338'
const otlpUrl = env.EVENT_TAP_OTLP_URL || null
const token = env.EVENT_TAP_TOKEN_FILE ? readFileSync(env.EVENT_TAP_TOKEN_FILE, 'utf8').trim() : null

// idleTimeout 0: a tool call may stay silent for minutes before it answers.
Bun.serve({ hostname: '127.0.0.1', port, idleTimeout: 0, fetch: createTap({ upstream, otlpUrl, token }) })
console.log(
  `event-tap on 127.0.0.1:${port} -> ${upstream}; ${otlpUrl ? 'reporting to the listener' : 'EVENT_TAP_OTLP_URL unset, reporting nothing'}`,
)
