# Fleet shell

The fleet shell lets an agent run shell commands on each computer of the
fleet through MCP. Its source is `ops/fleet-shell/`; the copies that run live
outside this repository:

| Piece | Runs on | Installed at |
| --- | --- | --- |
| `fleet_shell_mcp.py` | the controller | `~/.local/share/fleet-shell/` (beside `computers.json`, `known_hosts`, `commands.jsonl`, `jobs.jsonl`) |
| `jungle_stdio.py` | the controller | `~/.local/share/fleet-shell/` (beside `calls.jsonl`, `tool-calls.jsonl`); the door script |
| `fleet-shell-run` | every computer, the controller included | `~/.local/bin/fleet-shell-run`, the forced command of the fleet-shell ssh key |

On the controller a separate MCP Jungle (loopback port 8342, enterprise mode)
registers one stdio server per computer, `shell-<name>`
(`fleet_shell_mcp.py --computer <name>`), plus `fleet-jobs`
(`fleet_shell_mcp.py --computer all`). Its clients, `infinitary` and `mini0-gateway`, reach
it through `jungle_stdio.py`; the bridge host's gateway reaches that as its
stdio server `fleet-shell`, which the `duet` group includes, so Claude Duet
sees the tools as `fleet-shell__shell-<name>__run` and so on behind
`/duet/mcp` (see `docs/jungle-gateway.md`).

## Tools

Per computer (`shell-<name>`):

- `run(command, timeout_s=30, cwd, background=false)`: waits up to
  `timeout_s` (at most 50 s). A command that ends in time answers `exit_code`,
  `stdout`, `stderr`, `timed_out`, `truncated`, `duration_ms` as it always
  has. One still running is not killed: it keeps running as a background job
  and the answer gives `job_id`, `output` (stdout and stderr merged, so far)
  and `next_offset`. `background: true` answers at once. Each call starts a
  fresh login shell, so `cd` never carries over: pass `cwd`.
- `fetch(path, width=1280)`: without `path`, a screenshot (`screencapture`
  on macOS, the main display; `grim` on Wayland, every output). With the path
  of a PNG, JPEG, GIF, WebP, HEIC, TIFF or BMP file, that picture. A picture
  comes back as MCP image content, at most `width` pixels wide (never
  enlarged) and 700 KiB, converted with `sips` or ImageMagick when needed
  (an animation that needs converting keeps one frame), with a text block
  giving its size in pixels and bytes. A UTF-8 file of up to 50,000 bytes
  comes back as `text` with `bytes`; a larger or binary file is refused with
  its size.
- `job_read(job_id, offset=0, max_bytes=50000)`: output from a byte offset (a
  negative offset counts from the end); answers `text`, `next_offset`, `more`,
  `done`, `state`, `exit_code`.
- `job_wait(job_id, timeout_s=30, offset, max_bytes)`: waits until the job
  ends or `timeout_s` (at most 45 s) passes, then reads like `job_read`.
- `job_kill(job_id)`: SIGTERM to the job's process group, SIGKILL after 3 s.
- `job_list(limit=20)`: that computer's jobs, newest first.

Every answer from a computer also carries `finished_jobs` when background
jobs there ended since an answer last reported them (job id, exit code,
output size), since a caller cannot be woken when a job ends.

Fleet-wide (`fleet-jobs`):

- `recent_jobs(limit=20, since_hours=24, state=any|running|finished, machine)`:
  reads the ledger, asks each computer that has listed jobs for their state in
  parallel (one ssh call each, about 10 s at most) and answers newest first:
  machine, job id, command, started, state, exit code, runtime and the last
  400 bytes of output. A computer that does not answer shows its jobs as last
  known, marked `unreachable`. Only commands that went to the background
  through the fleet shell are listed.

- `recent_calls(since_minutes=120 up to 10080, door, computer, limit=100 up to 500)`:
  reads the call log (below) and answers oldest to newest, as rows and one
  text line per call. Its description tells a session to call it at its start,
  or after switching accounts, to see recent shell work.

macOS refuses a screenshot taken over ssh until Screen Recording is allowed
for remote login on that Mac (Privacy & Security); `fetch` then answers with
macOS's "could not create image from display". Fetching files needs nothing.

`run(name, comp, args)` is also imported as a Python module by other local
tools (the versions panel), so its signature and its done-in-time answer
fields are a contract.

## Jobs on disk

Each job is a folder on its own computer,
`~/.local/state/fleet-shell/jobs/<job_id>/`, written only by the Python
standard library (nothing to install):

- `meta.json` command, cwd, start time; `pid.json` the command's process group
- `out.log` stdout and stderr merged in arrival order (capped at 64 MiB);
  `err.ranges` which byte runs came from stderr, so a run that ends in time
  still answers them apart
- `exit.json` exit code and end time; `lock` held by the job's supervisor for
  its whole life, so no `exit.json` and a free lock means `lost` (the
  supervisor died, for example in a restart)
- `background` once a run answered before the job ended; `seen` once an
  answer reported it ended

A run that ends in time removes its folder. Finished jobs are removed after 7
days, oldest first past 1 GiB. Running jobs are never removed or stopped by
the fleet shell; `job_kill` is the only way it stops one.

The controller's ledger, `~/.local/share/fleet-shell/jobs.jsonl`, gets one
masked line when a run goes to the background and one when a job is seen to
end (same masking and 10 MB rotation as `commands.jsonl`).

## Wrapper protocol

`fleet-shell-run` reads one JSON line and writes one. A request without
`"v"` is the original protocol and keeps its original behavior exactly (the
command is killed at its limit), so a computer still on the old wrapper and a
controller still on the old server both keep working during a rollout. A
request with `"v": 2` names an `op`: `run`, `fetch`, `read`, `wait`, `kill`,
`list` or `status`. The server always sends `"v": 2`; an old wrapper ignores the extra
fields and answers a run the old way, which the server passes on with a note,
and refuses job ops, which the server reports as an older wrapper.

## Call log

`jungle_stdio.py` is the door script: it bridges stdio MCP to the shell Jungle
(loopback 8342) with the token of its door. Infinitary's app starts it
directly (door `infinitary-app`); the bridge host's gateway runs it over ssh
(door `mini0-ssh`, chosen by `SSH_CONNECTION`; Claude and Duet share it, so the
log names the door, not the Claude account). It stamps each `tools/call` with
`params._meta["fleet-shell/door"]` and `["fleet-shell/call_id"]` (UTC stamp
plus 4 hex), keeps the caller's other `_meta`, and writes the `call_id` into
its `calls.jsonl` line. MCP Jungle 0.4.6 passes `_meta` to the stdio server
unchanged.

`fleet_shell_mcp.py` appends one line per call to `tool-calls.jsonl` (0600,
beside `commands.jsonl`) once the answer is sent: `time` (call start, UTC),
`call_id`, `door` (`direct` when no stamp arrived, such as an admin call that
skips the door), `computer`, `tool`, `duration_ms`; the subject (`run`: the
`mask()`ed command cut at 300 characters, `cwd`, `background`; `fetch`: `path`
or `screenshot`; job tools: `job_id`; `recent_jobs` and `recent_calls`: their
filters); and the result (`exit_code`, `timed_out`, `job_id`, or a masked
`error`). Output, stderr and picture data are never written. The file rotates
at 10 MB to `.1` through `.4`. A failed write goes to stderr and never changes
an answer. `commands.jsonl` and `calls.jsonl` are unchanged, and the versions
panel's direct `run()` writes no call line.

## Install, update and roll back

Copy `ops/fleet-shell/` to the computer and run, there:

```sh
sh install.sh wrapper          # every computer
sh install.sh server           # the controller only
sh install.sh door             # the controller only: jungle_stdio.py
sh install.sh restore wrapper  # puts back the newest backup install.sh made
```

Install backs up the file it replaces (`<file>.bak-<stamp>`) and refuses a
file that does not compile. Roll out wrappers first, then the server.

When the tool list changes, refresh both Jungles (a registry change reaches
only new connections):

1. On the controller, `register --force -c <conf>` each changed `shell-<name>`
   on port 8342 (`export` writes the current confs), and `register` a new
   server such as `fleet-jobs` the same way. A new server also has to be added
   to the allow list of both clients, `infinitary` and `mini0-gateway`.
2. On the bridge host's gateway (port 8338), `register --force -c` the
   `fleet-shell` server with its exported conf; the `duet` group keeps it.
3. Check `curl -s 'http://127.0.0.1:8338/api/v0/tools?server=fleet-shell'`
   lists the new tools, then reconnect the client.

## Tests

```sh
python3 -m unittest ops/fleet-shell/test_fleet_shell.py
```

They run the real wrapper and server, with each computer a scratch home
folder and only the ssh hop replaced; `bun run test` runs them too.
