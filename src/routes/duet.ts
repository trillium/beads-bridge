// Claude Duet front door: OAuth-gated proxy to the loopback MCPJungle `duet`
// tool group (a trimmed set for Claude Duet, see `mcpjungle get group duet`),
// NOT the full gateway surface that /jungle/mcp serves.
//
// A Claude custom connector connects here (https://<host>/duet/mcp) with a
// bridge OAuth token minted for the duet audience (`duetResource(BASE)`); the
// bridge verifies the audience, strips the client bearer, and forwards to the
// group endpoint on loopback. Which servers the group holds is gateway config
// (~/.local/share/mcpjungle/duet/group-duet.json), not code.
//
// Same boundaries as ./claude.ts, mechanism shared via `../lib/scoped-door`:
// - Upstream is a loopback constant, never configurable off-loopback (the
//   shared factory asserts it on load).
// - Unauthenticated callers get the RFC 9728 challenge, never proxy traffic.
// - A token minted for any other door never opens /duet/mcp and vice versa
//   (exact-audience equality).
// - Hot path is cheap: no JSON parsing, no body buffering; bytes stream
//   straight through (SSE GET streams included).
import { BASE } from '../config'
import { duetResource } from '../lib/oauth'
import { createScopedDoor } from '../lib/scoped-door'

export const mountOrder = -12

// Loopback only by construction. Group endpoint shape is /v0/groups/{name}/mcp.
export const DUET_UPSTREAM = 'http://127.0.0.1:8338/v0/groups/duet/mcp'

const door = createScopedDoor({
  label: 'duet',
  path: '/duet/mcp',
  discoveryPath: '/.well-known/oauth-protected-resource/duet/mcp',
  upstream: DUET_UPSTREAM,
  // Exact-audience equality: the whole rule, readable here.
  accepts: (rec) => rec.resource === duetResource(BASE),
})

export const duetRouter = door.router

// Exported for the auth-gate regression tests (see scoped-doors.test.ts).
export const verifyDuetToken = door.verify
