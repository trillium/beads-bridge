# Pomerium as the MCP door

Pomerium
(https://www.pomerium.com, Core 0.34.4) signs connectors in and checks a
policy on every MCP request, and the doors lead straight to the MCP Jungle
gateway. The bridge stays one server inside Jungle, reached on loopback with
its service key, so its 49 tools and its pages are unchanged.

```
connector (ChatGPT, Claude, Grok, Gemini, Duet)
  │  https://<MCP host>/<door>/mcp            (bearer issued by Pomerium)
  ▼
public server: Caddy (TLS) ──► Pomerium (sign-in, per-route policy)
  │  http over the tailnet, X-Jungle-Hop-Key header
  ▼
Jungle machine: hop (Caddy) ──► MCP Jungle 127.0.0.1:8338 /v0/groups/<g>/mcp
                                   └─► beads-bridge 127.0.0.1:3737 /mcp (service key)
```

## Both paths run for now

Since 2.2.0 the bridge serves its own sign-in and doors again (2.0.0 had
removed them). The old host goes through the bridge's sign-in and the new host
goes through Pomerium. Do not remove the old path (step 8 below) until every
connector has moved and the owner says so.

## Files

Everything lives in `ops/pomerium/`:

| File | What it is |
| --- | --- |
| `doors.tsv` | The one list of doors: public path, Jungle endpoint, connector. |
| `render.py` | Renders all config from `doors.tsv` and one env file, checking every value first. |
| `pomerium.env.example` | The env file's keys with placeholders. The filled copy is a secret. |
| `systemd/override.conf` | Drop-in that hands the same env file to Pomerium's service. |
| `render.test.ts` | Checks the rendered routes, policies, hop mapping and refusals. |

`python3 -I ops/pomerium/render.py /etc/pomerium/pomerium.env OUT_DIR` writes,
each mode 0600:

| Output | Goes to |
| --- | --- |
| `pomerium.yaml` | `/etc/pomerium/config.yaml` on the public server (root:pomerium, 0640) |
| `public.caddy` | the public server's Caddy site for the MCP host and the sign-in host |
| `hop.caddy` | the hop's Caddyfile on the Jungle machine |
| `hop-key.caddy` | beside `hop.caddy` (it holds the hop key; 0600) |

## Doors

| Path | Jungle endpoint | Connector |
| --- | --- | --- |
| `/jungle/mcp` | `/mcp` (every server) | Claude, everything in Jungle |
| `/chatgpt/mcp` | `/v0/groups/chatgpt/mcp` | ChatGPT |
| `/grok/mcp` | `/v0/groups/grok/mcp` | Grok |
| `/gemini/mcp` | `/v0/groups/gemini/mcp` | Gemini |
| `/infinitary/mcp` | `/v0/groups/infinitary/mcp` | Infinitary's connector |
| `/claude/mcp` | `/v0/groups/claude/mcp` | Claude |
| `/duet/mcp` | `/v0/groups/duet/mcp` | Claude Duet, the fleet controller; its shell on every computer is intended |
| `/dozer/mcp` | `/v0/groups/dozer/mcp` | Dozer |

`/m2mini0/mcp` is gone. It never had a public route. To add a door, add a
line to `doors.tsv`, create the Jungle group, render, and reload both Caddys
and Pomerium.

## Who may use a door

Every route carries its own policy. By default each one allows the addresses
in `MCP_ALLOWED_EMAILS`. To narrow one door, edit its `policy` in the rendered
`pomerium.yaml`, or change `render.py` so that door gets its own list. Pomerium
policy language also matches the MCP tool name (`mcp_tool`), which can deny
one tool on one door. See Pomerium's MCP reference for the syntax.

A signed-in person who is not allowed gets a JSON-RPC "access denied" error.
Pomerium's authorize log records every MCP call with the email, MCP method and
tool name.

## Two things that differ from the old doors

- **One sign-in covers every allowed door.** Pomerium issues an MCP token per
  person, not per door. A token a connector holds opens every door that
  person's policy allows. The old bridge bound each token to one door. Narrow
  a door's policy if one connector must not reach another door's tools.
- **A signed-in browser can call the doors.** Pomerium also accepts its own
  session cookie. The config sets `cookie_same_site: lax`, so another site
  cannot make the browser send that cookie with a cross-site POST.

## Sign-in

Sign-in uses a GitHub OAuth app (any Pomerium identity provider works). Its
callback is `https://<AUTH_HOST>/oauth2/callback`. `AUTH_HOST` must be a
different name from `MCP_HOST`: Pomerium protects no route on its own sign-in
host. ChatGPT, Grok and Gemini register themselves (dynamic client
registration is turned on). Claude names itself by a client metadata URL, so
its domain is listed in `MCP_CLIENT_ID_DOMAINS`.

Turn off **Expire user access tokens** in the GitHub OAuth app's settings.
Every 10 minutes Pomerium reads each signed-in person's GitHub profile with
the GitHub token it stored at sign-in, and it deletes the sign-in when GitHub
refuses that token. Pomerium's GitHub provider never renews a GitHub token, so
with expiring tokens every connector is signed out 8 hours after it signed in.

Connector tokens live in Pomerium's file store (`DATABROKER_DIR`) and are
sealed with a key derived from `SHARED_SECRET`. They survive a restart or a
crash as long as both stay the same. A new `SHARED_SECRET` signs every
connector out. `render.py` refuses a missing or malformed one, because
Pomerium would otherwise make a random key at each start.

## The tailnet hop

MCP Jungle runs without sign-in, so the hop on the Jungle machine admits a
request only when it comes from the public server's tailnet address and
carries the hop key. It answers 403 to anyone else and 404 to any path that is
not a door. Before passing a request to Jungle it drops `Authorization`,
`Cookie`, the hop key and Pomerium's identity header, so nothing from the
connector reaches Jungle. It also sends Jungle's own address as `Host`:
MCP Jungle answers 403 "invalid Host header" to any other.

## Installing

Order matters: connectors keep working on the old path until the public site
switches, and the bridge loses its OAuth only after every connector has signed
in again through Pomerium.

1. Add a DNS A record for the sign-in host pointing at the public server.
2. Create the GitHub OAuth app with the callback above, and turn off
   Expire user access tokens (see Sign-in).
3. On the public server, install Pomerium from its apt repository
   (https://www.pomerium.com/docs/deploy/core) or from the `.deb` on its
   GitHub release page, checked against that release's checksums file. The
   package neither enables nor starts the service. Copy the filled env file to
   `/etc/pomerium/pomerium.env` (root, 0600), install the drop-in as
   `/etc/systemd/system/pomerium.service.d/override.conf`, and create
   `DATABROKER_DIR` owned by the `pomerium` user.
4. Render, install `pomerium.yaml` as `/etc/pomerium/config.yaml`, and start
   Pomerium (`systemctl enable --now pomerium`).
5. On the Jungle machine, run the hop beside the old proxy on its own port
   with `hop.caddy` and `hop-key.caddy`.
6. On the public server, replace the MCP host's Caddy site with
   `public.caddy` and reload Caddy. A `caddy validate` run as root creates the
   site's new log files owned by root; give them to the `caddy` user first,
   or the reload fails and Caddy keeps its old config.
7. Re-add each connector (ChatGPT, Claude, Grok, Gemini, Duet) and run one
   tool call through it.
8. When the owner says so, ship a release that removes the bridge's sign-in
   and doors (as 2.0.0 did), then retire the old proxy hop.

To undo before step 8, put the old Caddy site back and reload; the old hop is
still running. After step 8, also redeploy the bridge's previous release.

To move connectors one at a time instead, give Pomerium a new `MCP_HOST` with
its own DNS record, and in step 6 add `public.caddy` as new sites beside the
old one. Both addresses then work: the old one through the bridge's sign-in
and the old hop, the new one through Pomerium. Move one connector, check it,
move the rest, and only then do step 8 and remove the old site. Removing the
new sites and stopping Pomerium undoes it at any point before step 8.

## Licence and usage reports

Pomerium's source is Apache-2.0. Its official binaries and packages are under
the Pomerium Community Edition License 1.0, free for people and organisations
under US$10M revenue and under 100 staff. Official builds send usage reports
to Pomerium by default; the rendered config turns them off with the
`product_analytics: false` runtime flag
(https://www.pomerium.com/docs/reference/usage-data).

## Known gaps

- Pomerium serves OAuth authorization-server metadata only at the bare
  `/.well-known/oauth-authorization-server`. The old bridge also served it with
  the door path appended. Connectors that read the protected-resource metadata
  first (the documented order) find the bare path from there.
- The bridge's request-compat shim no longer sits in front of the doors. MCP
  Jungle answers sparse 2026 envelopes and backfilled ones the same way, so
  the shim changed nothing there; it still guards the bridge's own `/mcp`.
- Per-door MCP telemetry moved from the bridge's telemetry file to Pomerium's
  authorize log.
