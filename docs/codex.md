# agent-chat on Codex

Codex starts agent-chat's MCP server the way Claude Code does, but it renders no channel
push. What has shipped:

- **S1.** The server detects a Codex host (`AGENT_CHAT_HOST=codex`, or a parent process
  named `codex`), registers it under a Codex session id (below), and serves instructions
  that make no `<channel>` claim.
- **S2.** Every push to a Codex host is also written to a spool (below). `chat_inbox`
  clears what it returns, and the directory goes when the server exits (under `codex run`,
  its records move first; see S4).
- **S3.** A hook that tells the model what waits in that spool (below).
- **S4.** `agent-chat codex run`, a supervisor that delivers that spool into the thread,
  waking an idle session (below).
- **`codex queue`.** Delivery into the threads of any other Codex (CC-1765, below).

## One identity and one spool per thread

One Codex process can serve several threads, and it starts one agent-chat MCP server for
each. What keys a session depends on whether `agent-chat codex run` supervises it:

| Session           | Session id               | Spool                                  |
| ----------------- | ------------------------ | -------------------------------------- |
| Under `codex run` | `codex:<hostPid>@<host>` | `<state>/codex-hosts/<hostPid>/inbox`  |
| Any other Codex   | `codex:<threadId>`       | `<state>/codex-threads/<mcpPid>/inbox` |

For a Codex that `codex run` does not supervise (CC-1765):

- **The first agent-chat tool call names the thread.** Codex sends the thread id with every
  tool call and nowhere earlier. The server registers under it before the tool runs. Until
  then the session is reachable under a name derived from its directory, and the broker
  keeps no durable identity for it.
- **A reloaded thread gets its name back** at that first call, if no other session holds it.
  Mail that came in under the derived name before then stays in the spool, because the broker
  keys an inbox on the current name. `chat_inbox` returns that mail once, ahead of the
  reclaimed name's own inbox, and clears it.
- **The spool belongs to one server process.** One thread's exit leaves the others' records
  alone. A server that was killed leaves its directory, and the next one to start clears it.
  Undelivered messages stay in the broker, where `chat_inbox` finds those sent to the name
  the session holds now.

### Sub-agents have no session

A sub-agent thread gets its own MCP server, but it is not a session (CC-1773). Codex sends a
`_meta.sessionId` with each tool call: a main thread's equals its thread id, a user's fork
included, and a sub-agent's is its root thread's. When the two differ:

- **The server leaves the bus before the tool runs.** It gives up the derived name it took at
  start, so `chat_list` does not show it and `codex queue` never wakes it. Until that first
  call it can be listed for a moment. Codex starts a sub-agent's server only for its first tool
  call, so a sub-agent that makes none has no server and no row.
- **Only read tools run:** `chat_list`, `chat_activity`, `chat_transcript`, `agent_list`,
  `agent_logs`, `agent_profiles`, `session_budget` and `operator_brief`.
- **`chat_inbox` says there is no inbox.** The parent's messages are neither shown nor used up.
- **Every other tool is refused, `chat_send` included,** and the answer says to report to the
  parent, which can send. The broker takes a connection without a name for the human, so a
  sub-agent's message would otherwise carry the wrong sender.

A call without a usable `sessionId` counts as a main thread's. Under `agent-chat codex run`
none of this applies. From the code, a sub-agent there would still register under a derived name;
that is UNVERIFIED on a live Codex.

## Delivery by `codex queue`

For the same sessions, those `codex run` does not supervise, the MCP server hands each spooled
message to `codex queue --thread <threadId> --message <text>` (CC-1765). The process that holds
the thread then starts the turn. Nothing in `~/.codex` has to change beyond having agent-chat
as an MCP server, and the broker is not involved.

- **What the model sees.** A user-role message under the same peer header `codex run` uses.
  Messages that arrive within half a second share one turn.
- **Which Codex runs it.** The executable of the Codex that started the server, with that
  Codex's `CODEX_HOME`, both read from `/proc`. On macOS, `codex` on PATH with the default
  home. No shell is involved.
- **A failed or timed-out command (10 s) keeps the message.** It is tried again on the next
  push or agent-chat tool call, and otherwise after 30 s, doubling to 10 minutes. The broker
  log gets a `codex_queue_failed` line without the text. A command that reported the message
  as queued counts as delivered however it ended.
- **Receipt.** A `delivered_to_thread` row per message, with mode `queue`.

Each message has one deliverer:

| Meets                     | What happens                                                                                             |
| ------------------------- | -------------------------------------------------------------------------------------------------------- |
| `chat_inbox`, queue first | The message is one line: id, sender, "arrives as its own turn". `after` returns the text                 |
| `chat_inbox`, inbox first | It shows the text, and the queue drops its copy, even one the broker pushes later                        |
| S3 hook                   | Silent from the first tool call on. It speaks again while `codex queue` is failing, until a try succeeds |
| Mail for a name given up  | Whichever of the queue and `chat_inbox` takes it first removes it from the spool                         |

Limits:

- **A thread is reachable only after its first agent-chat tool call.** Nothing names it
  before that. What came in earlier goes out at that call.
- **A busy thread gets the message when its turn ends,** not during it.
- **Each batch costs a turn** on the account the thread runs on, and there is no cap.
- **An unloaded thread is not reached.** Its MCP server is gone, so the sender is told there
  is no active session.
- **An idle thread can take several seconds.** In the live probe `codex queue` had accepted the
  message about 0.6 s after the send, and Codex started the turn 8 to 10 s after it.
- **A message over 16,000 characters is cut.** `chat_inbox` returns the full text.
- **After a reload `chat_inbox` shows recent messages in full again,** including delivered
  ones, because what was handed over is remembered by the server process only.
- **Two rare cases can repeat a message:** a command killed at the timeout after Codex stored
  the message and before it said so, and a batch of reports of which `chat_inbox` already
  showed a part.

## S3: the inbox notice hook

`agent-chat inbox-hook --host codex <post|prompt|stop>` reads the spool that belongs to its
parent process, which is the Codex process that runs the hook. If that Codex has several
thread servers, it reads the one whose thread is the hook's `session_id`.

- **A notice, never a body.** Codex puts hook context in the developer role, which ranks
  above the user, so peer text must not go there. The hook prints the count, the senders
  and "call chat_inbox". The bodies arrive as `chat_inbox` tool output. A sender name is
  reduced to letters, digits and `._:@-`.
- **Each record is noticed once.** `post` and `prompt` print only when a record arrived
  since the last notice. Each record's notice is claimed with an exclusive create, so when
  parallel tool calls fire concurrent hooks only one prints it. Nothing is claimed out of
  the spool itself, so `chat_inbox` still returns every message.
- **Stop blocks once per turn.** `stop` blocks the turn end while anything waits, even if a
  tool hook already noticed it. It never blocks when Codex sets `stop_hook_active`, so the
  turn always ends.
- **A retired identity is silent.** When `AGENT_CHAT_AGENT_ID` names an identity that a
  teleport superseded, the hook prints nothing.
- **It never fails the tool call.** Any error means no output.

Add this to `~/.codex/config.toml` yourself, then trust the hooks when Codex asks:

```toml
[[hooks.PostToolUse]]
[[hooks.PostToolUse.hooks]]
type = "command"
command = "agent-chat inbox-hook --host codex post"
timeout = 10

[[hooks.UserPromptSubmit]]
[[hooks.UserPromptSubmit.hooks]]
type = "command"
command = "agent-chat inbox-hook --host codex prompt"
timeout = 10

[[hooks.Stop]]
[[hooks.Stop.hooks]]
type = "command"
command = "agent-chat inbox-hook --host codex stop"
timeout = 10
```

Limits:

- An idle session is not woken by the hook. It covers a busy session and its turn end only.
- On a multi-thread app-server host, such as the desktop daemon, a thread gets no notice
  until its first agent-chat tool call, because its spool cannot be told from the others'
  before that. After that call `codex queue` delivers, and the hook speaks only while that
  fails. That `session_id` equals the thread id there is UNVERIFIED on a live Codex.
- The pid match holds only if the hook command runs as a direct child of Codex. A wrapper
  script that forks instead of `exec`ing breaks it.

## S4: `agent-chat codex run`

`agent-chat codex run --name <name> [--resume <thread>] [--wake-cap <n>] [--codex <path>]
[codexArgs...]` starts `codex app-server` and owns one thread on it. Arguments after the
options go to `codex app-server`.

- **Its own MCP server.** The supervisor passes `-c` overrides that run agent-chat's MCP
  server under the app-server with `AGENT_CHAT_HOST=codex`, so that server spools (S2).
  Nothing in `~/.codex/config.toml` needs to change for it.
- **`--name`.** The name goes into that server's env as `AGENT_CHAT_NAME`, and the server
  registers under it at startup, before any turn, so peers can address the session by
  name. The name follows the agent-name rule (lowercase letters, digits, `-` and `_`). If
  another session holds it, the server registers under a name derived from the directory.
  `--name` is required: it is what undelivered records are kept under, and a name derived
  from the directory would hand one session's peer messages to whichever session next ran
  there.
- **`AGENT_CHAT_HOME`.** Codex passes MCP children only a short allowlist of variables, so
  the supervisor sets this one in that server's env. Without it the server would join the
  default broker while the supervisor watched another home's spool.
- **Delivery.** The supervisor watches the spool of its own Codex. Records go in as one
  user-role text input per drain, in arrival order, under a header saying they come from a
  peer and not the user. While a turn runs they go in as `turn/steer` on that turn. When
  the session is idle they start a new turn. If the turn ended before the steer arrived,
  they start a new turn instead. A record leaves the spool only after the RPC succeeded;
  on any other error it goes back for the next drain.
- **Delivery is at-least-once.** A supervisor that dies after the RPC succeeded and before
  it released the claim leaves a record the next drain delivers again. The bound is one
  extra delivery per such crash: the repeat releases the claim, so the record does not keep
  going round. A repeat usually lands in the next run's thread, and it carries the same
  `msg_id`, so a reader can tell it from a new message. A marker cannot remove this: written
  before the RPC, the same crash loses the record; written after, it leaves the same gap.
- **Idle wake is uncapped by default** (decision 511). Every record that arrives while the
  session is idle starts a turn, and each such turn costs one model turn.
- **`--wake-cap <n>`** allows at most `n` idle wakes per rolling hour. Over the cap,
  records wait in the spool, and the next wake the cap allows carries them all. A busy
  turn is still steered. When the cap trips, the broker posts one line from `agent-chat`
  to the session's spawner: a message to the agent that spawned it, or a notice in the
  human's queue for a session the human started. When no broker is running, or no
  session is registered from that Codex, the line goes to stderr instead.
- **Approval policy `never`.** The thread is started or resumed with
  `approvalPolicy: "never"`. The supervisor declines every request the app-server sends
  it, so an approval prompt would fail the tool call it gates.
- **A dead app-server loses nothing.** Whatever is undelivered when the app-server dies
  moves to `<state>/codex-pending/<name>`, and the next `codex run --name <name>` delivers
  it into its own thread. The pid dir always goes, so a later Codex on that pid inherits
  nothing.
- **Pending dirs expire.** At start, each `codex run` removes the pending dir of any other
  name unused for `codexPendingTtlHours` (in `config.json`, default 336, which is 14 days;
  `null` keeps them). Each removal logs a line to stderr and a `codex_pending_swept` row to
  the broker log. Those records no longer reach a thread, and `chat_inbox` still returns
  the messages.
- **Exit.** The supervisor exits with the app-server's exit code, or 128 plus the signal
  number when a signal ended it. SIGINT and SIGTERM are forwarded to the app-server.

## S6: the live wake probe

`AGENT_CHAT_LIVE=1 node scripts/codex-listen-live.mjs` runs the real `codex` binary under
`agent-chat codex run`, and as a plain app-server with two threads and with sub-agents, against a mock Responses server, with a scratch HOME, `CODEX_HOME`
and `AGENT_CHAT_HOME`, and with hooks trusted only in the scratch home. Run `npm run build`
first. It exits non-zero if an assertion fails. The probe names every run, since `codex run`
requires `--name` (CC-1684). The first five rows are from
the run of 2026-10-30, the next two from 2026-12-27, and the last from 2026-12-28, when all eight
passed. That one also passed on codex-cli 0.180.0.

| Assertion      | Pass means                                                                                                                                                              | Basement, codex-cli 0.162.1                                               |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Idle wake      | Within 10 s the marker reaches the model under the peer header, with a `UserMessage` in the rollout                                                                     | PASS, about 4.7 s                                                         |
| Mid-turn steer | The marker is in the request after the tool output; `sleep 20` exits 0; one turn ran                                                                                    | PASS                                                                      |
| No duplicate   | With the S3 hooks on, the marker is once in model input, as user; the hook's developer notice has no body                                                               | PASS                                                                      |
| Spool key      | Under the npm node wrapper, the supervisor finds `codex-hosts/<native pid>` through the real parent chain                                                               | PASS                                                                      |
| Failure path   | With the app-server killed, the supervisor exits non-zero, the pid dir goes, records move to `codex-pending/<name>`, and the next run under the name delivers each once | PASS (CC-1683, ac#1315): exit 137, 2 records kept, 1 copy in the next run |
| Two threads    | Each thread's message starts one turn in that thread only, as user text under the peer header                                                                           | PASS, about 9 s each                                                      |
| Busy thread    | A message sent mid-turn, with `chat_inbox` called in that turn, is one line there and arrives once in the next turn                                                     | PASS                                                                      |
| Sub-agents     | Of a thread and three sub-agents, two of which call agent-chat, only the thread is in `chat_list`, and a message to it reaches it alone                                 | PASS                                                                      |

Findings from the run:

- **Records survive the app-server dying (CC-1683).** The first run of this probe failed
  here: the MCP server's exit handler removed `codex-hosts/<pid>` with the returned records
  in it. They now move to `codex-pending/<name>` first.
- **The first message took about 4.7 s.** The spool dir does not exist until the first
  record, so the likely cause is the 5 s rescan. That cause is UNVERIFIED.
- **Hook trust is separate under `app-server`.** `--dangerously-bypass-hook-trust` is not
  accepted after `app-server`, and hooks do not run when it is given before it. The probe
  writes `hooks.state` from what `hooks/list` reports instead.

Not run: the Mac half, because Mac spawns are not wired, and a real-model run, which needs
owner approval.
