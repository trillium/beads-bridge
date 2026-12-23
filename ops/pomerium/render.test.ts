// Intent: Pomerium is the MCP door. Each connector's public path gets its own
// Pomerium route and sign-in policy, and the tailnet hop sends it to the same
// MCP Jungle endpoint the bridge's door used (docs/pomerium-door.md).
import { describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as yaml from 'js-yaml'

const RENDER = join(import.meta.dir, 'render.py')

// The doors before this change: each bridge door file's public path and its
// Jungle upstream (src/routes/<name>.ts). /m2mini0/mcp is left out on purpose:
// it had no public route.
const DOORS: Record<string, string> = {
  '/jungle/mcp': '/mcp',
  '/chatgpt/mcp': '/v0/groups/chatgpt/mcp',
  '/grok/mcp': '/v0/groups/grok/mcp',
  '/gemini/mcp': '/v0/groups/gemini/mcp',
  '/infinitary/mcp': '/v0/groups/infinitary/mcp',
  '/claude/mcp': '/v0/groups/claude/mcp',
  '/duet/mcp': '/v0/groups/duet/mcp',
  '/dozer/mcp': '/v0/groups/dozer/mcp',
}

const key = () => randomBytes(32).toString('base64')
const urlSafeKey = () => randomBytes(32).toString('base64url')

function baseEnv(): Record<string, string> {
  return {
    MCP_HOST: 'mcp.example.com',
    AUTH_HOST: 'mcpauth.example.com',
    MCP_ALLOWED_EMAILS: 'owner@example.com,second@example.org',
    MCP_CLIENT_ID_DOMAINS: 'claude.ai,chatgpt.com',
    IDP_PROVIDER: 'github',
    IDP_CLIENT_ID: 'Iv1.0123456789abcdef',
    IDP_CLIENT_SECRET: urlSafeKey(),
    SHARED_SECRET: key(),
    COOKIE_SECRET: key(),
    POMERIUM_ADDRESS: '127.0.0.1:8445',
    POMERIUM_GRPC_ADDRESS: '127.0.0.1:5443',
    DATABROKER_DIR: '/var/lib/pomerium/databroker',
    CADDY_LOG_DIR: '/var/log/caddy',
    HOP_BIND_IP: '100.64.0.10',
    HOP_PORT: '8344',
    PROXY_TAILNET_IP: '100.64.0.20',
    JUNGLE_UPSTREAM: '127.0.0.1:8338',
    JUNGLE_HOP_KEY: urlSafeKey(),
  }
}

function render(env: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'pomerium-render-'))
  const envFile = join(dir, 'pomerium.env')
  writeFileSync(envFile, Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n') + '\n')
  const out = join(dir, 'out')
  const r = Bun.spawnSync(['python3', '-I', RENDER, envFile, out])
  const read = (name: string) => readFileSync(join(out, name), 'utf8')
  return { code: r.exitCode, stderr: r.stderr.toString(), out, read }
}

type Route = {
  from: string
  path: string
  to: string
  mcp: { server: { max_request_bytes: number } }
  set_request_headers: Record<string, string>
  policy: { allow: { and: Array<{ email: { in: string[] } }> } }
}

describe('ops/pomerium/render.py', () => {
  test('each door gets its own Pomerium route with the email policy and the hop key', () => {
    const env = baseEnv()
    const r = render(env)
    expect(r.code).toBe(0)
    const cfg = yaml.load(r.read('pomerium.yaml')) as { routes: Route[]; authenticate_service_url: string }
    expect(cfg.routes.map((x) => x.path).sort()).toEqual(Object.keys(DOORS).sort())
    for (const route of cfg.routes) {
      expect(route.from).toBe('https://mcp.example.com')
      expect(route.to).toBe('http://100.64.0.10:8344')
      expect(route.mcp.server.max_request_bytes).toBe(2 * 1024 * 1024)
      expect(route.set_request_headers['X-Jungle-Hop-Key']).toBe(env.JUNGLE_HOP_KEY)
      expect(route.policy.allow.and).toEqual([{ email: { in: ['owner@example.com', 'second@example.org'] } }])
    }
    expect(cfg.authenticate_service_url).toBe('https://mcpauth.example.com')
  })

  test('the tailnet hop sends each door to the Jungle endpoint its bridge door used', () => {
    const r = render(baseEnv())
    expect(r.code).toBe(0)
    const hop = r.read('hop.caddy')
    const mapped = Object.fromEntries(
      [...hop.matchAll(/handle (\/\S+) \{\n\s*rewrite \* (\S+)\n\s*reverse_proxy 127\.0\.0\.1:8338 /g)].map((m) => [m[1], m[2]]),
    )
    expect(mapped).toEqual(DOORS)
    expect(r.read('hop-key.caddy')).toContain('remote_ip 100.64.0.20\n')
  })

  // Found at the first live install: MCP Jungle refused the hop's forwarded
  // Host with 403 "invalid Host header", so no door reached a tool.
  test('the tailnet hop gives MCP Jungle its own address as Host on every door', () => {
    const r = render(baseEnv())
    expect(r.code).toBe(0)
    const blocks = r.read('hop.caddy').split(/\n\t\thandle (?=\/)/).slice(1)
    expect(blocks.map((b) => b.split(' ')[0]).sort()).toEqual(Object.keys(DOORS).sort())
    for (const block of blocks) {
      const proxy = block.slice(block.indexOf('reverse_proxy'), block.indexOf('\n\t\t\t}'))
      expect(proxy).toContain('\n\t\t\t\theader_up Host {upstream_hostport}\n')
    }
  })

  test('the public MCP host sends only the doors and the OAuth endpoints to Pomerium', () => {
    const r = render(baseEnv())
    expect(r.code).toBe(0)
    const line = r.read('public.caddy').split('\n').find((l) => l.trim().startsWith('@pomerium path '))
    const paths = line!.trim().split(/\s+/).slice(2)
    expect(paths.sort()).toEqual([
      ...Object.keys(DOORS),
      '/.well-known/oauth-protected-resource*',
      '/.well-known/oauth-authorization-server*',
      '/.pomerium/*',
    ].sort())
  })

  test('rendered files are owner-only and never hold Pomerium\'s own secrets', () => {
    const env = baseEnv()
    const r = render(env)
    expect(r.code).toBe(0)
    for (const name of ['pomerium.yaml', 'public.caddy', 'hop.caddy', 'hop-key.caddy']) {
      expect(statSync(join(r.out, name)).mode & 0o777).toBe(0o600)
      const text = r.read(name)
      for (const secret of ['SHARED_SECRET', 'COOKIE_SECRET', 'IDP_CLIENT_SECRET']) {
        expect(text).not.toContain(env[secret])
      }
    }
  })

  test('refuses one host name for both the doors and sign-in', () => {
    const r = render({ ...baseEnv(), AUTH_HOST: 'mcp.example.com' })
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('MCP_HOST and AUTH_HOST must differ')
    expect(existsSync(r.out)).toBe(false)
  })

  // Pomerium makes a random key when SHARED_SECRET is empty and cannot decode
  // URL-safe base64, so either would sign every connector out on restart.
  test.each([
    ['missing', ''],
    ['URL-safe base64', randomBytes(32).toString('base64url')],
    ['16 bytes', randomBytes(16).toString('base64')],
  ])('refuses a %s SHARED_SECRET', (_label, value) => {
    const r = render({ ...baseEnv(), SHARED_SECRET: value })
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('SHARED_SECRET')
    expect(r.stderr).not.toContain(value || 'unused')
    expect(existsSync(r.out)).toBe(false)
  })
})
