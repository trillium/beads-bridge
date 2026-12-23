#!/usr/bin/env python3
"""Render the Pomerium MCP door from doors.tsv and one env file.

Usage: python3 -I ops/pomerium/render.py ENV_FILE OUT_DIR

Writes, each mode 0600 (see docs/pomerium-door.md for where each goes):
  pomerium.yaml    Pomerium's config on the public server
  public.caddy     the public Caddy sites for the MCP host and the sign-in host
  hop.caddy        the tailnet hop in front of MCP Jungle
  hop-key.caddy    the hop's admission matcher (holds the hop key)

Every value is checked before anything is written, so a missing or malformed
setting fails here instead of as a half-working door. Pomerium's own secrets
(SHARED_SECRET, COOKIE_SECRET, IDP_CLIENT_ID, IDP_CLIENT_SECRET) must be in the
env file too: Pomerium reads them from its environment, so they are checked
but never copied into the rendered files.
"""
import base64
import binascii
import ipaddress
import json
import os
import re
import sys
import urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
DOORS_FILE = os.path.join(HERE, "doors.tsv")

HOST_RE = re.compile(r"^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:[0-9]{1,5})?$")
HOSTPORT_RE = re.compile(r"^[a-z0-9.-]+:[0-9]{1,5}$")
EMAIL_RE = re.compile(r"^[^@\s\"',]+@[^@\s\"',]+\.[^@\s\"',]+$")
DOMAIN_RE = re.compile(r"^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$")
# The key lands unquoted-safe in YAML and inside a quoted Caddy matcher, so
# only URL-safe base64 characters are allowed.
HOP_KEY_RE = re.compile(r"^[A-Za-z0-9_-]{32,}$")
PATH_RE = re.compile(r"^/[a-z0-9/_-]+$")
IDP_RE = re.compile(r"^[a-z0-9_-]+$")

POMERIUM_SECRETS = ("SHARED_SECRET", "COOKIE_SECRET", "IDP_CLIENT_ID", "IDP_CLIENT_SECRET")
# Pomerium decodes these two with standard base64 and, when either is empty,
# silently makes a random one at start-up: connector tokens are sealed with a
# key derived from SHARED_SECRET, so a missing key would sign every connector
# out on each restart.
POMERIUM_KEYS = ("SHARED_SECRET", "COOKIE_SECRET")

# Pomerium buffers an MCP request body to read the method and tool name, and
# refuses bodies over this size. Its default is 4 KiB, far below a bead body;
# 2 MiB matches the bridge's own JSON body limit (src/server.ts).
MAX_REQUEST_BYTES = 2 * 1024 * 1024

AUTHORIZE_LOG_FIELDS = [
    "request-id", "method", "host", "path", "ip", "email", "user",
    "mcp-method", "mcp-tool",
]


class RenderError(Exception):
    pass


def read_env(path):
    env = {}
    with open(path, encoding="utf-8") as fh:
        for n, raw in enumerate(fh, 1):
            line = raw.strip()
            if not line or line.startswith("#"):
                continue
            if "=" not in line:
                raise RenderError(f"{path}:{n}: expected KEY=VALUE")
            key, value = line.split("=", 1)
            key = key.strip()
            value = value.strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
                value = value[1:-1]
            env[key] = value
    return env


def read_doors(path=DOORS_FILE):
    doors = []
    with open(path, encoding="utf-8") as fh:
        for n, raw in enumerate(fh, 1):
            line = raw.rstrip("\n")
            if not line.strip() or line.startswith("#"):
                continue
            cols = line.split("\t")
            if len(cols) != 3:
                raise RenderError(f"{path}:{n}: expected path<TAB>upstream<TAB>connector")
            public, upstream, connector = (c.strip() for c in cols)
            for p in (public, upstream):
                if not PATH_RE.match(p):
                    raise RenderError(f"{path}:{n}: bad path {p!r}")
            doors.append({"path": public, "upstream": upstream, "connector": connector})
    paths = [d["path"] for d in doors]
    if len(set(paths)) != len(paths):
        raise RenderError(f"{path}: a public path is listed twice")
    if not doors:
        raise RenderError(f"{path}: no doors listed")
    return doors


def need(env, key, pattern=None, what=None, secret=False):
    value = env.get(key, "")
    if not value:
        raise RenderError(f"{key} is missing or empty")
    if pattern is not None and not pattern.match(value):
        raise RenderError(f"{key} is not {what}: {'(hidden)' if secret else value}")
    return value


def need_ip(env, key):
    value = need(env, key)
    try:
        ipaddress.ip_address(value)
    except ValueError:
        raise RenderError(f"{key} is not an IP address: {value}")
    return value


def need_list(env, key, pattern, what):
    items = [x.strip() for x in env.get(key, "").split(",") if x.strip()]
    if not items:
        raise RenderError(f"{key} is missing or empty")
    for item in items:
        if not pattern.match(item):
            raise RenderError(f"{key} has an entry that is not {what}: {item}")
    return items


def settings(env):
    s = {
        "mcp_host": need(env, "MCP_HOST", HOST_RE, "a host name"),
        "auth_host": need(env, "AUTH_HOST", HOST_RE, "a host name"),
        "emails": need_list(env, "MCP_ALLOWED_EMAILS", EMAIL_RE, "an email address"),
        "client_id_domains": need_list(env, "MCP_CLIENT_ID_DOMAINS", DOMAIN_RE, "a domain"),
        "pomerium_address": need(env, "POMERIUM_ADDRESS", HOSTPORT_RE, "host:port"),
        "grpc_address": need(env, "POMERIUM_GRPC_ADDRESS", HOSTPORT_RE, "host:port"),
        "idp_provider": need(env, "IDP_PROVIDER", IDP_RE, "a Pomerium provider name"),
        "idp_provider_url": env.get("IDP_PROVIDER_URL", ""),
        "databroker_dir": need(env, "DATABROKER_DIR"),
        "caddy_log_dir": need(env, "CADDY_LOG_DIR"),
        "hop_bind": need_ip(env, "HOP_BIND_IP"),
        "hop_port": need(env, "HOP_PORT", re.compile(r"^[0-9]{1,5}$"), "a port"),
        "proxy_ip": need_ip(env, "PROXY_TAILNET_IP"),
        "jungle_upstream": need(env, "JUNGLE_UPSTREAM", HOSTPORT_RE, "host:port"),
        "hop_key": need(env, "JUNGLE_HOP_KEY", HOP_KEY_RE, "at least 32 URL-safe base64 characters", secret=True),
    }
    # Pomerium turns authentication off for every route on its sign-in host,
    # so the MCP doors must live on another name.
    if s["mcp_host"] == s["auth_host"]:
        raise RenderError("MCP_HOST and AUTH_HOST must differ: Pomerium serves no protected route on its sign-in host")
    for key in ("databroker_dir", "caddy_log_dir"):
        if not s[key].startswith("/") or re.search(r"[\"'\\\n\t{}]", s[key]):
            raise RenderError(f"{key.upper()} must be an absolute path without quotes, backslashes or braces")
    if s["idp_provider_url"] and not re.match(r"^https?://[^\s\"']+$", s["idp_provider_url"]):
        raise RenderError("IDP_PROVIDER_URL is not a URL")
    for key in POMERIUM_SECRETS:
        if not env.get(key):
            raise RenderError(f"{key} is missing or empty (Pomerium reads it from the same env file)")
    for key in POMERIUM_KEYS:
        try:
            raw = base64.b64decode(env[key], validate=True)
        except (binascii.Error, ValueError):
            raw = b""
        if len(raw) != 32:
            raise RenderError(f"{key} must be 32 random bytes in standard base64 (head -c 32 /dev/urandom | base64)")
    return s


def q(value):
    # A JSON string is a valid YAML scalar, which keeps any value from being
    # read as YAML syntax.
    return json.dumps(value)


def render_pomerium(s, doors):
    hop = f"{s['hop_bind']}:{s['hop_port']}"
    lines = [
        "# Generated by ops/pomerium/render.py from ops/pomerium/doors.tsv and the",
        "# env file. Do not edit this copy; change the inputs and render again.",
        f"address: {q(s['pomerium_address'])}",
        f"grpc_address: {q(s['grpc_address'])}",
        "# Caddy terminates TLS in front of Pomerium and is the one trusted hop.",
        "insecure_server: true",
        "xff_num_trusted_hops: 1",
        f"authenticate_service_url: {q('https://' + s['auth_host'])}",
        "# Lax keeps a signed-in browser's cookie off cross-site POSTs to the doors.",
        "cookie_same_site: \"lax\"",
        f"idp_provider: {q(s['idp_provider'])}",
    ]
    if s["idp_provider_url"]:
        lines.append(f"idp_provider_url: {q(s['idp_provider_url'])}")
    lines += [
        "# File storage keeps sign-ins and connector tokens across restarts.",
        "databroker_storage_type: \"file\"",
        f"databroker_storage_connection_string: {q('file://' + urllib.parse.quote(s['databroker_dir']))}",
        "runtime_flags:",
        "  # ChatGPT, Grok and Gemini register themselves (RFC 7591).",
        "  mcp_dynamic_client_registration: true",
        "  # Official builds report usage to Pomerium every 12 hours unless this",
        "  # is off (docs/pomerium-door.md, Licence and usage reports).",
        "  product_analytics: false",
        "# Claude identifies itself by a client metadata URL on these domains.",
        f"mcp_allowed_client_id_domains: [{', '.join(q(d) for d in s['client_id_domains'])}]",
        f"authorize_log_fields: [{', '.join(q(f) for f in AUTHORIZE_LOG_FIELDS)}]",
        "routes:",
    ]
    for d in doors:
        lines += [
            f"  # {d['path']} -> MCP Jungle {d['upstream']} ({d['connector']})",
            f"  - from: {q('https://' + s['mcp_host'])}",
            f"    path: {q(d['path'])}",
            f"    to: {q('http://' + hop)}",
            "    mcp:",
            "      server:",
            f"        max_request_bytes: {MAX_REQUEST_BYTES}",
            "    # Streams and long tool calls stay open as they did through the bridge.",
            "    timeout: 0s",
            "    idle_timeout: 0s",
            "    set_request_headers:",
            f"      X-Jungle-Hop-Key: {q(s['hop_key'])}",
            "    policy:",
            "      allow:",
            "        and:",
            "          - email:",
            f"              in: [{', '.join(q(e) for e in s['emails'])}]",
        ]
    return "\n".join(lines) + "\n"


def caddy_log(s, name):
    return [
        "\tlog {",
        f"\t\toutput file \"{s['caddy_log_dir']}/{name}.log\" {{",
        "\t\t\troll_size 10MiB",
        "\t\t\troll_keep 5",
        "\t\t}",
        "\t\tformat filter {",
        "\t\t\twrap json",
        "\t\t\tfields {",
        "\t\t\t\trequest>headers delete",
        "\t\t\t\trequest>uri query {",
        "\t\t\t\t\tdelete code",
        "\t\t\t\t\tdelete state",
        "\t\t\t\t}",
        "\t\t\t}",
        "\t\t}",
        "\t}",
    ]


def caddy_headers():
    return [
        "\theader {",
        "\t\tStrict-Transport-Security \"max-age=31536000\"",
        "\t\tX-Robots-Tag \"noindex, nofollow, noarchive\"",
        "\t\t-Server",
        "\t}",
    ]


def render_public(s, doors):
    paths = " ".join(d["path"] for d in doors)
    proxy = [
        f"\t\treverse_proxy {s['pomerium_address']} {{",
        "\t\t\tflush_interval -1",
        "\t\t}",
    ]
    lines = [
        "# Generated by ops/pomerium/render.py; do not edit this copy.",
        "# The MCP host: only the doors and Pomerium's OAuth endpoints reach",
        "# Pomerium; every other path is answered here with 404.",
        f"{s['mcp_host']} {{",
        *caddy_headers(),
        "",
        f"\t@pomerium path {paths} /.well-known/oauth-protected-resource* /.well-known/oauth-authorization-server* /.pomerium/*",
        "\thandle @pomerium {",
        *proxy,
        "\t}",
        "\thandle {",
        "\t\trespond \"Not found\" 404",
        "\t}",
        "",
        *caddy_log(s, "mcpjungle"),
        "}",
        "",
        "# The sign-in host: Pomerium's authenticate service, all paths.",
        f"{s['auth_host']} {{",
        *caddy_headers(),
        "",
        "\thandle {",
        *proxy,
        "\t}",
        "",
        *caddy_log(s, "mcpauth"),
        "}",
    ]
    return "\n".join(lines) + "\n"


def render_hop(s, doors):
    lines = [
        "# Generated by ops/pomerium/render.py; do not edit this copy.",
        "# Tailnet hop from Pomerium to MCP Jungle. Jungle runs in development",
        "# mode with no sign-in, so this listener admits only Pomerium: the",
        "# request must come from Pomerium's tailnet address and carry the hop",
        "# key (both checked by the @pomerium matcher in hop-key.caddy).",
        f"http://:{s['hop_port']} {{",
        f"\tbind {s['hop_bind']}",
        "\timport hop-key.caddy",
        "",
        "\thandle @pomerium {",
    ]
    for d in doors:
        lines += [
            f"\t\t# {d['connector']}",
            f"\t\thandle {d['path']} {{",
            f"\t\t\trewrite * {d['upstream']}",
            f"\t\t\treverse_proxy {s['jungle_upstream']} {{",
            "\t\t\t\t# MCP Jungle answers 403 to any Host but its own address",
            "\t\t\t\t# (\"invalid Host header\"), so send it the upstream's.",
            "\t\t\t\theader_up Host {upstream_hostport}",
            "\t\t\t\theader_up -Authorization",
            "\t\t\t\theader_up -Cookie",
            "\t\t\t\theader_up -X-Jungle-Hop-Key",
            "\t\t\t\theader_up -X-Pomerium-Jwt-Assertion",
            "\t\t\t\tflush_interval -1",
            "\t\t\t}",
            "\t\t}",
        ]
    lines += [
        "\t\thandle {",
        "\t\t\trespond \"Not found\" 404",
        "\t\t}",
        "\t}",
        "\thandle {",
        "\t\trespond \"Forbidden\" 403",
        "\t}",
        "}",
    ]
    return "\n".join(lines) + "\n"


def render_hop_key(s):
    return "\n".join([
        "# Generated by ops/pomerium/render.py. Secret: keep mode 0600, never commit.",
        "@pomerium {",
        f"\tremote_ip {s['proxy_ip']}",
        f"\theader X-Jungle-Hop-Key \"{s['hop_key']}\"",
        "}",
    ]) + "\n"


def render_all(env, doors):
    s = settings(env)
    return {
        "pomerium.yaml": render_pomerium(s, doors),
        "public.caddy": render_public(s, doors),
        "hop.caddy": render_hop(s, doors),
        "hop-key.caddy": render_hop_key(s),
    }


def main(argv):
    if len(argv) != 3:
        print(__doc__.strip().splitlines()[2], file=sys.stderr)
        return 2
    env_file, out_dir = argv[1], argv[2]
    try:
        files = render_all(read_env(env_file), read_doors())
    except (RenderError, OSError) as e:
        print(f"render.py: {e}", file=sys.stderr)
        return 1
    os.makedirs(out_dir, mode=0o700, exist_ok=True)
    for name, text in files.items():
        path = os.path.join(out_dir, name)
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(text)
        os.chmod(path, 0o600)
        print(path)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
