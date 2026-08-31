# Verified Runtime Surfaces

This document retains verified source and platform facts used by the v2 architecture. It is a
reference, not an implementation plan. `_docs/v2-plan.md` is authoritative.

## Herdr protocol

Verified against Herdr 0.7.5, protocol 17:

- A session's socket is `~/.config/herdr/sessions/<session>/herdr.sock`, and the session-less
  Herdr — what a bare `herdr` client reaches — is at `~/.config/herdr/herdr.sock`. Crook picks
  between them with `HERDR_SESSION` and `HERDR_SOCKET_PATH`; see `resolveHerdrSocketPath`.
  (The original note here named `sessions/personal/` as "the default", which was true of the
  machine it was written on and not of Herdr.)
- Framing is newline-delimited JSON over a Unix socket.
- Requests use `{id, method, params}`.
- Success responses use `{id, result}` and errors use `{id, error:{code,message}}`.
- Server events use `{event,data}`.
- Herdr closes a connection after answering a non-subscription request.
- One-shot requests therefore use a fresh connection.
- `events.subscribe` uses a dedicated persistent connection with reconnect and resubscribe.

Useful public surfaces:

| Surface | Verified use |
|---|---|
| `session.snapshot` | Current workspaces, tabs, panes, layouts, agents, and focus |
| `agent.list` / `agent.get` | Agent presentation, status, cwd, session reference, and pane ownership |
| `pane.agent_status_changed` | Live attention and working-state changes |
| `pane.read` | Recent or visible terminal text |
| `pane.send_input` / `pane.send_keys` / `pane.send_text` | Terminal input and key-level actions |
| `agent.prompt` | Prompt an interactive pane agent |
| `pane.split` | Create a pane with `cwd` and `env` |
| `agent.start` | Start an agent in a pane with explicit arguments |
| `pane.report_metadata` / `workspace.report_metadata` | Structured integration metadata |
| `pane.report_agent_session` | Agent session identity reported by integrations |

The browser WebSocket API cannot set an `Authorization` header. Crook's `/ws` endpoint
already authenticates with the `?token=` query parameter.

## Herdr ownership boundaries

Herdr owns terminal topology and state inference. Crook should consume rather than duplicate:

- Pane, workspace, and tab identity.
- Foreground agent detection.
- `cwd` and `foreground_cwd`.
- Terminal titles.
- `interactive_ready` and `launch_pending`.
- `agent_status`, `revision`, and `state_change_seq`.

Herdr reports one root agent per pane. It does not expose a normalized subagent tree. Agent
status may be supplied by an installed agent integration or inferred from terminal behavior,
depending on the agent. Crook must not derive a competing root status state machine.

Installed Herdr integrations follow these conventions:

- They are gated by `HERDR_ENV`, `HERDR_SOCKET_PATH`, and `HERDR_PANE_ID`.
- `HERDR_PANE_ID` is the pane join key.
- Reports carry a monotonic `seq` so out-of-order writes cannot regress state.
- Sources are namespaced.
- Calls are fire-and-forget with a short timeout and must not block or crash the agent.

## OpenCode server

Verified against OpenCode 1.18.9. `opencode serve --port <port>` binds to localhost.

| Surface | Verified use |
|---|---|
| `POST /session` `{title}` | Create a root session |
| `POST /session/:id/prompt_async` | Send an asynchronous prompt |
| `GET /event` | SSE stream for sessions, messages, parts, status, and permissions |
| `GET /session/:id` | Session information including `parentID` and agent role |
| `GET /session/:id/message` | Full transcript with message roles and parts |
| `POST /session/:id/permissions/:permissionId` | Reply with `once`, `always`, or `reject` |
| `GET /global/health` | Server readiness |
| `GET /config` | Effective project configuration |

Verified event and data behavior:

- A subagent is a separate session with `parentID` set to its parent.
- Child parts and idle events use the child `sessionID`.
- `message.part.updated` includes `text`, `reasoning`, `tool`, `step-start`, and
  `step-finish` parts.
- Tool state progresses through pending, running, completed, or error and carries input and
  output.
- Text and reasoning stream through `message.part.delta` with `field:"text"`.
- `permission.asked` carries the permission ID, session ID, patterns, metadata, always
  patterns, and related tool call.
- `permission.replied` is available to confirm permission completion.
- `GET /session` includes historical sessions across projects. A gateway-owned source must
  expose only sessions it created and their descendants.
- Project `opencode.json` permission settings are honored by `serve`.
- The server has no authentication unless configured. It must remain bound to `127.0.0.1`.

Verified gateway mechanics:

- Free-port allocation.
- Detached process groups.
- Health polling.
- Graceful process-group termination followed by forced termination.
- SSE idle reconnect.
- 150 ms text-delta batching.
- Pending-delta ordering that avoids double-appending cumulative updates.
- Owned-session tracking that excludes historical sessions.

These mechanics remain private to the normalized OpenCode source.

## Claude sessions

Verified against the live Herdr and Claude setup:

- Herdr exposes Claude's `agent_session` as one reference with `kind:"id"` and a UUID value.
- Herdr's Claude hook sends `agent_session_path`, but Herdr 0.7.5 does not surface that path.
- The session UUID is the root JSONL filename.
- The expected transcript path is
  `${CLAUDE_CONFIG_DIR:-~/.claude}/projects/<slug(cwd)>/<sessionId>.jsonl`.
- For `/home/you/projects/crook`, the current slug form is `-home-you-projects-crook`.
- An exact filename scan is a valid fallback because the session ID is the filename.
- Current subagents use `<sessionId>/subagents/agent-<id>.jsonl` with a sibling
  `.meta.json` file.
- Subagent metadata includes `agentType`, `description`, `toolUseId`, and `spawnDepth`.
- `toolUseId` links a child to the exact parent tool call.
- Older transcript layouts may contain inline `isSidechain` and `parentUuid` entries.
- Assistant entries may contain multiple content blocks under one entry UUID.
- Tool use and results are correlated by `tool_use_id`.
- Model and token usage may be present on message records.

Claude and terminal-capture sources should consume Herdr's root status as authoritative and
add conversation content around it.

## Terminal capture

The gateway terminal-capture source owns:

- Reading `recent_unwrapped` terminal content.
- ANSI and terminal-chrome removal.
- Claude marker recognition.
- Generic paragraph, code, thinking, tool, and question extraction.
- Model-status extraction.
- Composer removal.

The parser is heuristic. Ambiguous matches become plain text instead of carrying a quality or
confidence label to the PWA.

## PWA and push

Reusable generic UI behavior:

- Mobile `100dvh` chat layout and safe-area padding.
- Desktop modal sizing and backdrop treatment.
- Sticky transcript scrolling.
- Markdown rendering through `react-markdown`, `remark-gfm`, and `remark-breaks`.
- Generic code, thinking, and tool presentation.
- Pure-CSS subagent connectors aligned around the existing header geometry.
- Composer, icon button, sheet, header, settings, and icon primitives.

Push uses `web-push` with `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, and `VAPID_SUBJECT`.
Development keys can be generated with `pnpm --filter @crook/gateway gen:vapid`. Web Push
requires a secure context except on localhost. The custom service worker uses the Vite PWA
`injectManifest` strategy. Blocked notifications carry `/c/<conversation-id>`; a click
navigates an existing client before focusing it, or opens a new window at that URL.

## Herdr declaration surfaces

Verified against Herdr **0.8.0, protocol 19** (the earlier notes above were taken against
0.7.5 / protocol 17). Probed live over the socket with one-shot requests against scratch
panes; no production code changed. The question behind this section is which of Crook's
*inferences* can be replaced by a *declaration* from Crook, and which compensating heuristic
each one would make deletable.

### Summary

| Question | Answer |
|---|---|
| Can Crook declare a pane's agent session identity? | **No** — only a recognized integration source may |
| Can Crook declare a pane's agent state? | **No** — same gate |
| Can Crook suppress Herdr's screen-scraped status? | **Not established**; `clear_agent_authority` is source-scoped, not a scraper switch |
| Can standby be registered as its own agent kind? | **No** — agent ids are a closed set in the binary |
| Can Crook attach arbitrary per-pane metadata? | **Yes**, but it is **lost on Herdr restart** |
| Can a plugin hook session restore? | **No** — no restore or server-start event exists |
| Does a plugin grant extra privilege? | **No** — no credential; same gate as any client |
| Does Herdr relaunch native CLIs on restart? | **Yes** — `<cli> --resume <session-id>`, demonstrated |

### Reporting authority is gated by `source`

`pane.report_agent` and `pane.report_agent_session` are accepted from a **recognized
integration source only**. A report carrying `source: "crook:spike"`, `"crook"`,
`"spike:claude"`, or `"herdr:crook"` returns `{"type":"ok"}` and is **silently discarded** —
`agent_session` stays null. The same call with `source: "herdr:claude"` on the same pane is
applied immediately.

`herdr:opencode` reporting `agent: "opencode"` was also discarded, so the rule is not a
`herdr:` prefix check. Testing each source alone on a freshly created pane isolated it
further:

| Source | Virgin-pane result |
|---|---|
| `herdr:claude` | accepted |
| `herdr:codex` | accepted (despite the integration being *outdated*, v6 < v7) |
| `herdr:cursor` | accepted |
| `herdr:opencode` | **rejected** (despite the integration being *current*, v9) |
| `crook:*`, `crook`, `spike:claude`, `herdr:crook` | rejected |

So the gate is **not** the installed-integration set — an outdated integration still carries
authority while a current one does not. The predicate is per-agent: the source must be
`herdr:<agent>` for an agent Herdr knows, **and that agent must support session identity**.
OpenCode does not, at any version.

This means OpenCode's missing session id is a deliberate Herdr-side capability gap, not a
reporting failure Crook can route around. `unresumableSessionId()` is permanently required
for OpenCode.

**Consequence:** Crook cannot declare identity under its own namespace. To declare at all it
would have to report as `herdr:claude` — the same source Herdr's own installed hook uses,
where the two would overwrite each other. This is the single most important result of the
spike and it invalidates the plan's assumption that a namespaced Crook integration could
supply authoritative identity.

### `seq` is a monotonic guard, and a stale one wedges the pane silently

Every report and clear carries an optional `seq`. A report whose `seq` does not beat the
stored value is **discarded with an `ok` response** — there is no rejection signal.

Herdr's own Claude hook uses `report_seq = time.time_ns()`
(`~/.claude/hooks/herdr-agent-state.sh`), i.e. **nanoseconds**. Millisecond-scale seqs are
~10^6 times too small and are therefore permanently ignored on any pane the real integration
has touched. During the spike a scratch pane was driven into a state where every subsequent
report and every clear returned `ok` and changed nothing, while a phantom `agent_session`
remained attached to a pane with no agent process at all.

**Any Crook code calling these methods must use `time.time_ns()`-scale seqs.** An `ok` from
these methods means "accepted for consideration", not "applied" — the only way to know is to
re-read the pane.

### `pane.clear_agent_authority` — params `{pane_id, source?, seq?}`

Not modelled in `packages/shared/src/protocol.ts`.

- Source-scoped clear reliably removed a source's own *state* report (agent and
  `agent_status` returned to `null` / `unknown`).
- It did **not** remove an `agent_session` established by `report_agent_session`; the session
  survived both scoped and unscoped clears once its `seq` floor had been raised.
- It is scoped to reported authority. **It was not shown to disable screen-derived
  detection**, and its parameters suggest it is the counterpart to `report_agent` rather than
  a scraper switch. The hypothesis that Crook could silence Herdr's regex detection on a pane
  it owns is unverified and currently unsupported.

### Screen-scraped detection is confirmed as the state source

Herdr's agent state comes from TOML rule packs at
`~/.local/state/herdr/agent-detection/remote/<agent>.toml`, matched against terminal regions
(`osc_title`, `bottom_non_empty_lines(n)`, `after_last_horizontal_rule`, `prompt_box_body`,
`whole_recent`). `claude.toml` derives `blocked` from `"do you want to proceed?"` plus
`"esc to cancel"`; `opencode.toml` derives `working` from `"esc to interrupt"`.

Crook's transfer-readiness gate is therefore built on screen scraping at its root, which is
the fact behind `conservativeStatus()` existing in both `herdr.ts` and `herdr-observer.ts`.

### OpenCode has no session identity — confirmed live

In the live snapshot, pane `w6:p9` running OpenCode reports `agent: "opencode"`,
`agent_status: "done"`, and `agent_session: null`, while the Claude pane carries a full
`agent_session` from `herdr:claude`. This is the direct cause of `unresumableSessionId()`
(`apps/gateway/src/herdr.ts:150`).

Because the OpenCode integration is installed and current (v9) yet still produces no session
reference, and because Crook cannot report identity under its own source, **`unresumableSessionId`
cannot be removed** by any Crook-side change available today.

### Agent ids are a closed set — standby cannot have its own identity

A `crook-standby` detection manifest placed at both
`~/.config/herdr/agent-detection/crook-standby.toml` and
`~/.local/state/herdr/agent-detection/local/crook-standby.toml`, followed by
`server.reload_agent_manifests`, was ignored. `server.agent_manifests` continued to list only
the built-in agents, and the binary contains the string `skipping unknown remote manifest agent`
alongside a fixed agent-id list.

`server.agent_manifests` does expose `source_kind` (`remote` / `bundled`) and
`local_override_shadowing_remote`, so local overrides exist — but only to shadow an agent
Herdr already knows. **The `crook:standby` substring filter in `herdr.ts:118` cannot be
replaced with a real agent kind.**

### `pane.report_metadata` is ungated and is the one usable Crook-side channel

Unlike the agent-authority methods, `pane.report_metadata` accepted `source: "crook:owner"`
from a plain socket client. `tokens`, `display_agent`, and `title` all surfaced in both
`pane.get` and `session.snapshot`:

```json
{"pane_id":"w6:pE","title":"Crook owns this pane","display_agent":"crook",
 "tokens":{"crook_owner":"gateway-1","epoch":"7"}}
```

Constraints from the schema: at most 16 tokens, key pattern `^[A-Za-z0-9_-]{1,32}$`, and
`ttl_ms` capped at 86_400_000 (24 h). This is the only surface found that lets Crook write a
per-pane external-owner marker. **Whether it survives a Herdr restart was not tested** (see
below).

### Plugins: manifest confirmed, no restore hook

`plugin.link` accepts a local directory containing `herdr-plugin.toml`. `id`, `name`,
`version`, and `min_herdr_version` are required (`min_herdr_version` is enforced;
omitting `platforms` yields a non-fatal warning). Unknown event names produce a **warning,
not an error**, which makes link-and-read-warnings the way to enumerate the vocabulary.

Valid `[[events]] on = ...` values, discovered by probing:

`pane.created`, `pane.closed`, `pane.exited`, `pane.focused`, `pane.moved`,
`pane.agent_detected`, `pane.agent_status_changed`, `tab.created`, `tab.closed`,
`tab.focused`, `tab.moved`, `tab.renamed`, `workspace.created`, `workspace.closed`,
`workspace.focused`, `workspace.updated`

Rejected as unknown: `pane.updated`, `pane.renamed`, `pane.scroll_changed`,
`pane.output_matched`, `layout.updated`, **`session.restored`**, **`server.started`**, and
every underscore-form name tried.

**There is no session-restore or server-start event.** A plugin therefore cannot observe, let
alone veto, `resume_agents_on_restore`. Only the manifest's `[startup]` command runs at boot,
with unknown ordering relative to agent restore.

### A plugin grants no extra privilege — tested

The obvious hope is that reports rejected from a plain socket client would be accepted from
inside a linked plugin. They are not.

A plugin was linked and an action invoked (`herdr plugin action invoke`). Herdr runs the
action command with this environment:

```
HERDR_ENV=1
HERDR_PLUGIN_ID=crook
HERDR_PLUGIN_ROOT / HERDR_PLUGIN_CONFIG_DIR / HERDR_PLUGIN_STATE_DIR
HERDR_PLUGIN_ACTION_ID / HERDR_PLUGIN_CONTEXT_JSON
HERDR_SOCKET_PATH / HERDR_SESSION / HERDR_PANE_ID / HERDR_TAB_ID / HERDR_WORKSPACE_ID
```

Note there is **no credential or token** — a plugin gets the same Unix socket path any
process can already read from the environment or default location. Reports issued from
inside that plugin process under sources `crook`, `plugin:crook`, `herdr:crook`, and
`crook:standby` were all discarded exactly as from an ordinary client.

**The plugin system is a lifecycle and delivery mechanism, not a privilege mechanism.**
It cannot be used to declare agent identity or state.

Also note: `plugin.action_*`, `plugin.pane_*`, and `plugin.log_*` exist as types in the
bundled schema but are **not accepted by the 0.8.0 socket server**, which exposes only
`plugin.link`, `plugin.list`, `plugin.unlink`, `plugin.enable`, `plugin.disable`. Plugin
actions and panes are driven from the Herdr UI and CLI, not by an external client. The full
live method list (78 methods) can be recovered by sending an unknown method and reading the
`invalid_request` error, which enumerates every accepted variant.

### What a plugin *is* good for

Two things Crook cannot get any other way:

- **`[startup]`** — a command Herdr runs at server start, with a persistent
  `HERDR_PLUGIN_STATE_DIR`. Ordering relative to agent restore is untested.
- **Event hooks that spawn a process** rather than requiring a live subscription. Valid
  `on` values include `pane.created`, `pane.closed`, `pane.exited`,
  `pane.agent_detected`, and `pane.agent_status_changed`. This matters because
  `apps/gateway/src/herdr.ts:16` documents that a bad `events.subscribe` silently kills the
  whole stream with no error; a spawn-based hook has no stream to lose and cannot be
  poisoned by a dead pane's subscription. It is a candidate *redundant* delivery path for
  the events Crook most depends on.

### Restart behaviour — tested

Verified with a genuine cold restart of the Herdr server (`server shutdown initiated` ->
`herdr exiting pid=10978` -> new `pid=383067` -> `session restore evaluated ... workspaces=1`,
with every pane re-spawned). Not a live handoff.

**`pane.report_metadata` does not survive a restart.** Tokens, `display_agent`, and `title`
written before the restart were all gone afterwards, on a pane that itself came back with the
same `pane_id`:

```
before: {"epoch": "42", "crook_owner": "spike-gateway"}
after : None
```

Metadata is in-memory presentation state. **Crook has no cross-restart ownership marker of
any kind.**

**`agent_session` does survive a restart.** Herdr persists the session reference and restores
it against the same pane:

```
before: {"source":"herdr:claude","agent":"claude","kind":"id","value":"232764c4-..."}
after : {"source":"herdr:claude","agent":"claude","kind":"id","value":"232764c4-..."}
```

So the two facts are exactly inverted from what Crook needs: the field Crook **cannot write**
is durable, and the field Crook **can write** is ephemeral.

### `resume_agents_on_restore` relaunches the CLI — demonstrated

With `resume_agents_on_restore = true` in `~/.config/herdr/config.toml`, Herdr does not merely
re-report the persisted session — it **re-executes the native CLI against it**. After the
restart, `pane.process_info` for the restored pane showed:

```
argv: ["/opt/claude-code/bin/claude", "--resume", "232764c4-15f2-4c12-b48d-dee62625df28"]
```

This was observed on the very Claude session conducting the spike: the original process was
killed with the old server and a new `claude --resume <same-session-id>` was spawned in its
place.

This is the accepted split-brain risk of ownership handoff, reproduced. Had Crook owned that session through its provider runtime, the restart
would have produced two live processes on one session — Crook's SDK runtime and Herdr's
`--resume` — with no marker Crook could have set to prevent it, because metadata does not
persist and identity cannot be written.

**The only reliable mitigation available today is configuration, not code:** setting
`resume_agents_on_restore = false` removes the relaunch entirely. The cost is that agents
started by hand in Herdr no longer come back after a Herdr restart. Whether the setting can be
scoped per workspace or pane was not tested.
### What this makes deletable

Nothing. Every heuristic the spike set out to retire — `unresumableSessionId`,
`followRotatedSessions`, `SESSIONLESS_NATIVE_GRACE_MS`, the `substituteSeen >= 5` counter,
the `crook:standby` substring filter — depends on Crook being able to declare identity, and
Crook cannot, from any context including a linked plugin. The inference layers in `herdr.ts`
and `runtime.ts` are load-bearing against Herdr 0.8.0 as shipped.

### Conclusion

The asymmetry is the whole story. The two fields Crook needs are inverted:

- `agent_session` is **durable** across restart but **unwritable** by Crook.
- `pane.report_metadata` is **writable** by Crook but **ephemeral**.

There is therefore no supported way for Crook to record, anywhere Herdr will honour, that it
owns a pane. Combined with `resume_agents_on_restore` re-executing `<cli> --resume` against
the persisted session, the split-brain window above cannot be closed from Crook's side. It can only be
detected after the fact, which is what `process-fence.ts` already does.

Options that remain, in order of leverage:

1. **Set `resume_agents_on_restore = false`.** Configuration, not code. Removes the relaunch
   race outright at the cost of hand-started agents not returning after a Herdr restart. This
   is the only change available today that eliminates a failure mode rather than measuring it.
2. **Restrict take-control to Claude.** OpenCode has no session identity at all, so its
   bindings key on `unresumable:<paneId>` — identity resting on a pane rather than a session,
   which is the worst case for pane churn. Claude at least has a durable session id.
3. **Use plugin event hooks as a redundant event path** for `pane.exited`,
   `pane.agent_detected`, and `pane.agent_status_changed`. Does not address ownership, but
   removes the single-point-of-failure documented at `herdr.ts:16`.
4. **Keep the inference machinery.** It is not over-engineering; it is the only mechanism
   available for a problem Herdr does not currently expose a solution to.
