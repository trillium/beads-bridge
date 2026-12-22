// /search/mcp: the bridge's second, small MCP endpoint. It serves exactly one
// tool, search_everywhere (src/lib/search-everywhere.ts), and nothing else.
//
// Why a second endpoint instead of one more tool on /mcp: the chatgpt, grok
// and gemini MCP Jungle groups include the beads-bridge server whole, so any
// tool on /mcp reaches them. Registered on Jungle as its own server (`search`,
// see ops/jungle-register-search.sh), this endpoint joins only the groups that
// list it — claude and duet.
//
// Gates, the same two kinds as /mcp, each exact:
// - The loopback service key (`toolKey`) on a true direct-loopback socket,
//   through the same `isLoopbackServiceCall` rule /mcp uses — this is how the
//   gateway calls it. Forwarded requests never pass that rule.
// - Otherwise OAuth with this endpoint's own audience (`searchResource`): a
//   token minted for /mcp or for any front door never opens it. Anonymous
//   callers get the RFC 9728 challenge naming this endpoint's metadata.
//
// Answers are bare: no heartbeat or relay footer, which belong to /mcp.
import { Router } from 'express'
import type { Request, Response } from 'express'
import { createMcpHandler, withMcpAuth } from 'mcp-handler'
import type { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { BASE } from '../config'
import { lookupAccess, searchResource } from '../lib/oauth'
import { withCredentialDiagnosis } from '../lib/auth-diagnosis'
import { withCompatRequest } from '../lib/mcp-compat'
import { withTelemetry } from '../lib/mcp-telemetry'
import { sendFetchResponse, toFetchRequest } from '../lib/express-fetch'
import { serverVersion } from '../lib/whoami'
import {
  SEARCH_DEFAULT_LIMIT,
  SEARCH_EVERYWHERE_DESCRIPTION,
  SEARCH_EVERYWHERE_TOOL,
  SEARCH_MAX_LIMIT,
  SEARCH_MAX_QUERY,
  SearchInputError,
  formatSearchEverywhere,
  searchEverywhere,
  type SearchEverywhereInput,
} from '../lib/search-everywhere'
import { withActivity } from '../lib/activity'
import { withFollowonScope } from '../lib/followons'
import { HEARTBEAT_CALLER_ANONYMOUS, HEARTBEAT_CALLER_LOOPBACK } from '../lib/heartbeat'
import { isLoopbackServiceCall, logLoopbackBearerMismatch } from './mcp'

export const mountOrder = -12
export const SEARCH_PATH = '/search/mcp'
export const searchRouter = Router()

const text = (t: string) => ({ type: 'text' as const, text: t })

export function registerSearchTools(server: McpServer): void {
  server.registerTool(
    SEARCH_EVERYWHERE_TOOL,
    {
      title: 'Search everywhere',
      description: SEARCH_EVERYWHERE_DESCRIPTION,
      inputSchema: z.object({
        query: z.string().min(1).max(SEARCH_MAX_QUERY).describe('Words to look for in Beads and Infinitary'),
        limit: z.number().int().min(1).max(SEARCH_MAX_LIMIT).optional().describe(`Rows per section (default ${SEARCH_DEFAULT_LIMIT}, max ${SEARCH_MAX_LIMIT})`),
        status: z.enum(['open', 'closed', 'all']).optional().describe('Keep rows with exactly this status (default all)'),
        updated_after: z.string().max(40).optional().describe('Exclusive lower bound on update time. RFC3339 UTC or YYYY-MM-DD (UTC midnight). Narrows beads and Infinitary cards.'),
        sections: z.array(z.enum(['beads', 'infinitary'])).min(1).max(2).optional().describe('Which halves to ask (default both)'),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (input: SearchEverywhereInput) => {
      try {
        return { content: [text(formatSearchEverywhere(await searchEverywhere(input)))] }
      } catch (e) {
        const msg = e instanceof SearchInputError ? e.message : `search_everywhere: ${e instanceof Error ? e.message : String(e)}`
        return { content: [text(msg)], isError: true as const }
      }
    },
  )
}

const searchHandler = createMcpHandler(registerSearchTools, {
  serverInfo: { name: 'beads-bridge-search', version: serverVersion() },
  capabilities: { tools: { listChanged: false } },
})

/** Exact-audience OAuth check for /search/mcp; exported for the gate tests. */
export function verifySearchToken(bearerToken?: string): { token: string; clientId: string; scopes: string[] } | undefined {
  if (!bearerToken) return undefined
  const rec = lookupAccess(bearerToken)
  if (!rec || rec.resource !== searchResource(BASE)) return undefined
  return { token: rec.token, clientId: rec.clientId, scopes: rec.scope }
}

const authedSearchHandler = withCredentialDiagnosis(withMcpAuth(
  searchHandler,
  (_req, bearerToken) => verifySearchToken(bearerToken),
  {
    required: true,
    resourceMetadataPath: '/.well-known/oauth-protected-resource/search/mcp',
    // Origin only: withMcpAuth appends resourceMetadataPath to the origin.
    resourceUrl: BASE,
  },
))

// withActivity puts each call on /live as /mcp's calls are. The follow-on
// scope only names the caller for it: this endpoint's tool reads no scope and
// its answers carry no footer.
const bareChain = withFollowonScope(
  withActivity(withTelemetry((fetchReq) => withCompatRequest(fetchReq).then((r) => searchHandler(r)))),
  () => HEARTBEAT_CALLER_LOOPBACK,
)
const authedChain = withFollowonScope(
  withActivity(withTelemetry((fetchReq) => withCompatRequest(fetchReq).then((r) => authedSearchHandler(r)))),
  (bearer) => (bearer ? (lookupAccess(bearer)?.clientId ?? HEARTBEAT_CALLER_ANONYMOUS) : HEARTBEAT_CALLER_ANONYMOUS),
)

// The loopback branch lives here, as on /mcp, because withMcpAuth sees only
// the Fetch request and so cannot check the socket peer.
searchRouter.all(SEARCH_PATH, async (req: Request, res: Response) => {
  const service = isLoopbackServiceCall(req)
  try {
    const out = await (service ? bareChain : authedChain)(toFetchRequest(req))
    if (!service) logLoopbackBearerMismatch(req, out.status, SEARCH_PATH, 're-register the gateway bearer (ops/jungle-register-bearer.sh re-registers search too), see docs/search-everywhere.md')
    await sendFetchResponse(res, out)
  } catch {
    res.status(500).json({ error: 'search handler failed' })
  }
})
