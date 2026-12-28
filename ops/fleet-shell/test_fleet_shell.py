"""Fleet shell background jobs, end to end except the ssh hop.

The intent comes from the approved fleet shell plan (Beads brain-uqsug): a run
that outlasts its limit keeps running and is read later by id; job_read,
job_wait, job_kill and job_list work on it; later answers report jobs that
ended; recent_jobs lists every computer's jobs newest first and shows a
computer that does not answer as last known. The fetch tool comes from the
approved fix of the MCP usage review (Beads brain-ceet4): a screenshot or a
picture file arrives as MCP image content, not base64 cut at 50,000 bytes, and
a small file as text with its size. The call log comes from the approved plan
of a tool-call log for the shell Jungle (Beads brain-vutu5): the door script
stamps each tools/call with its door and a call id, the fleet shell writes one
masked line per call, never output, and recent_calls reads those lines back.
Other local tools import run()
and read exit_code, stdout and stderr, and computers not yet updated still
send the original request, so both stay as they were.

Each "computer" is a scratch home folder running the real fleet-shell-run;
only ssh_argv is replaced, by a local python3 started with that HOME.

    /usr/bin/python3 -m unittest ops/fleet-shell/test_fleet_shell.py
"""
import base64, glob, http.server, json, os, shutil, struct, subprocess, sys, tempfile, threading, time, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
WRAPPER = os.path.join(HERE, "fleet-shell-run")
sys.path.insert(0, HERE)
import fleet_shell_mcp as f  # noqa: E402


REPO = os.path.dirname(os.path.dirname(HERE))
# A real 1400x900 screenshot this repository already keeps.
SHOT = os.path.join(REPO, ".pr-evidence/bb-deploy-domain/restart-domain.png")


def alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False


class FleetShell(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="fleet-shell-test-")
        self.addCleanup(shutil.rmtree, self.root, True)
        self.homes = {}
        for name in ("alpha", "beta"):
            self.homes[name] = os.path.join(self.root, name)
            os.makedirs(self.homes[name])
        self.comps = {n: {"host": "127.0.0.1", "user": n} for n in ("alpha", "beta", "gamma")}
        self._saved = (f.ssh_argv, f.LOG, f.LEDGER, f.TOOL_LOG)
        f.LOG = os.path.join(self.root, "commands.jsonl")
        f.TOOL_LOG = os.path.join(self.root, "tool-calls.jsonl")
        f.LEDGER = os.path.join(self.root, "jobs.jsonl")

        self.path_dirs = {}

        def local_argv(name, comp, connect_s):
            if name not in self.homes:
                # What ssh prints and exits with when a computer is asleep.
                return ["/bin/sh", "-c", "echo 'ssh: connect to host 100.96.0.1 port 22: "
                        "Operation timed out' >&2; exit 255"]
            argv = ["/usr/bin/env", "HOME=" + self.homes[name], "SHELL=/bin/sh"]
            if name in self.path_dirs:
                argv.append("PATH=%s:%s" % (self.path_dirs[name], os.environ["PATH"]))
            return argv + ["/usr/bin/python3", WRAPPER]

        f.ssh_argv = local_argv
        self.addCleanup(self.restore)

    def restore(self):
        f.ssh_argv, f.LOG, f.LEDGER, f.TOOL_LOG = self._saved
        for home in self.homes.values():
            jobs = os.path.join(home, ".local/state/fleet-shell/jobs")
            for jid in os.listdir(jobs) if os.path.isdir(jobs) else []:
                pid = (f_read(os.path.join(jobs, jid, "pid.json")) or {}).get("pgid")
                if pid:
                    try:
                        os.killpg(pid, 9)
                    except OSError:
                        pass

    def run_on(self, name, **args):
        return f.run(name, self.comps[name], args)

    def job(self, name, tool, **args):
        return f.call_tool(name, self.comps, tool, args)

    def fetch(self, name, **args):
        """The MCP result a client gets for one fetch call."""
        sent = []
        real, f.send = f.send, sent.append
        try:
            f.answer_call(1, name, self.comps, "fetch", args)
        finally:
            f.send = real
        return sent[0]["result"]

    def stand_in_screen(self, name, script):
        """A screen capture command on name's PATH, since a test has no screen to rely on."""
        d = os.path.join(self.root, name + "-bin")
        os.makedirs(d)
        tool = os.path.join(d, "screencapture" if sys.platform == "darwin" else "grim")
        with open(tool, "w") as fh:
            fh.write("#!/bin/sh\nfor out; do :; done\n" + script + "\n")
        os.chmod(tool, 0o755)
        self.path_dirs[name] = d

    def picture(self, result):
        """(metadata, bytes) of an image answer, checked to be the MCP image shape."""
        self.assertFalse(result["isError"], result["content"][0]["text"])
        self.assertEqual([c["type"] for c in result["content"]], ["text", "image"])
        self.assertNotIn("structuredContent", result)
        meta = json.loads(result["content"][0]["text"])
        data = base64.b64decode(result["content"][1]["data"], validate=True)
        self.assertEqual(meta["bytes"], len(data))
        self.assertEqual(result["content"][1]["mimeType"], meta["mime"])
        return meta, data

    def jobs_dir(self, name):
        return os.path.join(self.homes[name], ".local/state/fleet-shell/jobs")

    # -- runs that end in time keep the answer other tools read ---------------
    def test_run_that_ends_in_time_keeps_stdout_and_stderr_apart(self):
        r = self.run_on("alpha", command="echo out1; echo err1 >&2; echo out2; exit 3", timeout_s=10)
        self.assertEqual(r["exit_code"], 3)
        self.assertEqual(r["stdout"], "out1\nout2\n")
        self.assertEqual(r["stderr"], "err1\n")
        self.assertFalse(r["timed_out"])
        self.assertTrue(r["done"])
        self.assertEqual(sorted(os.listdir(self.jobs_dir("alpha"))), [".notice.lock", ".prune.lock"])

    # -- the plan: a run past its limit keeps running ---------------------------
    def test_run_past_its_limit_keeps_running_and_is_read_later_by_id(self):
        r = self.run_on("alpha", command="echo first; sleep 3; echo second; exit 4", timeout_s=1)
        self.assertFalse(r["done"])
        self.assertIsNone(r["exit_code"])
        self.assertEqual(r["output"], "first\n")
        self.assertEqual(r["next_offset"], len(b"first\n"))
        pid = f_read(os.path.join(self.jobs_dir("alpha"), r["job_id"], "pid.json"))["pid"]
        self.assertTrue(alive(pid))
        w = self.job("alpha", "job_wait", job_id=r["job_id"], timeout_s=10, offset=r["next_offset"])
        self.assertTrue(w["done"])
        self.assertEqual(w["exit_code"], 4)
        self.assertEqual(w["text"], "second\n")
        self.assertLess(w["waited_ms"], 4000)
        whole = self.job("alpha", "job_read", job_id=r["job_id"])
        self.assertEqual(whole["text"], "first\nsecond\n")
        self.assertEqual(whole["next_offset"], len(b"first\nsecond\n"))
        self.assertFalse(whole["more"])
        last = self.job("alpha", "job_read", job_id=r["job_id"], offset=-7)
        self.assertEqual(last["text"], "second\n")

    def test_background_answers_at_once(self):
        t0 = time.time()
        r = self.run_on("alpha", command="sleep 2; echo late", background=True)
        self.assertLess(time.time() - t0, 1.5)
        self.assertFalse(r["done"])
        w = self.job("alpha", "job_wait", job_id=r["job_id"], timeout_s=10)
        self.assertEqual((w["exit_code"], w["text"]), (0, "late\n"))

    def test_job_wait_returns_at_its_limit_while_the_job_runs_on(self):
        r = self.run_on("alpha", command="sleep 6", background=True)
        t0 = time.time()
        w = self.job("alpha", "job_wait", job_id=r["job_id"], timeout_s=1)
        self.assertLess(time.time() - t0, 3)
        self.assertFalse(w["done"])
        self.assertEqual(w["state"], "running")

    def test_job_kill_stops_the_whole_process_group(self):
        r = self.run_on("alpha", command="sleep 300 & sleep 300; wait", timeout_s=1)
        k = self.job("alpha", "job_kill", job_id=r["job_id"])
        self.assertTrue(k["killed"])
        self.assertEqual(k["state"], "finished")
        self.assertEqual(k["exit_code"], 143)
        pgid = f_read(os.path.join(self.jobs_dir("alpha"), r["job_id"], "pid.json"))["pgid"]
        with self.assertRaises(ProcessLookupError):
            os.killpg(pgid, 0)

    def test_job_list_is_newest_first(self):
        a = self.run_on("alpha", command="sleep 1; echo a", background=True)
        time.sleep(1.1)
        b = self.run_on("alpha", command="echo b; sleep 2", timeout_s=1)
        lst = self.job("alpha", "job_list")
        self.assertEqual([j["job_id"] for j in lst["jobs"]], [b["job_id"], a["job_id"]])
        self.assertEqual(lst["jobs"][0]["command"], "echo b; sleep 2")

    # -- answers report jobs that ended since last seen -------------------------
    def test_a_job_that_ends_is_reported_once_by_the_next_answer(self):
        r = self.run_on("alpha", command="echo done; exit 2", background=True)
        time.sleep(0.5)
        nxt = self.run_on("alpha", command="true", timeout_s=5)
        self.assertEqual([(j["job_id"], j["exit_code"], j["output_bytes"]) for j in nxt["finished_jobs"]],
                         [(r["job_id"], 2, len(b"done\n"))])
        again = self.run_on("alpha", command="true", timeout_s=5)
        self.assertNotIn("finished_jobs", again)

    def test_a_job_read_to_its_end_is_not_reported_again(self):
        r = self.run_on("alpha", command="sleep 1", background=True)
        self.job("alpha", "job_wait", job_id=r["job_id"], timeout_s=10)
        self.assertNotIn("finished_jobs", self.run_on("alpha", command="true", timeout_s=5))

    # -- computers still on the original wrapper --------------------------------
    def test_the_original_request_still_kills_at_its_limit(self):
        env = dict(os.environ, HOME=self.homes["beta"], SHELL="/bin/sh")
        p = subprocess.run(["/usr/bin/python3", WRAPPER], input=json.dumps(
            {"command": "echo before; sleep 30", "timeout_s": 1}) + "\n",
            capture_output=True, text=True, env=env, timeout=20)
        r = json.loads(p.stdout)
        self.assertEqual((r["exit_code"], r["timed_out"], r["stdout"]), (124, True, "before\n"))
        self.assertFalse(os.path.exists(self.jobs_dir("beta")))

    def test_job_ids_cannot_leave_the_jobs_folder(self):
        with self.assertRaises(ValueError):
            self.job("alpha", "job_read", job_id="../alpha")

    # -- the fleet-wide list ------------------------------------------------------
    def test_recent_jobs_lists_every_computer_newest_first(self):
        a = self.run_on("alpha", command="echo from alpha; exit 5", background=True)
        time.sleep(1.1)
        b = self.run_on("beta", command="echo from beta; sleep 5", timeout_s=1)
        time.sleep(0.5)
        r = f.recent_jobs(self.comps, {})
        rows = [(j["machine"], j["job_id"], j["state"]) for j in r["jobs"]]
        self.assertEqual(rows, [("beta", b["job_id"], "running"), ("alpha", a["job_id"], "finished")])
        self.assertEqual(r["jobs"][1]["exit_code"], 5)
        self.assertEqual(r["jobs"][1]["tail"], "from alpha\n")
        self.assertEqual(r["jobs"][0]["command"], "echo from beta; sleep 5")
        self.assertEqual(r["machines"], {"alpha": "ok", "beta": "ok"})
        running = f.recent_jobs(self.comps, {"state": "running"})
        self.assertEqual([j["job_id"] for j in running["jobs"]], [b["job_id"]])
        only_alpha = f.recent_jobs(self.comps, {"machine": "alpha"})
        self.assertEqual([j["job_id"] for j in only_alpha["jobs"]], [a["job_id"]])

    def test_a_computer_that_does_not_answer_shows_last_known(self):
        f.ledger_started("gamma", "20261221-101500-ab12", "make release", "~/app", f.now_iso())
        r = f.recent_jobs(self.comps, {})
        row = r["jobs"][0]
        self.assertEqual((row["machine"], row["state"], row["unreachable"]), ("gamma", "running", True))
        self.assertIn("Operation timed out", r["machines"]["gamma"])

    def test_recent_jobs_leaves_out_jobs_older_than_since_hours(self):
        f.ledger_started("alpha", "20261201-000000-0000", "old", "~", "2026-12-01T00:00:00Z")
        self.assertEqual(f.recent_jobs(self.comps, {"since_hours": 24})["jobs"], [])

    # -- fetch: pictures arrive as pictures -------------------------------------
    def test_a_picture_past_50000_bytes_arrives_whole(self):
        with open(SHOT, "rb") as fh:
            original = fh.read()
        self.assertGreater(len(original), 50000)
        meta, data = self.picture(self.fetch("alpha", path=SHOT, width=1400))
        self.assertEqual(data, original)
        self.assertEqual((meta["mime"], meta["width"], meta["height"]), ("image/png", 1400, 900))

    def test_a_wide_picture_is_shrunk_to_the_width_asked(self):
        shutil.copy(SHOT, os.path.join(self.homes["alpha"], "shot [1].png"))
        meta, data = self.picture(self.fetch("alpha", path="~/shot [1].png", width=700))
        # The PNG header holds width then height at bytes 16 to 24.
        self.assertEqual(struct.unpack(">II", data[16:24]), (700, 450))
        self.assertEqual((meta["width"], meta["height"], meta["original_width"]), (700, 450, 1400))

    @unittest.skipUnless(sys.platform == "darwin", "uses a HEIC picture macOS ships")
    def test_a_heic_photo_becomes_a_jpeg_under_the_size_cap(self):
        photos = sorted(glob.glob("/System/Library/Desktop Pictures/*.heic"), key=os.path.getsize)
        meta, data = self.picture(self.fetch("alpha", path=photos[-1], width=4000))
        self.assertEqual(meta["mime"], "image/jpeg")
        self.assertEqual(data[:3], b"\xff\xd8\xff")
        self.assertLessEqual(len(data), 700 * 1024)

    def test_a_screenshot_arrives_as_a_picture(self):
        self.stand_in_screen("alpha", 'cp "%s" "$out"' % SHOT)
        meta, data = self.picture(self.fetch("alpha"))
        self.assertEqual((meta["source"], meta["width"], meta["original_width"]), ("screenshot", 1280, 1400))

    def test_a_refused_screenshot_says_why(self):
        # The words macOS printed to the fleet shell on five computers.
        self.stand_in_screen("alpha", "echo 'could not create image from display' >&2; exit 1")
        r = self.fetch("alpha")
        self.assertTrue(r["isError"])
        self.assertIn("alpha: screenshot failed: could not create image from display", r["content"][0]["text"])

    # -- fetch: other files -----------------------------------------------------
    def test_a_small_file_arrives_as_text_with_its_size(self):
        path = os.path.join(REPO, "package.json")
        with open(path, "rb") as fh:
            original = fh.read()
        r = self.fetch("alpha", path=path)
        self.assertEqual(r["structuredContent"]["text"].encode(), original)
        self.assertEqual(r["structuredContent"]["bytes"], len(original))

    def test_a_file_too_big_for_text_is_refused_with_its_size(self):
        path = os.path.join(REPO, "src/routes/mcp.ts")
        r = self.fetch("alpha", path=path)
        self.assertTrue(r["isError"])
        self.assertIn("is %d bytes" % os.path.getsize(path), r["content"][0]["text"])

    def test_a_computer_with_an_older_wrapper_is_named(self):
        # What the original and the background-job wrappers answer a fetch.
        for answer in ({"refused": "bad request: 'command'"}, {"v": 2, "refused": "unknown op fetch"}):
            f.ssh_argv = lambda *_a, line=json.dumps(answer): ["/usr/bin/printf", "%s\\n", line]
            r = self.fetch("alpha", path=SHOT)
            self.assertIn("predates fetch", r["content"][0]["text"])

    # -- housekeeping ---------------------------------------------------------------
    def test_finished_jobs_older_than_seven_days_are_removed(self):
        r = self.run_on("alpha", command="echo x", background=True)
        self.job("alpha", "job_wait", job_id=r["job_id"], timeout_s=10)
        d = os.path.join(self.jobs_dir("alpha"), r["job_id"])
        ex = f_read(os.path.join(d, "exit.json"))
        ex["ended_ts"] -= 8 * 86400
        with open(os.path.join(d, "exit.json"), "w") as fh:
            json.dump(ex, fh)
        self.run_on("alpha", command="true", timeout_s=5)
        self.assertFalse(os.path.exists(d))

    def test_a_job_whose_supervisor_died_is_lost_not_running(self):
        r = self.run_on("alpha", command="sleep 30", background=True)
        d = os.path.join(self.jobs_dir("alpha"), r["job_id"])
        sup = f_read(os.path.join(d, "pid.json"))["supervisor"]
        os.kill(sup, 9)
        time.sleep(0.3)
        s = self.job("alpha", "job_read", job_id=r["job_id"])
        self.assertEqual((s["state"], s["done"]), ("lost", True))

    # -- the call log ----------------------------------------------------------
    def call(self, name, tool, meta=None, **args):
        """The MCP result of one call through answer_call, as a client gets it."""
        sent = []
        real, f.send = f.send, sent.append
        try:
            f.answer_call(1, name, self.comps, tool, args, meta)
        finally:
            f.send = real
        return sent[0]["result"]

    def logged(self):
        with open(f.TOOL_LOG) as fh:
            return [json.loads(line) for line in fh]

    STAMP = {"fleet-shell/door": "mini0-ssh", "fleet-shell/call_id": "20261226T200000Z-ab12"}

    def test_a_stamped_run_writes_one_line_with_door_call_id_and_masked_command(self):
        self.call("alpha", "run", self.STAMP, command="echo hi # SECRET_TOKEN=hunter2hunter2", cwd="/tmp")
        (line,) = self.logged()
        self.assertEqual((line["door"], line["call_id"], line["computer"], line["tool"]),
                         ("mini0-ssh", "20261226T200000Z-ab12", "alpha", "run"))
        self.assertEqual((line["command"], line["cwd"], line["exit_code"], line["timed_out"]),
                         ("echo hi # SECRET_TOKEN=***", "/tmp", 0, False))
        self.assertEqual(oct(os.stat(f.TOOL_LOG).st_mode & 0o777), "0o600")

    def test_handle_hands_a_tools_call_meta_to_the_log(self):
        calls = []
        sent = []
        real, f.send = f.send, sent.append
        try:
            f.handle({"jsonrpc": "2.0", "id": 5, "method": "tools/call",
                      "params": {"name": "run", "arguments": {"command": "true"}, "_meta": self.STAMP}},
                     "alpha", self.comps, calls)
            for t in calls:
                t.join(30)
        finally:
            f.send = real
        (line,) = self.logged()
        self.assertEqual((line["door"], line["call_id"]), ("mini0-ssh", "20261226T200000Z-ab12"))

    def test_a_call_without_a_stamp_is_logged_as_direct(self):
        self.call("alpha", "run", command="true")
        (line,) = self.logged()
        self.assertEqual((line["door"], line["call_id"]), ("direct", None))

    def test_the_line_holds_the_command_cut_at_300_characters_and_never_the_output(self):
        r = self.call("alpha", "run", self.STAMP, command="printf 'OUT-%s' MARKER; : " + "x " * 400)
        self.assertEqual(json.loads(r["content"][0]["text"])["stdout"], "OUT-MARKER")
        (line,) = self.logged()
        self.assertEqual(len(line["command"]), 300)
        self.assertNotIn("OUT-MARKER", json.dumps(line))
        self.assertFalse({"stdout", "stderr", "output"} & set(line))

    def test_a_background_run_and_a_job_read_log_their_job_id(self):
        r = json.loads(self.call("alpha", "run", self.STAMP, command="sleep 20", background=True)["content"][0]["text"])
        self.call("alpha", "job_read", self.STAMP, job_id=r["job_id"])
        started, read = self.logged()
        self.assertEqual((started["background"], started["job_id"]), (True, r["job_id"]))
        self.assertEqual((read["tool"], read["job_id"]), ("job_read", r["job_id"]))

    def test_a_failed_call_logs_its_error_and_a_fetch_its_path(self):
        self.call("gamma", "run", self.STAMP, command="true")
        self.call("alpha", "fetch", self.STAMP, path="/nonexistent/file.png")
        failed, fetched = self.logged()
        self.assertIn("did not answer ssh", failed["error"])
        self.assertEqual(fetched["path"], "/nonexistent/file.png")

    def test_an_unwritable_log_leaves_the_answer_unchanged(self):
        f.TOOL_LOG = os.path.join(self.root, "no-such-folder", "tool-calls.jsonl")
        r = self.call("alpha", "run", self.STAMP, command="echo fine")
        self.assertFalse(r["isError"])
        self.assertEqual(json.loads(r["content"][0]["text"])["stdout"], "fine\n")

    def test_the_log_rotates_at_10_mb_and_keeps_four_old_files(self):
        with open(f.TOOL_LOG, "w") as fh:
            fh.write("x" * (f.LOG_MAX + 1))
        for i in range(1, 5):
            with open("%s.%d" % (f.TOOL_LOG, i), "w") as fh:
                fh.write("old%d" % i)
        self.call("alpha", "run", self.STAMP, command="true")
        self.assertEqual(len(self.logged()), 1)
        self.assertEqual(os.path.getsize(f.TOOL_LOG + ".1"), f.LOG_MAX + 1)
        self.assertEqual([open("%s.%d" % (f.TOOL_LOG, i)).read() for i in (2, 3, 4)], ["old1", "old2", "old3"])
        self.assertFalse(os.path.exists(f.TOOL_LOG + ".5"))

    def write_calls(self, rows):
        with open(f.TOOL_LOG, "w") as fh:
            for minutes_ago, door, computer, tool in rows:
                t = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() - minutes_ago * 60))
                fh.write(json.dumps({"time": t, "call_id": "c", "door": door, "computer": computer,
                                     "tool": tool, "command": "cmd " + t}) + "\n")

    def recent(self, **args):
        r = self.call("all", "recent_calls", **args)
        self.assertFalse(r["isError"], r["content"][0]["text"])
        # Each earlier recent_calls is itself a logged call on computer "all"; these tests read the rest.
        return dict(r["structuredContent"], calls=[c for c in r["structuredContent"]["calls"] if c["computer"] != "all"])

    def test_recent_calls_is_itself_logged_with_its_filters(self):
        self.call("all", "recent_calls", self.STAMP, door="mini0-ssh", limit=5)
        (line,) = self.logged()
        self.assertEqual((line["tool"], line["computer"], line["filters"]),
                         ("recent_calls", "all", {"door": "mini0-ssh", "limit": 5}))

    def test_recent_calls_answers_oldest_first_within_the_window(self):
        self.write_calls([(30, "mini0-ssh", "alpha", "run"), (300, "mini0-ssh", "alpha", "run"),
                          (10, "infinitary-app", "beta", "fetch")])
        r = self.recent()
        self.assertEqual([c["tool"] for c in r["calls"]], ["run", "fetch"])
        self.assertIn("infinitary-app beta fetch", r["lines"][-1])
        self.assertEqual(len(self.recent(since_minutes=400)["calls"]), 3)

    def test_recent_calls_filters_by_door_and_computer_and_keeps_the_newest_limit(self):
        self.write_calls([(50, "mini0-ssh", "alpha", "run"), (40, "infinitary-app", "alpha", "run"),
                          (30, "mini0-ssh", "beta", "run"), (20, "mini0-ssh", "alpha", "job_read")])
        self.assertEqual([c["tool"] for c in self.recent(door="mini0-ssh", computer="alpha")["calls"]],
                         ["run", "job_read"])
        self.assertEqual([c["door"] for c in self.recent(door="infinitary-app")["calls"]], ["infinitary-app"])
        self.assertEqual([c["tool"] for c in self.recent(computer="alpha", limit=1)["calls"]], ["job_read"])

    def test_recent_calls_refuses_out_of_range_arguments(self):
        for bad in ({"since_minutes": 10081}, {"limit": 501}, {"door": "elsewhere"}, {"computer": "nowhere"}):
            self.assertTrue(self.call("all", "recent_calls", **bad)["isError"], bad)

    def test_a_planted_secret_in_a_command_is_masked_in_the_line_and_in_recent_calls(self):
        secret = "sk-planted0123456789ABCDEFGHIJKL"
        self.call("alpha", "run", self.STAMP, command="curl -H 'Authorization: Bearer %s' http://x.test" % secret)
        self.assertNotIn(secret, open(f.TOOL_LOG).read())
        self.assertNotIn(secret, json.dumps(self.recent()))

    def test_recent_calls_is_listed_read_only_on_fleet_jobs_only(self):
        tools = {t["name"]: t for t in f.tool_defs("all", self.comps)}
        self.assertTrue(tools["recent_calls"]["annotations"]["readOnlyHint"])
        self.assertIn("start of a session", tools["recent_calls"]["description"])
        self.assertNotIn("recent_calls", [t["name"] for t in f.tool_defs("alpha", self.comps)])


def f_read(path):
    try:
        with open(path) as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return None


class Door(unittest.TestCase):
    """The real jungle_stdio.py against a stand-in HTTP Jungle."""

    def setUp(self):
        self.home = tempfile.mkdtemp(prefix="fleet-door-test-")
        self.addCleanup(shutil.rmtree, self.home, True)
        os.makedirs(os.path.join(self.home, ".config/fleet-shell"))
        os.makedirs(os.path.join(self.home, ".local/share/fleet-shell"))
        for n in ("mini0-gateway.token", "infinitary.token"):
            with open(os.path.join(self.home, ".config/fleet-shell", n), "w") as fh:
                fh.write("tok-" + n)
        self.bodies = []
        bodies = self.bodies

        class H(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                bodies.append(body)
                out = json.dumps({"jsonrpc": "2.0", "id": body["id"], "result": {"isError": False}}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(out)))
                self.end_headers()
                self.wfile.write(out)

            def log_message(self, *a):
                pass

        self.srv = http.server.HTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.addCleanup(self.srv.server_close)
        self.addCleanup(self.srv.shutdown)

    def through_door(self, messages, ssh):
        env = {"HOME": self.home, "PATH": os.environ["PATH"],
               "FLEET_SHELL_JUNGLE": "http://127.0.0.1:%d/mcp" % self.srv.server_address[1]}
        if ssh:
            env["SSH_CONNECTION"] = "100.64.0.1 5000 100.64.0.2 22"
        p = subprocess.run(["/usr/bin/python3", os.path.join(HERE, "jungle_stdio.py")], env=env, timeout=30,
                           input="".join(json.dumps(m) + "\n" for m in messages).encode(),
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.assertEqual(p.returncode, 0, p.stderr)
        with open(os.path.join(self.home, ".local/share/fleet-shell/calls.jsonl")) as fh:
            return [json.loads(line) for line in fh]

    INIT = {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}}

    def test_each_door_stamps_its_name_and_a_call_id_and_keeps_the_callers_meta(self):
        for ssh, door in ((True, "mini0-ssh"), (False, "infinitary-app")):
            del self.bodies[:]
            call = {"jsonrpc": "2.0", "id": 2, "method": "tools/call",
                    "params": {"name": "run", "arguments": {"command": "true"},
                               "_meta": {"progressToken": "p1", "fleet-shell/door": "forged"}}}
            lines = self.through_door([self.INIT, call], ssh)
            sent = [b for b in self.bodies if b["method"] == "tools/call"][0]["params"]
            self.assertEqual(sent["_meta"]["fleet-shell/door"], door)
            self.assertEqual(sent["_meta"]["progressToken"], "p1")
            self.assertRegex(sent["_meta"]["fleet-shell/call_id"], r"^\d{8}T\d{6}Z-[0-9a-f]{4}$")
            self.assertEqual(sent["arguments"], {"command": "true"})
            self.assertEqual((lines[-1]["door"], lines[-1]["call_id"]), (door, sent["_meta"]["fleet-shell/call_id"]))
            os.remove(os.path.join(self.home, ".local/share/fleet-shell/calls.jsonl"))

    def test_other_messages_pass_without_a_stamp_and_calls_get_distinct_ids(self):
        calls = [{"jsonrpc": "2.0", "id": i, "method": "tools/call", "params": {"name": "run"}} for i in (2, 3)]
        self.through_door([self.INIT, {"jsonrpc": "2.0", "id": 9, "method": "tools/list"}] + calls, True)
        self.assertNotIn("_meta", [b for b in self.bodies if b["method"] == "initialize"][0].get("params", {}))
        self.assertNotIn("params", [b for b in self.bodies if b["method"] == "tools/list"][0])
        ids = [b["params"]["_meta"]["fleet-shell/call_id"] for b in self.bodies if b["method"] == "tools/call"]
        self.assertEqual(len(set(ids)), 2)


if __name__ == "__main__":
    unittest.main()
