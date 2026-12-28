// Scoped Claude front door: OAuth-gated proxy to the loopback MCPJungle
// `claude` tool group (the beads-bridge and infinitary servers only — see
// `mcpjungle get group claude`), NOT the full gateway surface.
//
// Claude's custom connector connects here (https://<funnel-host>/claude/mcp)
// with a bridge OAuth token minted for the claude audience
// (`claudeResource(BASE)`); the bridge verifies the audience, strips the
// client bearer, and forwards to the group endpoint on loopback.
//
// Same boundaries as ./chatgpt.ts — mechanism shared via
// `../lib/scoped-door`, boundary declared here:
// - Upstream is a loopback constant, never configurable off-loopback (the
//   shared factory asserts it on load).
// - Unauthenticated callers get the RFC 9728 challenge, never proxy traffic.
// - A token minted for any other door never opens /claude/mcp and vice
//   versa (exact-audience equality).
// - Hot path is cheap: no JSON parsing, no body buffering — bytes stream
//   straight through (SSE GET streams included).
import { BASE } from '../config'
import { claudeResource } from '../lib/oauth'
import { createScopedDoor } from '../lib/scoped-door'

export const mountOrder = -12

// Loopback only by construction: a const, not config, so no deployment can
// aim the front door at a remote gateway. Group endpoint shape is
// /v0/groups/{name}/mcp (see `mcpjungle create group --help`).
export const CLAUDE_UPSTREAM = 'http://127.0.0.1:8338/v0/groups/claude/mcp'

const door = createScopedDoor({
  label: 'claude',
  path: '/claude/mcp',
  discoveryPath: '/.well-known/oauth-protected-resource/claude/mcp',
  upstream: CLAUDE_UPSTREAM,
  // Exact-audience equality: the whole rule, readable here.
  accepts: (rec) => rec.resource === claudeResource(BASE),
})

export const claudeRouter = door.router

// Exported for the auth-gate regression tests (see scoped-doors.test.ts).
export const verifyClaudeToken = door.verify
