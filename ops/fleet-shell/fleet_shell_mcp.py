#!/usr/bin/python3
"""Fleet shell: a stdio MCP server for one computer, or the fleet-wide job list.

    fleet_shell_mcp.py --computer <name>   run, fetch, job_read, job_wait, job_kill, job_list
    fleet_shell_mcp.py --computer all      recent_jobs and recent_calls across every computer

Reads computers.json beside it. Each call runs the forced-command wrapper
(fleet-shell-run) on that computer over ssh and logs one masked line to
commands.jsonl. A run that goes to the background also gets a line in
jobs.jsonl, the ledger recent_jobs reads. Every MCP tool call also gets one
line in tool-calls.jsonl (door, call id, computer, tool, masked subject and
result, never output), which recent_calls reads. Python 3.9 standard library only.

run(name, comp, args) is also imported as a module by other local tools (the
versions panel), so its signature and its exit_code/stdout/stderr answer stay.
"""
import argparse, calendar, fcntl, json, os, re, secrets, subprocess, sys, threading, time

HERE = os.path.dirname(os.path.abspath(__file__))
HOME = os.path.expanduser("~")
KEY = os.path.join(HOME, ".ssh", "fleet_shell_ed25519")
KNOWN = os.path.join(HERE, "known_hosts")
LOG = os.path.join(HERE, "commands.jsonl")
LEDGER = os.path.join(HERE, "jobs.jsonl")
TOOL_LOG = os.path.join(HERE, "tool-calls.jsonl")
TOOL_LOG_KEEP = 4
LOG_MAX = 10 * 1024 * 1024
KEEP = 50000
PROTOCOL = "2025-03-26"
VERSION = "2.1.0"
STATUS_WAIT_S = 10
OLD_WRAPPER = ("this computer's fleet-shell-run predates background jobs, so a run past its "
               "limit is killed there and job tools are unavailable")

# ---- masking -------------------------------------------------------------
_NAME = re.compile(r"(?i)\b([A-Za-z0-9_]*(?:TOKEN|KEY|SECRET|PASS|AUTH|COOKIE|CRED)[A-Za-z0-9_]*)=(\"[^\"]*\"|'[^']*'|\S*)")
_FLAG = re.compile(r"(?i)(?<![\w-])(-p|--password|--token|Bearer|Authorization:)([ =]+)(?:Bearer\s+)?(\"[^\"]*\"|'[^']*'|\S+)")
_RUN = re.compile(r"[A-Za-z0-9+/_=-]{24,}")


def mask(s):
    s = _NAME.sub(lambda m: m.group(1) + "=***", s)
    s = _FLAG.sub(lambda m: m.group(1) + m.group(2) + "***", s)
    s = _RUN.sub("***", s)
    return s[:2000]


def append_jsonl(path, entry):
    try:
        if os.path.exists(path) and os.path.getsize(path) > LOG_MAX:
            os.replace(path, path + ".1")
        fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
        with os.fdopen(fd, "a") as f:
            fcntl.flock(f, fcntl.LOCK_EX)
            f.write(json.dumps(entry) + "\n")
    except Exception as e:
        sys.stderr.write("log failed: %s\n" % e)


def append_rotating(path, entry, keep):
    """append_jsonl, but a full file becomes path.1 and older ones shift up to path.<keep>."""
    try:
        if os.path.exists(path) and os.path.getsize(path) > LOG_MAX:
            for i in range(keep - 1, 0, -1):
                if os.path.exists("%s.%d" % (path, i)):
                    os.replace("%s.%d" % (path, i), "%s.%d" % (path, i + 1))
            os.replace(path, path + ".1")
        fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
        with os.fdopen(fd, "a") as f:
            fcntl.flock(f, fcntl.LOCK_EX)
            f.write(json.dumps(entry) + "\n")
    except Exception as e:
        sys.stderr.write("tool log failed: %s\n" % e)


def log(entry):
    append_jsonl(LOG, entry)


def now_iso():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def new_job_id():
    return time.strftime("%Y%m%d-%H%M%S", time.gmtime()) + "-" + secrets.token_hex(2)


# ---- the ledger ------------------------------------------------------------
def ledger_started(name, job_id, command, cwd, started, note=None):
    e = {"event": "started", "time": now_iso(), "machine": name, "job_id": job_id,
         "command": mask(command), "cwd": cwd, "started": started}
    if note:
        e["note"] = note
    append_jsonl(LEDGER, e)


def ledger_ended(name, job):
    append_jsonl(LEDGER, {"event": "ended", "time": now_iso(), "machine": name,
                          "job_id": job.get("job_id"), "state": job.get("state"),
                          "exit_code": job.get("exit_code"), "ended": job.get("ended"),
                          "runtime_ms": job.get("runtime_ms"),
                          "output_bytes": job.get("output_bytes")})


def read_ledger():
    """(machine, job_id) -> merged record, oldest file first so later lines win."""
    jobs = {}
    for path in (LEDGER + ".1", LEDGER):
        try:
            with open(path) as f:
                lines = f.readlines()
        except OSError:
            continue
        for line in lines:
            try:
                e = json.loads(line)
            except ValueError:
                continue
            k = (e.get("machine"), e.get("job_id"))
            if not all(isinstance(x, str) for x in k):
                continue
            rec = jobs.setdefault(k, {"machine": k[0], "job_id": k[1]})
            if e.get("event") == "started":
                for f_ in ("command", "cwd", "started", "note"):
                    if f_ in e:
                        rec[f_] = e[f_]
            elif e.get("event") == "ended":
                rec["last_known"] = {f_: e.get(f_) for f_ in
                                     ("state", "exit_code", "ended", "runtime_ms", "output_bytes")}
    return jobs


def parse_iso(s):
    try:
        return calendar.timegm(time.strptime(s, "%Y-%m-%dT%H:%M:%SZ"))
    except (TypeError, ValueError):
        return None


# ---- one ssh call ----------------------------------------------------------
class Unreachable(RuntimeError):
    pass


class NoAnswer(RuntimeError):
    pass


def ssh_argv(name, comp, connect_s):
    return ["/usr/bin/ssh", "-F", "/dev/null", "-T", "-i", KEY, "-o", "IdentityAgent=none", "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes",
            "-o", "ConnectTimeout=%d" % connect_s, "-o", "StrictHostKeyChecking=yes",
            "-o", "UserKnownHostsFile=" + KNOWN, "-o", "HostKeyAlias=" + name,
            "-o", "ServerAliveInterval=15", "%s@%s" % (comp["user"], comp["host"]),
            "/usr/bin/python3 ~/.local/bin/fleet-shell-run"]


def ssh(name, comp, req, wait_s, connect_s=10):
    """Send one request line to fleet-shell-run on comp; the parsed answer line."""
    p = subprocess.Popen(ssh_argv(name, comp, connect_s), stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                         start_new_session=True)
    try:
        out, err = p.communicate((json.dumps(req) + "\n").encode(), timeout=wait_s)
    except subprocess.TimeoutExpired:
        p.kill()
        p.communicate()
        raise NoAnswer("%s did not finish in %d s" % (name, wait_s))
    try:
        r = json.loads(out.decode("utf-8", "replace").strip().splitlines()[-1])
    except Exception:
        r = None
    if not isinstance(r, dict) or p.returncode == 255:
        why = err.decode("utf-8", "replace").strip().splitlines()[-1:] or ["no answer"]
        raise Unreachable("%s did not answer ssh in %d s (%s)" % (name, connect_s, mask(why[0])[:200]))
    return r


def refusal_error(name, r):
    if r["refused"] == "off":
        return RuntimeError("fleet shell is off on %s" % name)
    return RuntimeError("%s refused the command: %s" % (name, r["refused"]))


def notices(name, r):
    """The wrapper's finished_jobs, masked, each also written to the ledger."""
    out = []
    for j in r.get("finished_jobs") or []:
        if not isinstance(j, dict):
            continue
        ledger_ended(name, j)
        out.append({"job_id": j.get("job_id"), "state": j.get("state"), "exit_code": j.get("exit_code"),
                    "output_bytes": j.get("output_bytes"), "runtime_ms": j.get("runtime_ms"),
                    "ended": j.get("ended"), "command": mask(j.get("command") or "")[:200]})
    return out


# ---- the calls -------------------------------------------------------------
def run(name, comp, args):
    command = args.get("command")
    if not isinstance(command, str) or not command or len(command) > 8000:
        raise ValueError("command must be a string of 1 to 8,000 characters")
    t = args.get("timeout_s", 30)
    if isinstance(t, bool) or not isinstance(t, int) or not 1 <= t <= 50:
        raise ValueError("timeout_s must be an integer from 1 to 50")
    background = args.get("background", False)
    if not isinstance(background, bool):
        raise ValueError("background must be true or false")
    cwd = args.get("cwd") or "~"
    if not isinstance(cwd, str):
        raise ValueError("cwd must be a string")
    job_id = new_job_id()
    entry = {"time": now_iso(), "computer": name, "command": mask(command), "cwd": cwd, "timeout_s": t}
    if background:
        entry["background"] = True
    t0 = time.time()
    req = {"v": 2, "op": "run", "command": command, "timeout_s": t, "cwd": cwd,
           "background": background, "job_id": job_id}
    try:
        r = ssh(name, comp, req, (0 if background else t) + 5 + 10)
    except NoAnswer as e:
        entry.update(exit_code=None, timed_out=True, duration_ms=int((time.time() - t0) * 1000),
                     refusal="ssh timeout", job_id=job_id)
        log(entry)
        # The id was chosen here, so a command that did start can still be found.
        ledger_started(name, job_id, command, cwd, entry["time"], note="its run call got no answer")
        raise RuntimeError("%s; if the command started it keeps running as job %s "
                           "(check with job_read)" % (e, job_id))
    except Unreachable as e:
        entry.update(exit_code=None, timed_out=False, duration_ms=int((time.time() - t0) * 1000),
                     refusal="unreachable: " + str(e)[:200])
        log(entry)
        raise
    entry["duration_ms"] = int((time.time() - t0) * 1000)
    if "refused" in r:
        entry.update(exit_code=None, timed_out=False, refusal=str(r["refused"])[:200])
        log(entry)
        raise refusal_error(name, r)
    if "v" not in r:
        return legacy_answer(name, r, entry, note=OLD_WRAPPER)
    finished = notices(name, r)
    if r.get("done"):
        res = legacy_answer(name, r, entry)
        res["done"] = True
        if r.get("state") == "lost":
            res["note"] = "the command's supervisor ended without recording an exit code"
    else:
        entry.update(exit_code=None, timed_out=False, duration_ms=r.get("duration_ms", entry["duration_ms"]),
                     job_id=r.get("job_id"), stdout_bytes=r.get("next_offset"), stderr_bytes=0, refusal=None)
        log(entry)
        ledger_started(name, r.get("job_id"), command, cwd, entry["time"])
        how = "started in the background" if background else "was still running after %d s" % t
        res = {"computer": name, "done": False, "running": True, "job_id": r.get("job_id"),
               "exit_code": None, "output": r.get("output", "")[-KEEP:], "next_offset": r.get("next_offset"),
               "truncated": bool(r.get("truncated")), "duration_ms": entry["duration_ms"],
               "note": "The command %s and keeps running. Read more with job_read or job_wait "
                       "(job_id, offset next_offset); stop it with job_kill." % how}
    if finished:
        res["finished_jobs"] = finished
    return res


def legacy_answer(name, r, entry, note=None):
    out_s, err_s = r.get("stdout", "")[-KEEP:], r.get("stderr", "")[-KEEP:]
    entry.update(exit_code=r.get("exit_code"), timed_out=bool(r.get("timed_out")),
                 duration_ms=r.get("duration_ms", entry["duration_ms"]),
                 stdout_bytes=len(out_s.encode()), stderr_bytes=len(err_s.encode()), refusal=None)
    log(entry)
    res = {"computer": name, "exit_code": r.get("exit_code"), "timed_out": bool(r.get("timed_out")),
           "duration_ms": entry["duration_ms"], "stdout": out_s, "stderr": err_s,
           "truncated": bool(r.get("truncated"))}
    if note:
        res["note"] = note
    return res


JOB_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")


def job_op(name, comp, op, args):
    """job_read, job_wait, job_kill and job_list on one computer."""
    req = {"v": 2, "op": op}
    wait_s = 20
    if op != "list":
        jid = args.get("job_id")
        if not isinstance(jid, str) or not JOB_ID.match(jid):
            raise ValueError("job_id must be a job id from run or job_list")
        req["job_id"] = jid
    for key, lo, hi in (("offset", None, None), ("max_bytes", 1, 200000), ("timeout_s", 1, 45),
                        ("limit", 1, 100)):
        if key not in args:
            continue
        v = args[key]
        if isinstance(v, bool) or not isinstance(v, int) or (lo is not None and not lo <= v <= hi):
            raise ValueError("%s must be an integer%s" % (key, "" if lo is None else " from %d to %d" % (lo, hi)))
        req[key] = v
    if op == "wait":
        wait_s += req.get("timeout_s", 30)
    entry = {"time": now_iso(), "computer": name, "command": "[job_%s %s]" % (op, req.get("job_id", "")),
             "cwd": "", "timeout_s": wait_s, "op": "job_" + op}
    t0 = time.time()
    try:
        r = ssh(name, comp, req, wait_s)
    except (NoAnswer, Unreachable) as e:
        entry.update(exit_code=None, timed_out=isinstance(e, NoAnswer),
                     duration_ms=int((time.time() - t0) * 1000), refusal=str(e)[:200])
        log(entry)
        raise
    entry.update(duration_ms=int((time.time() - t0) * 1000), exit_code=None, timed_out=False,
                 refusal=str(r.get("refused"))[:200] if "refused" in r else None)
    log(entry)
    if "v" not in r:
        raise RuntimeError("%s: %s" % (name, OLD_WRAPPER))
    if "refused" in r:
        raise refusal_error(name, r)
    finished = notices(name, r)
    r.pop("v", None)
    r.pop("finished_jobs", None)
    if op == "list":
        for j in r.get("jobs", []):
            j["command"] = mask(j.get("command") or "")[:200]
    elif r.get("done"):
        ledger_ended(name, r)
    res = dict({"computer": name}, **r)
    if finished:
        res["finished_jobs"] = finished
    return res


def fetch(name, comp, args):
    """A screenshot or a file; a picture comes back under "image" as (mime, base64)."""
    path, width = args.get("path"), args.get("width", 1280)
    if path is not None and (not isinstance(path, str) or not path or len(path) > 4096):
        raise ValueError("path must be a file path of at most 4,096 characters")
    if isinstance(width, bool) or not isinstance(width, int) or not 64 <= width <= 4000:
        raise ValueError("width must be an integer from 64 to 4000")
    req = {"v": 2, "op": "fetch", "width": width}
    if path is not None:
        req["path"] = path
    entry = {"time": now_iso(), "computer": name, "command": mask("[fetch %s]" % (path or "screenshot")),
             "cwd": "", "timeout_s": 45, "op": "fetch"}
    t0 = time.time()
    try:
        r = ssh(name, comp, req, 45)
    except (NoAnswer, Unreachable) as e:
        entry.update(exit_code=None, timed_out=isinstance(e, NoAnswer),
                     duration_ms=int((time.time() - t0) * 1000), refusal=str(e)[:200])
        log(entry)
        raise
    entry.update(duration_ms=int((time.time() - t0) * 1000), exit_code=None, timed_out=False,
                 stdout_bytes=r.get("bytes"), refusal=str(r.get("refused"))[:200] if "refused" in r else None)
    log(entry)
    refused = str(r.get("refused") or "")
    if refused == "off":
        raise refusal_error(name, r)
    # Older wrappers refuse the request: the original one for its missing command.
    if "v" not in r or refused == "unknown op fetch":
        raise RuntimeError("%s: this computer's fleet-shell-run predates fetch; install the new one there" % name)
    if refused:
        raise RuntimeError("%s: %s" % (name, refused))
    finished = notices(name, r)
    res = {"computer": name, "source": path or "screenshot", "bytes": r.get("bytes")}
    if r.get("kind") == "image":
        res.update({k: r.get(k) for k in ("mime", "width", "height", "original_width", "original_height",
                                          "original_bytes")})
        res["image"] = (r.get("mime"), r.get("data"))
    else:
        res["text"] = r.get("text")
    if finished:
        res["finished_jobs"] = finished
    return res


def recent_jobs(comps, args):
    limit = args.get("limit", 20)
    since = args.get("since_hours", 24)
    state = args.get("state", "any")
    machine = args.get("machine")
    for key, v, lo, hi in (("limit", limit, 1, 100), ("since_hours", since, 1, 24 * 30)):
        if isinstance(v, bool) or not isinstance(v, int) or not lo <= v <= hi:
            raise ValueError("%s must be an integer from %d to %d" % (key, lo, hi))
    if state not in ("any", "running", "finished"):
        raise ValueError("state must be any, running or finished")
    if machine is not None and machine not in comps:
        raise ValueError("machine must be one of %s" % ", ".join(comps))
    cutoff = time.time() - since * 3600
    cands = []
    for rec in read_ledger().values():
        if machine and rec["machine"] != machine:
            continue
        if rec["machine"] not in comps:
            continue
        t = parse_iso(rec.get("started"))
        if t is None or t < cutoff:
            continue
        cands.append((t, rec))
    cands.sort(key=lambda x: x[0], reverse=True)
    cands = cands[:500]
    by_machine = {}
    for _, rec in cands:
        by_machine.setdefault(rec["machine"], []).append(rec["job_id"])
    live, health = {}, {}

    def ask(name):
        ids = by_machine[name][:200]
        try:
            r = ssh(name, comps[name], {"v": 2, "op": "status", "job_ids": ids, "tail_bytes": 400},
                    STATUS_WAIT_S, connect_s=5)
        except (NoAnswer, Unreachable) as e:
            health[name] = "unreachable: " + str(e)[:200]
            return
        if "v" not in r:
            health[name] = OLD_WRAPPER
        elif "refused" in r:
            health[name] = "refused: " + str(r["refused"])[:200]
        else:
            health[name] = "ok"
            live[name] = r

    threads = [threading.Thread(target=ask, args=(n,), daemon=True) for n in by_machine]
    for th in threads:
        th.start()
    deadline = time.time() + STATUS_WAIT_S + 2
    for th in threads:
        th.join(max(0, deadline - time.time()))
    for n in by_machine:
        health.setdefault(n, "unreachable: no answer in %d s" % STATUS_WAIT_S)
    out = []
    for _, rec in cands:
        name, jid = rec["machine"], rec["job_id"]
        row = {"machine": name, "job_id": jid, "command": rec.get("command", ""), "cwd": rec.get("cwd"),
               "started": rec.get("started")}
        known = rec.get("last_known") or {}
        if name in live:
            j = (live[name].get("jobs") or {}).get(jid)
            if j is None:
                row.update(state="gone", exit_code=known.get("exit_code"),
                           note="no longer on %s (removed after 7 days, or never started)" % name)
            else:
                row.update(state=j.get("state"), exit_code=j.get("exit_code"), ended=j.get("ended"),
                           runtime_s=round(j["runtime_ms"] / 1000.0, 1) if j.get("runtime_ms") is not None else None,
                           output_bytes=j.get("output_bytes"), tail=j.get("tail", ""))
                if j.get("state") != "running" and known.get("state") is None:
                    ledger_ended(name, j)
        else:
            row.update(state=known.get("state") or "running", exit_code=known.get("exit_code"),
                       ended=known.get("ended"), unreachable=True,
                       note="last known state; %s did not answer" % name)
            if known.get("runtime_ms") is not None:
                row["runtime_s"] = round(known["runtime_ms"] / 1000.0, 1)
        if rec.get("note"):
            row["note"] = (row.get("note", "") + "; " if row.get("note") else "") + rec["note"]
        if state == "running" and row["state"] != "running":
            continue
        if state == "finished" and row["state"] == "running":
            continue
        out.append(row)
        if len(out) >= limit:
            break
    log({"time": now_iso(), "computer": "all", "command": "[recent_jobs]", "cwd": "", "op": "recent_jobs",
         "timeout_s": STATUS_WAIT_S, "exit_code": None, "timed_out": False, "refusal": None,
         "duration_ms": 0, "machines": health})
    return {"jobs": out, "count": len(out), "machines": health, "since_hours": since,
            "note": "Newest first. Lists only commands that went to the background through the fleet shell."}


# ---- the call log ----------------------------------------------------------
DOORS = ("infinitary-app", "mini0-ssh", "direct")


def call_subject(tool, args):
    """What a call was about, from its arguments; a command is masked and cut at 300 characters."""
    if not isinstance(args, dict):
        return {}
    if tool == "run":
        cmd = args.get("command")
        s = {"command": mask(cmd)[:300] if isinstance(cmd, str) else None,
             "cwd": args.get("cwd") if isinstance(args.get("cwd"), str) else None}
        if args.get("background") is True:
            s["background"] = True
        return s
    if tool == "fetch":
        path = args.get("path")
        return {"path": mask(path)[:300] if isinstance(path, str) else "screenshot"}
    if tool in ("recent_jobs", "recent_calls"):
        return {"filters": {k: v for k, v in args.items() if isinstance(v, (int, str)) and not isinstance(v, bool)}}
    jid = args.get("job_id")
    return {"job_id": jid} if isinstance(jid, str) else {}


def call_result(res, error):
    """exit_code, timed_out and job_id of an answer, or the masked error; never its output."""
    if error is not None:
        return {"error": mask(str(error))[:200]}
    r = {}
    for k in ("exit_code", "timed_out", "job_id"):
        if isinstance(res, dict) and res.get(k) is not None:
            r[k] = res[k]
    return r


def log_tool_call(name, tool, args, meta, started, res, error):
    try:
        meta = meta if isinstance(meta, dict) else {}
        door, cid = meta.get("fleet-shell/door"), meta.get("fleet-shell/call_id")
        entry = {"time": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(started)),
                 "call_id": cid[:64] if isinstance(cid, str) else None,
                 "door": door[:40] if isinstance(door, str) and door else "direct",
                 "computer": name, "tool": tool,
                 "duration_ms": int((time.time() - started) * 1000)}
        entry.update(call_subject(tool, args))
        entry.update(call_result(res, error))
        append_rotating(TOOL_LOG, entry, TOOL_LOG_KEEP)
    except Exception as e:
        sys.stderr.write("tool log failed: %s\n" % e)


def recent_calls(comps, args):
    since = args.get("since_minutes", 120)
    limit = args.get("limit", 100)
    door, machine = args.get("door"), args.get("computer")
    for key, v, lo, hi in (("since_minutes", since, 1, 10080), ("limit", limit, 1, 500)):
        if isinstance(v, bool) or not isinstance(v, int) or not lo <= v <= hi:
            raise ValueError("%s must be an integer from %d to %d" % (key, lo, hi))
    if door is not None and door not in DOORS:
        raise ValueError("door must be one of %s" % ", ".join(DOORS))
    if machine is not None and machine not in comps:
        raise ValueError("computer must be one of %s" % ", ".join(comps))
    cutoff = time.time() - since * 60
    rows = []
    paths = ["%s.%d" % (TOOL_LOG, i) for i in range(TOOL_LOG_KEEP, 0, -1)] + [TOOL_LOG]
    for path in paths:
        try:
            with open(path) as fh:
                lines = fh.readlines()
        except OSError:
            continue
        for line in lines:
            try:
                e = json.loads(line)
            except ValueError:
                continue
            t = parse_iso(e.get("time")) if isinstance(e, dict) else None
            if t is None or t < cutoff:
                continue
            if door and e.get("door") != door or machine and e.get("computer") != machine:
                continue
            rows.append((t, e))
    rows.sort(key=lambda x: x[0])
    rows = [e for _, e in rows[-limit:]]
    text = []
    for e in rows:
        what = e.get("command") or e.get("path") or e.get("job_id") or ""
        res = ("error: " + e["error"]) if "error" in e else ("exit %s" % e["exit_code"] if "exit_code" in e else
                                                             ("job %s" % e["job_id"] if "job_id" in e else "ok"))
        text.append("%s %s %s %s %s %s (%s ms)" % (e.get("time"), e.get("door"), e.get("computer"),
                                                  e.get("tool"), what, res, e.get("duration_ms")))
    return {"calls": rows, "count": len(rows), "lines": text, "since_minutes": since,
            "note": "Oldest first. Each line is one call through the fleet shell with the door it came in by "
                    "(infinitary-app, mini0-ssh, or direct when it skipped the door); commands are masked "
                    "and output is never logged. mini0-ssh covers both Claude and Duet."}


# ---- MCP over stdio ------------------------------------------------------
CD_NOTE = ("Each call starts a fresh shell: cd does not carry over to the next call, so pass cwd "
           "(or use git -C and absolute paths).")
JOB_ID_SCHEMA = {"type": "string", "description": "The job_id a run or job_list answered.",
                 "pattern": JOB_ID.pattern}


def _tool(name, description, props, required=(), read_only=False, destructive=False):
    return {"name": name, "description": description,
            "inputSchema": {"type": "object", "required": list(required), "additionalProperties": False,
                            "properties": props},
            "annotations": {"readOnlyHint": read_only, "destructiveHint": destructive,
                            "idempotentHint": read_only, "openWorldHint": True}}


def tool_defs(name, comps):
    if name == "all":
        return [_tool("recent_jobs",
                      "List recent background jobs from every computer's fleet shell, newest first: "
                      "machine, job_id, command, started, state (running, finished, lost or gone), "
                      "exit code, runtime and the last few hundred bytes of output. Checks each computer "
                      "in parallel, about 10 s at most; a computer that does not answer shows its jobs "
                      "as last known, marked unreachable. Only commands that went to the background "
                      "through the fleet shell are listed. Read or stop one with that computer's "
                      "job_read, job_wait or job_kill.",
                      {"limit": {"type": "integer", "minimum": 1, "maximum": 100, "default": 20},
                       "since_hours": {"type": "integer", "minimum": 1, "maximum": 720, "default": 24},
                       "state": {"type": "string", "enum": ["any", "running", "finished"], "default": "any"},
                       "machine": {"type": "string", "enum": sorted(comps),
                                   "description": "Only this computer's jobs."}},
                      read_only=True),
                _tool("recent_calls",
                      "List recent calls made through the fleet shell on every computer, oldest first: time, "
                      "call_id, door, computer, tool, the masked command (cut at 300 characters), cwd, "
                      "path or job_id, and the result (exit_code, timed_out, job_id or error). Never output. "
                      "Call this at the start of a session, or after switching accounts, to see what shell "
                      "work was done recently and what it returned. The door is infinitary-app, mini0-ssh "
                      "(Claude and Duet both) or direct; it does not name the Claude account.",
                      {"since_minutes": {"type": "integer", "minimum": 1, "maximum": 10080, "default": 120},
                       "door": {"type": "string", "enum": list(DOORS), "description": "Only calls through this door."},
                       "computer": {"type": "string", "enum": sorted(comps),
                                    "description": "Only calls to this computer."},
                       "limit": {"type": "integer", "minimum": 1, "maximum": 500, "default": 100,
                                 "description": "The newest this many calls in the window."}},
                      read_only=True)]
    return [
        _tool("run",
              "Run one shell command on the computer %s as its normal user (login shell, home folder "
              "by default). %s Waits up to timeout_s (at most 50 s). A command that ends in time answers "
              "exit_code, stdout and stderr. One still running is not killed: it keeps running as a "
              "background job and the answer gives job_id, the output so far (stdout and stderr merged) "
              "and next_offset; read more with job_read or job_wait, stop it with job_kill. "
              "background true answers at once with the job_id. Answers also list this computer's "
              "background jobs that ended since an answer last reported them (finished_jobs). "
              "A non-zero exit code is an ordinary answer. Never put secrets in the command." % (name, CD_NOTE),
              {"command": {"type": "string", "minLength": 1, "maxLength": 8000},
               "timeout_s": {"type": "integer", "minimum": 1, "maximum": 50, "default": 30},
               "cwd": {"type": "string", "description": "Working folder; default the user's home."},
               "background": {"type": "boolean", "default": False,
                              "description": "Start it as a background job and answer at once."}},
              required=("command",), destructive=True),
        _tool("fetch",
              "See the screen of %s, or get a picture or small file from it. Without path, takes a "
              "screenshot. With the path of a picture (PNG, JPEG, GIF, WebP, HEIC, TIFF or BMP), answers "
              "that picture. Pictures come back as image content, shrunk to at most width pixels wide: "
              "use this instead of printing base64 through run. A UTF-8 file of up to 50,000 bytes comes "
              "back as text with its size. Never fetch a file that holds secrets." % name,
              {"path": {"type": "string", "minLength": 1, "maxLength": 4096,
                        "description": "File to fetch, absolute or from the home folder. Omit for a screenshot."},
               "width": {"type": "integer", "minimum": 64, "maximum": 4000, "default": 1280,
                         "description": "Widest the picture may be, in pixels; it is never enlarged."}},
              read_only=True),
        _tool("job_read",
              "Read a background job's output on %s (stdout and stderr merged, in order) from byte offset. "
              "A negative offset reads that many bytes from the end. Answers text, next_offset (pass it "
              "as the next offset), more, done, state and exit_code." % name,
              {"job_id": JOB_ID_SCHEMA,
               "offset": {"type": "integer", "default": 0},
               "max_bytes": {"type": "integer", "minimum": 1, "maximum": 200000, "default": 50000}},
              required=("job_id",), read_only=True),
        _tool("job_wait",
              "Wait until a background job on %s ends or timeout_s passes, whichever is first, then read "
              "its output like job_read. The job keeps running past the wait." % name,
              {"job_id": JOB_ID_SCHEMA,
               "timeout_s": {"type": "integer", "minimum": 1, "maximum": 45, "default": 30},
               "offset": {"type": "integer", "default": 0},
               "max_bytes": {"type": "integer", "minimum": 1, "maximum": 200000, "default": 50000}},
              required=("job_id",), read_only=True),
        _tool("job_kill",
              "Stop a background job on %s: SIGTERM to its process group, then SIGKILL after 3 s. "
              "Answers its final state and exit code." % name,
              {"job_id": JOB_ID_SCHEMA}, required=("job_id",), destructive=True),
        _tool("job_list",
              "List the fleet shell's jobs on %s, newest first: job_id, command, cwd, started, state, "
              "exit code, runtime and output size. Finished jobs are kept 7 days." % name,
              {"limit": {"type": "integer", "minimum": 1, "maximum": 100, "default": 20}},
              read_only=True),
    ]


def call_tool(name, comps, tool, args):
    if name == "all":
        return recent_calls(comps, args) if tool == "recent_calls" else recent_jobs(comps, args)
    if tool == "run":
        return run(name, comps[name], args)
    if tool == "fetch":
        return fetch(name, comps[name], args)
    return job_op(name, comps[name], tool[4:], args)


_out_lock = threading.Lock()


def send(o):
    with _out_lock:
        sys.stdout.write(json.dumps(o) + "\n")
        sys.stdout.flush()


def answer_call(mid, name, comps, tool, args, meta=None):
    started = time.time()
    try:
        res = call_tool(name, comps, tool, args)
    except Exception as e:
        send({"jsonrpc": "2.0", "id": mid, "result": {
            "content": [{"type": "text", "text": str(e)}], "isError": True}})
        log_tool_call(name, tool, args, meta, started, None, e)
        return
    image = res.pop("image", None)
    result = {"content": [{"type": "text", "text": json.dumps(res)}], "isError": False}
    if image:
        # No structuredContent beside a picture: some clients then show only that and drop the content.
        result["content"].append({"type": "image", "mimeType": image[0], "data": image[1]})
    else:
        result["structuredContent"] = res
    send({"jsonrpc": "2.0", "id": mid, "result": result})
    log_tool_call(name, tool, args, meta, started, res, None)


def handle(msg, name, comps, calls):
    mid, method = msg.get("id"), msg.get("method")
    if method is None:
        return
    if mid is None:
        return  # notification
    if method == "initialize":
        send({"jsonrpc": "2.0", "id": mid, "result": {
            "protocolVersion": msg.get("params", {}).get("protocolVersion") or PROTOCOL,
            "capabilities": {"tools": {}},
            "serverInfo": {"name": "fleet-jobs" if name == "all" else "shell-" + name, "version": VERSION}}})
    elif method == "ping":
        send({"jsonrpc": "2.0", "id": mid, "result": {}})
    elif method == "tools/list":
        send({"jsonrpc": "2.0", "id": mid, "result": {"tools": tool_defs(name, comps)}})
    elif method == "tools/call":
        p = msg.get("params") or {}
        tool = p.get("name")
        if tool not in [t["name"] for t in tool_defs(name, comps)]:
            send({"jsonrpc": "2.0", "id": mid, "error": {"code": -32602, "message": "unknown tool"}})
            return
        # Each call on its own thread, so a long job_wait does not hold up a run.
        t = threading.Thread(target=answer_call, args=(mid, name, comps, tool, p.get("arguments") or {}, p.get("_meta")),
                             daemon=True)
        t.start()
        calls.append(t)
    else:
        send({"jsonrpc": "2.0", "id": mid, "error": {"code": -32601, "message": "method not found"}})


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--computer", required=True)
    a = ap.parse_args()
    comps = json.load(open(os.path.join(HERE, "computers.json")))
    if a.computer != "all" and a.computer not in comps:
        sys.exit("unknown computer %s" % a.computer)
    calls = []
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            handle(json.loads(line), a.computer, comps, calls)
        except Exception as e:
            sys.stderr.write("error: %s\n" % e)
    for t in calls:
        t.join(120)


if __name__ == "__main__":
    main()
