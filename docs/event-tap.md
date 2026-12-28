# Event tap

Every connector door ends at MCP Jungle. The tap sits just in front of Jungle
and sends one OpenTelemetry log record to a listener for each `tools/call`, so
any screen that reads the listener can follow what was actually called.

```
door (Pomerium hop) ──► event tap 127.0.0.1:8336 ──► MCP Jungle 127.0.0.1:8338
                             └─► listener /v1/logs (sent on the side)
```

It passes requests and replies through unchanged, chunk by chunk. A listener
that is down or slow only loses reports.

## Settings

| Variable | Default | |
| --- | --- | --- |
| `EVENT_TAP_PORT` | `8336` | listens on 127.0.0.1 only |
| `EVENT_TAP_UPSTREAM` | `http://127.0.0.1:8338` | MCP Jungle |
| `EVENT_TAP_OTLP_URL` | unset | the listener's `/v1/logs`; unset reports nothing |
| `EVENT_TAP_TOKEN_FILE` | unset | the listener's sender token |

## The bridge's own doors

While the doors also live in the bridge, they report from inside it: set
`EVENT_TAP_OTLP_URL` and `EVENT_TAP_TOKEN_FILE` in the bridge's `.env` and
restart. No tap process is needed, and unsetting the URL turns it off.

## Turning it on

Run `bun run event-tap`, then point the Pomerium hop at it:
`JUNGLE_UPSTREAM=127.0.0.1:8336` in `pomerium.env`, render, and reload. Undo by
setting it back to 8338. Stopping the tap while the hop points at it takes the
doors down, so run it under a supervisor.

## What a record holds

`service.name` `mcp-tap`, `event.name` `mcp_call`, and: `tool_name`,
`tool_input`, `source` (the Jungle group, so the door), `session.id`,
`duration_ms`, `success`, `error_type`, `tool_result_size_bytes`,
`infinitary.computer` for fleet shell calls, `infinitary.task.key` and
`decision_type`. Replies themselves are never sent.

So that a tool-event reader can show a row without knowing about the tap, the
record also carries the door and arguments as its body, and `fleet_shell.tool`,
`fleet_shell.call_id`, `fleet_shell.computer` and `process.exit.code` (0 ok,
1 failed).

`tool_input` has secrets hidden (`src/lib/redact.ts`) and each text cut at 300
characters. For messages to agents (Infinitary `talk_to_first_mate`,
`chat_send`, `reply`) it keeps up to 4,000, so what was said is on record.

`decision_type` says whether the call named its task:

- `named`: the call's arguments held a task key or bead id, and
  `infinitary.task.key` is that. A letters-only bead id counts when it is the
  `id` of a beads tool.
- `loose`: it named none, and no `infinitary.task.key` is sent.

The tap never copies an earlier call's task onto a later one. One session covers
many asks, so a copied key was often wrong and read like a real one. A view that
wants to guess can work it out from `session.id` and the named calls before,
and should not count a standing notes bead as the work in hand. Records made
before this change may say `carried`: treat that key as a guess.

The listener's disk copy keeps only an allow list of attribute names. The tap
uses names already on it.

## Not covered

- Calls that reach Jungle without going through the tap.
- A new ask with no task key yet has no way to be named.
