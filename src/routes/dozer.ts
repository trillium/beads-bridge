// Dozer front door: OAuth-gated proxy to the loopback MCPJungle `dozer` tool
// group — the tools that reach the Dozer firstmate and nothing else from the
// gateway (see `mcpjungle get group dozer`).
//
// Why a door of its own: Dozer's machine serves nothing to the tailnet or the
// internet (no Tailscale Serve or Funnel). The public edge reaches it the
// same way it reaches every other group — reverse proxy → this bridge →
// loopback MCPJungle → the group's servers — so Dozer needs only a group on
// the gateway and this path on the proxy, not a listener of its own. Which
// servers the group holds is gateway config, not code.
//
// Same boundaries as ./claude.ts — mechanism shared via
// `../lib/scoped-door`, boundary declared here:
// - Upstream is a loopback constant, never configurable off-loopback (the
//   shared factory asserts it on load).
// - Unauthenticated callers get the RFC 9728 challenge, never proxy traffic.
// - A token minted for any other door never opens /dozer/mcp and a dozer
//   token opens no other door (exact-audience equality).
import { BASE } from '../config'
import { dozerResource } from '../lib/oauth'
import { createScopedDoor } from '../lib/scoped-door'

export const mountOrder = -12

// Group endpoint shape is /v0/groups/{name}/mcp (see
// `mcpjungle create group --help`).
export const DOZER_UPSTREAM = 'http://127.0.0.1:8338/v0/groups/dozer/mcp'

const door = createScopedDoor({
  label: 'dozer',
  path: '/dozer/mcp',
  discoveryPath: '/.well-known/oauth-protected-resource/dozer/mcp',
  upstream: DOZER_UPSTREAM,
  accepts: (rec) => rec.resource === dozerResource(BASE),
})

export const dozerRouter = door.router

// Exported for the auth-gate regression tests (see scoped-doors.test.ts).
export const verifyDozerToken = door.verify
