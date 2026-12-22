#!/bin/bash
# Register the bridge's /search/mcp endpoint (search_everywhere) on the
# MCPJungle gateway as its own server, `search`, and add it to the claude and
# duet tool groups only.
#
# WHY A SEPARATE SERVER: the chatgpt, grok and gemini groups include the
# beads-bridge server (/mcp) whole, so search_everywhere lives on its own
# endpoint and reaches exactly the groups that name the `search` server.
#
# WHEN TO RUN: once after deploying a bridge that serves /search/mcp (1.14.0
# or later). After a service key rotation, ops/jungle-register-bearer.sh runs
# it again by itself whenever the gateway holds the `search` server. Registry
# changes reach new MCP sessions without a gateway or bridge restart
# (docs/jungle-gateway-refresh.md).
#
# WHAT IT DOES: force-registers `search` with the bridge's live service key
# (read from the 0600 key file, never printed: same handling as
# ops/jungle-register-bearer.sh), adds `search` to each target group's
# included_servers while keeping everything else the group holds, then
# verifies over the groups' own MCP endpoints that claude and duet list
# search__search_everywhere and that chatgpt, grok and gemini do not.
#
# The duet group's servers are also kept in a file on the gateway host
# (DUET_GROUP_FILE, docs/jungle-gateway.md "Claude Duet doorway"), which the
# next `mcpjungle update group -c` applies whole; the script adds `search`
# there too, so that update does not drop it. A group whose servers after the
# update are not all the ones it held before is an error.
#
# SAFE TO RE-RUN any time: registering is idempotent and a group that already
# names `search` is left as it is.
set -euo pipefail
umask 077

REGISTRY="${JUNGLE_REGISTRY:-http://127.0.0.1:8338}"
SEARCH_URL="${BRIDGE_SEARCH_URL:-http://127.0.0.1:3737/search/mcp}"
TOOLKEY_PATH="${TOOLKEY_PATH:-$HOME/.config/beads-bridge/beads-bridge-toolkey}"
[[ -f "$TOOLKEY_PATH" ]] || TOOLKEY_PATH="$HOME/.config/pai/beads-bridge-toolkey"
DUET_GROUP_FILE="${DUET_GROUP_FILE:-$HOME/.local/share/mcpjungle/duet/group-duet.json}"
SERVER=search
TARGET_GROUPS=(claude duet)
OTHER_GROUPS=(chatgpt grok gemini)

if ! command -v mcpjungle >/dev/null 2>&1; then
  echo "error: mcpjungle not on PATH" >&2
  exit 1
fi
if [[ ! -f "$TOOLKEY_PATH" ]]; then
  echo "error: no service key at $TOOLKEY_PATH" >&2
  exit 1
fi
if ! curl -sf "$REGISTRY/health" >/dev/null 2>&1; then
  echo "error: jungle gateway not healthy at $REGISTRY" >&2
  exit 1
fi

TOOLKEY="$(cat "$TOOLKEY_PATH")"
TOOLKEY="${TOOLKEY%"${TOOLKEY##*[![:space:]]}"}"
if [[ -z "$TOOLKEY" ]]; then
  echo "error: service key at $TOOLKEY_PATH is empty" >&2
  exit 1
fi

WORK="$(mktemp -d "${TMPDIR:-/tmp}/jungle-search.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
CONF="$WORK/server.json"
TOOLKEY="$TOOLKEY" SEARCH_URL="$SEARCH_URL" SERVER="$SERVER" python3 - "$CONF" <<'EOF'
import json, os, sys
with open(sys.argv[1], 'w') as f:
    json.dump({
        "name": os.environ["SERVER"],
        "transport": "streamable_http",
        "url": os.environ["SEARCH_URL"],
        "bearer_token": os.environ["TOOLKEY"],
        "session_mode": "stateless",
    }, f)
EOF
TOOLKEY=""
mcpjungle register --force -c "$CONF" --registry "$REGISTRY"
rm -f "$CONF"

for group in "${TARGET_GROUPS[@]}"; do
  curl -sf -m 10 "$REGISTRY/api/v0/tool-groups/$group" > "$WORK/$group.json" \
    || { echo "error: no $group group at $REGISTRY (create it first, see docs/jungle-gateway.md)" >&2; exit 1; }
  # Keep the group's own fields; add the server only when it is missing
  # (exit 3: already there).
  rc=0
  SERVER="$SERVER" python3 - "$WORK/$group.json" "$WORK/$group.new.json" <<'EOF' || rc=$?
import json, os, sys
g = json.load(open(sys.argv[1]))
servers = list(g.get("included_servers") or [])
if os.environ["SERVER"] in servers:
    sys.exit(3)
conf = {"name": g["name"], "description": g.get("description", ""), "included_servers": servers + [os.environ["SERVER"]]}
for key in ("included_tools", "excluded_tools"):
    if g.get(key):
        conf[key] = g[key]
json.dump(conf, open(sys.argv[2], "w"))
EOF
  case "$rc" in
    0)
      mcpjungle update group -c "$WORK/$group.new.json" --registry "$REGISTRY"
      curl -sf -m 10 "$REGISTRY/api/v0/tool-groups/$group" > "$WORK/$group.after.json" \
        || { echo "error: could not read the $group group back after the update" >&2; exit 1; }
      python3 - "$WORK/$group.json" "$WORK/$group.after.json" <<'EOF' \
        || { echo "error: the $group group lost servers in the update; restore it from $WORK/$group.json" >&2; trap - EXIT; exit 1; }
import json, sys
before = set(json.load(open(sys.argv[1])).get("included_servers") or [])
after = set(json.load(open(sys.argv[2])).get("included_servers") or [])
lost = sorted(before - after)
if lost:
    print("lost: " + ", ".join(lost), file=sys.stderr)
    sys.exit(1)
EOF
      echo "$group: added $SERVER, kept $(python3 -c 'import json,sys; print(", ".join(json.load(open(sys.argv[1])).get("included_servers") or []))' "$WORK/$group.json")"
      ;;
    3) echo "$group: already holds $SERVER" ;;
    *) echo "error: could not read the $group group's configuration" >&2; exit 1 ;;
  esac
done

if [[ -f "$DUET_GROUP_FILE" ]]; then
  rc=0
  SERVER="$SERVER" python3 - "$DUET_GROUP_FILE" <<'EOF' || rc=$?
import json, os, sys
path = sys.argv[1]
g = json.load(open(path))
servers = list(g.get("included_servers") or [])
if os.environ["SERVER"] in servers:
    sys.exit(3)
g["included_servers"] = servers + [os.environ["SERVER"]]
with open(path + ".new", "w") as f:
    json.dump(g, f, indent=2)
    f.write("\n")
os.replace(path + ".new", path)
EOF
  case "$rc" in
    0) echo "duet group file: added $SERVER to $DUET_GROUP_FILE" ;;
    3) echo "duet group file: already holds $SERVER" ;;
    *) echo "error: could not update $DUET_GROUP_FILE" >&2; exit 1 ;;
  esac
else
  echo "duet group file: none at $DUET_GROUP_FILE"
fi

echo "--- verify ---"
# A group's tools as an MCP client sees them (initialize, then tools/list).
group_tools() {
  python3 - "$REGISTRY/v0/groups/$1/mcp" <<'EOF'
import json, sys, urllib.request
url = sys.argv[1]
def post(body, session=None):
    headers = {"content-type": "application/json", "accept": "application/json, text/event-stream"}
    if session:
        headers["mcp-session-id"] = session
    req = urllib.request.Request(url, data=json.dumps(body).encode(), headers=headers)
    with urllib.request.urlopen(req, timeout=20) as r:
        raw = r.read().decode()
        sid = r.headers.get("mcp-session-id")
    data = [l[5:].strip() for l in raw.splitlines() if l.startswith("data:")]
    return json.loads(data[-1] if data else raw), sid
init, sid = post({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "jungle-register-search", "version": "1"}}})
listed, _ = post({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}}, sid)
for t in listed["result"]["tools"]:
    print(t["name"])
EOF
}
fail=0
for group in "${TARGET_GROUPS[@]}"; do
  if group_tools "$group" | grep -qx "${SERVER}__search_everywhere"; then
    echo "$group: lists ${SERVER}__search_everywhere"
  else
    echo "error: $group does not list ${SERVER}__search_everywhere" >&2
    fail=1
  fi
done
for group in "${OTHER_GROUPS[@]}"; do
  if ! curl -sf -m 10 "$REGISTRY/api/v0/tool-groups/$group" >/dev/null 2>&1; then
    echo "$group: no such group here"
    continue
  fi
  if group_tools "$group" | grep -q '__search_everywhere$'; then
    echo "error: $group lists search_everywhere; it must not" >&2
    fail=1
  else
    echo "$group: does not list search_everywhere"
  fi
done
exit "$fail"
