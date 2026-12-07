// Scoped Infinitary front door: OAuth-gated proxy to the loopback MCPJungle
// `infinitary` tool group (the Infinitary MCP tools only — see `mcpjungle get
// group infinitary`), NOT the full gateway surface.
//
// Infinitary's connector connects here (https://<funnel-host>/infinitary/mcp)
// with a bridge OAuth token minted for the infinitary audience
// (`infinitaryResource(BASE)`); the bridge verifies the audience, strips the
// client bearer, and forwards to the group endpoint on loopback.
//
// Same boundaries as ./chatgpt.ts — mechanism shared via
// `../lib/scoped-door`, boundary declared here:
// - Upstream is a loopback constant, never configurable off-loopback (the
//   shared factory asserts it on load).
// - Unauthenticated callers get the RFC 9728 challenge, never proxy traffic.
// - A token minted for any other door never opens /infinitary/mcp and vice
//   versa (exact-audience equality).
// - Hot path is cheap: no JSON parsing, no body buffering — bytes stream
//   straight through (SSE GET streams included).
import { BASE } from '../config'
import { infinitaryResource } from '../lib/oauth'
import { createScopedDoor } from '../lib/scoped-door'

export const mountOrder = -12

// Loopback only by construction: a const, not config, so no deployment can
// aim the front door at a remote gateway. Group endpoint shape is
// /v0/groups/{name}/mcp (see `mcpjungle create group --help`).
export const INFINITARY_UPSTREAM = 'http://127.0.0.1:8338/v0/groups/infinitary/mcp'

const door = createScopedDoor({
  label: 'infinitary',
  path: '/infinitary/mcp',
  discoveryPath: '/.well-known/oauth-protected-resource/infinitary/mcp',
  upstream: INFINITARY_UPSTREAM,
  // Exact-audience equality: the whole rule, readable here.
  accepts: (rec) => rec.resource === infinitaryResource(BASE),
})

export const infinitaryRouter = door.router

// Exported for the auth-gate regression tests (see scoped-doors.test.ts).
export const verifyInfinitaryToken = door.verify
