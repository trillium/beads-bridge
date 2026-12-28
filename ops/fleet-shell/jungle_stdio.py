#!/usr/bin/python3
"""Bridge stdio MCP to the shell Jungle on 127.0.0.1:8342, adding the client token.

Infinitary starts this as its MCP server "Fleet shell"; mini0's gateway runs it over ssh.
Each door reads its own token from ~/.config/fleet-shell/ and never prints it. Every tools/call
appends one line (time, door, call_id, tool, duration, status; no arguments) to calls.jsonl.
It also stamps each tools/call with params._meta "fleet-shell/door" and "fleet-shell/call_id", which
MCPJungle 0.4.6 passes to the stdio server unchanged; fleet_shell_mcp.py logs them in tool-calls.jsonl.
Python 3.9 stdlib only.
"""
import json, os, secrets, sys, threading, time, urllib.request, urllib.error

URL = os.environ.get("FLEET_SHELL_JUNGLE", "http://127.0.0.1:8342/mcp")
# Two doors reach this script, each with its own Jungle client so a call traces to one door.
# sshd sets SSH_CONNECTION only for mini0's gateway (forced command); Infinitary's app starts
# the script directly. A missing token file stops the script rather than falling back to the
# other door's token, which would blur the very split this exists for.
DOOR = "mini0-ssh" if os.environ.get("SSH_CONNECTION") else "infinitary-app"
TOKEN = open(os.path.expanduser(
    "~/.config/fleet-shell/" + ("mini0-gateway.token" if DOOR == "mini0-ssh" else "infinitary.token"))).read().strip()
CALLS_LOG = os.path.expanduser("~/.local/share/fleet-shell/calls.jsonl")
session = None
out_lock = threading.Lock()


def emit(o):
    with out_lock:
        sys.stdout.write(json.dumps(o) + "\n")
        sys.stdout.flush()


def stamp(msg):
    """Add this door and a new call id to a tools/call's _meta; returns the id.

    The caller's other _meta keys stay. The two fleet-shell keys are always
    ours, so a caller cannot name another door in the log.
    """
    if msg.get("method") != "tools/call":
        return None
    params = msg.get("params")
    if not isinstance(params, dict):
        return None
    call_id = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime()) + "-" + secrets.token_hex(2)
    meta = params.get("_meta")
    meta = dict(meta) if isinstance(meta, dict) else {}
    meta["fleet-shell/door"] = DOOR
    meta["fleet-shell/call_id"] = call_id
    params["_meta"] = meta
    return call_id


def log_call(msg, t0, status, call_id=None):
    if msg.get("method") != "tools/call":
        return
    try:
        line = {"time": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(t0)), "door": DOOR,
                "call_id": call_id, "tool": (msg.get("params") or {}).get("name"),
                "duration_ms": int((time.time() - t0) * 1000), "status": status}
        fd = os.open(CALLS_LOG, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
        try:
            os.write(fd, (json.dumps(line) + "\n").encode())
        finally:
            os.close(fd)
    except Exception:
        pass  # logging must never fail a call


def post(msg):
    t0 = time.time()
    status = None
    call_id = stamp(msg)
    try:
        status = post_inner(msg)
    finally:
        log_call(msg, t0, status or "no_answer", call_id)


def post_inner(msg):
    global session
    h = {"Authorization": "Bearer " + TOKEN, "Content-Type": "application/json",
         "Accept": "application/json, text/event-stream"}
    if session:
        h["Mcp-Session-Id"] = session
    req = urllib.request.Request(URL, json.dumps(msg).encode(), h, method="POST")
    try:
        r = urllib.request.urlopen(req, timeout=75)
    except urllib.error.HTTPError as e:
        if "id" in msg:
            emit({"jsonrpc": "2.0", "id": msg["id"], "error": {"code": -32000, "message": "jungle http %d" % e.code}})
        return "http_%d" % e.code
    except Exception as e:
        if "id" in msg:
            emit({"jsonrpc": "2.0", "id": msg["id"], "error": {"code": -32000, "message": "jungle unreachable"}})
        return "unreachable"
    sid = r.headers.get("Mcp-Session-Id")
    if sid:
        session = sid
    ctype = r.headers.get("Content-Type", "")
    body = r.read().decode("utf-8", "replace")
    status = "ok"
    answers = []
    if "text/event-stream" in ctype:
        for line in body.splitlines():
            if line.startswith("data:") and line[5:].strip():
                answers.append(json.loads(line[5:]))
    elif body.strip():
        answers.append(json.loads(body))
    for a in answers:
        if "error" in a:
            status = "rpc_error"
        elif (a.get("result") or {}).get("isError"):
            status = "tool_error"
        emit(a)
    return status


def main():
    threads = []
    first = True
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        msg = json.loads(line)
        if first or msg.get("method") == "initialize":
            post(msg); first = False  # session id must exist before later calls
        else:
            t = threading.Thread(target=post, args=(msg,), daemon=True)
            t.start(); threads.append(t)
    for t in threads:
        t.join(80)


main()
