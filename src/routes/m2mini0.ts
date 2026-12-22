// Per-machine m2mini0 front door: OAuth-gated proxy to the loopback MCPJungle
// `m2mini0` tool group (the m2mini0-shell server only — see
// `mcpjungle get group m2mini0`), NOT the full gateway surface.
//
// m2mini0-shell is stdio over ssh to m2mini0 (mewtwo), where a forced-command
// key runs a bridge into m2mini0's own loopback MCP Jungle (enterprise mode,
// its own client token), which serves one shell tool for that machine only.
//
// A Claude custom connector connects here (https://<host>/m2mini0/mcp) with a
// bridge OAuth token minted for the m2mini0 audience
// (`m2mini0Resource(BASE)`); the bridge verifies the audience, strips the
// client bearer, and forwards to the group endpoint on loopback.
//
// Same boundaries as ./claude.ts — mechanism shared via
// `../lib/scoped-door`, boundary declared here:
// - Upstream is a loopback constant, never configurable off-loopback (the
//   shared factory asserts it on load).
// - Unauthenticated callers get the RFC 9728 challenge, never proxy traffic.
// - A token minted for any other door never opens /m2mini0/mcp and vice
//   versa (exact-audience equality).
// - Hot path is cheap: no JSON parsing, no body buffering — bytes stream
//   straight through (SSE GET streams included).
import { BASE } from '../config'
import { m2mini0Resource } from '../lib/oauth'
import { createScopedDoor } from '../lib/scoped-door'

export const mountOrder = -12

// Loopback only by construction: a const, not config, so no deployment can
// aim the front door at a remote gateway. Group endpoint shape is
// /v0/groups/{name}/mcp (see `mcpjungle create group --help`).
export const M2MINI0_UPSTREAM = 'http://127.0.0.1:8338/v0/groups/m2mini0/mcp'

const door = createScopedDoor({
  label: 'm2mini0',
  path: '/m2mini0/mcp',
  discoveryPath: '/.well-known/oauth-protected-resource/m2mini0/mcp',
  upstream: M2MINI0_UPSTREAM,
  // Exact-audience equality: the whole rule, readable here.
  accepts: (rec) => rec.resource === m2mini0Resource(BASE),
})

export const m2mini0Router = door.router

// Exported for the auth-gate regression tests (see scoped-doors.test.ts).
export const verifyM2mini0Token = door.verify
