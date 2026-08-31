# Crook v2 - one chat, one JSON contract

## Context

Crook exposes one normalized conversation API owned by the gateway. The PWA receives generic
conversations, parts, actions, and feature flags. It does not know whether the gateway used an
HTTP API, JSONL transcript, terminal capture, hook, or any other mechanism to produce them.

The first cut supports:

- Gateway-owned OpenCode conversations.
- Claude conversations running in Herdr panes, read from their JSONL transcripts.
- A terminal-capture fallback for any pane without a richer source.

An OpenCode TUI that Herdr already owns is read through the terminal-capture fallback rather
than promoted to a structured source; only conversations Crook launched itself get the HTTP and
SSE reads.

The v2 implementation is a clean cut-over. There is no compatibility API, dual runtime,
feature toggle, or parallel state bridge.

### Corrected Herdr and Claude facts

The verified source notes in `_docs/verified-surfaces.md` retain two corrections discovered
while preparing this plan:

- Herdr 0.7.5 exposes `agent_session` as a single reference such as
  `{agent:"claude",kind:"id",source:"herdr:claude",value:"<uuid>"}`. The Claude hook sends
  `agent_session_path`, but Herdr does not surface it. The gateway resolves the transcript
  from the session ID, which is also the JSONL filename.
- Current Claude subagents live in separate
  `<sessionId>/subagents/agent-<id>.jsonl` files with `.meta.json` siblings. The metadata's
  `toolUseId` links the subagent to the exact parent tool call. Older inline `isSidechain`
  entries remain worth supporting.

---

## 1. Public contract

The public contract lives in `packages/shared/src/chat.ts`, with Zod request schemas in
`packages/shared/src/chat-schemas.ts`. Both the gateway and PWA import these definitions.

### 1.1 Boundary rule

The PWA may know:

- Conversation presentation data authored by the gateway.
- Generic conversation status and attention state.
- Generic chat parts.
- The actions and display features available for a conversation.
- The exact options available on a pending permission.

The PWA must not receive or infer:

- Adapter identity.
- Agent kind as behavioral data.
- Fidelity, confidence, or quality tiers.
- Whether content came from scraping, a CLI API, JSONL, hooks, or a child server.
- Pane IDs, process IDs, ports, or hosting mode.
- Replay tiers, source streaming behavior, multi-client behavior, or echo behavior.
- Adapter-private metadata or raw native payloads.

Agent identity may be sent only as inert presentation data, such as a gateway-authored
`label` and `icon`. The PWA may render those values but must never branch behavior on them.

### 1.2 Identity

```ts
export type ConversationId = string;
```

Conversation IDs are opaque to clients. The PWA must never parse them.

- A pane-hosted root gets a deterministic ID derived from the pane identity.
- The ID remains stable when the gateway changes how it observes that pane, including a
  terminal-capture to JSONL upgrade.
- A native session rotation such as `/clear` resets the existing pane conversation instead
  of changing its public route.
- A gateway-owned root gets an ID derived from its native session ID.
- A subagent ID derives from the public root ID and the native child identity.
- Pane conversations can be reconstructed after a gateway restart while their panes exist.
- Gateway-owned conversations are not claimed to survive a gateway restart because their
  child processes are intentionally terminated.

Source keys and native session IDs remain private registry data.

### 1.3 Conversation and features

```ts
export type ChatStatus =
  | 'starting'
  | 'idle'
  | 'working'
  | 'blocked'
  | 'done'
  | 'error'
  | 'unknown';

export type ConversationFeature =
  | 'prompt.text'
  | 'prompt.attachments'
  | 'interrupt'
  | 'rename'
  | 'close'
  | 'subagents'
  | 'model'
  | 'usage';

export interface TokenUsage {
  input: number | null;
  output: number | null;
  cache_read: number | null;
  cache_write: number | null;
  context_used: number | null;
  context_limit: number | null;
  cost_usd: number | null;
}

export interface Conversation {
  id: ConversationId;
  parent_id: ConversationId | null;
  root_id: ConversationId;
  depth: number;

  presentation: {
    label: string;
    icon: string | null;
  };

  title: string;
  subtitle: string | null;
  agent: string | null;
  cwd: string | null;
  status: ChatStatus;
  attention: 'permission' | 'question' | 'error' | null;

  model: string | null;
  tokens: TokenUsage | null;
  features: ConversationFeature[];

  created_at: number;
  updated_at: number;
  seq: number;
}
```

Only user-visible actions or display surfaces belong in `features`.

- Permission response support is encoded by each `PermissionPart.options` array.
- Tool and thinking support is encoded by the presence of those part types.
- Refresh and reconnect are uniform protocol behavior, not features.
- Source streaming, replay quality, prompt echoing, and multiple-client handling are gateway
  implementation details, not features.

An action requiring a feature the conversation lacks returns:

```json
{"error":{"code":"unsupported","feature":"interrupt"}}
```

with HTTP status `409`.

### 1.4 Parts

```ts
export type ChatRole = 'user' | 'assistant' | 'system';

interface PartBase {
  id: string;
  conversation_id: ConversationId;
  message_id: string | null;
  role: ChatRole;
  seq: number;
  created_at: number;
  updated_at: number;
  streaming: boolean;
}

export interface TextPart extends PartBase {
  type: 'text';
  text: string;
  format: 'markdown' | 'plain' | 'code';
  language: string | null;
}

export interface ThinkingPart extends PartBase {
  type: 'thinking';
  text: string;
}

export type ToolStatus = 'pending' | 'running' | 'completed' | 'error';

export interface ToolPart extends PartBase {
  type: 'tool';
  call_id: string | null;
  tool: string;
  title: string;
  status: ToolStatus;
  input: Record<string, unknown> | null;
  output: string | null;
  error: string | null;
  spawned_conversation_id: ConversationId | null;
  started_at: number | null;
  ended_at: number | null;
}

export type PermissionResponse = 'allow_once' | 'allow_always' | 'deny' | 'reply';

export interface PermissionOption {
  id: PermissionResponse;
  label: string;
  tone: 'affirm' | 'secondary' | 'reject' | 'input';
}

export interface PermissionPart extends PartBase {
  type: 'permission';
  permission_id: string;
  prompt: string;
  detail: string | null;
  detail_format: 'code' | 'text';
  options: PermissionOption[];
  choices: { id: string; label: string }[];
  state: 'pending' | 'answered' | 'expired' | 'answered_elsewhere';
  answered_with: PermissionResponse | null;
  call_id: string | null;
  expires_at: number | null;
}

export interface StatusPart extends PartBase {
  type: 'status';
  event: string;
  text: string | null;
}

export interface ErrorPart extends PartBase {
  type: 'error';
  text: string;
  recoverable: boolean;
}

export interface UnknownPart extends PartBase {
  type: 'unknown';
  label: string;
  text: string | null;
}

export type ChatPart =
  | TextPart
  | ThinkingPart
  | ToolPart
  | PermissionPart
  | StatusPart
  | ErrorPart
  | UnknownPart;
```

Rules at the normalization boundary:

- There is one `ToolPart` containing the tool input, state, output, and error. Native
  tool-use and tool-result events are correlated in the gateway.
- Permissions are ordered parts and are also indexed in snapshots for immediate rendering.
- Adapter-private metadata and raw native payloads are never put on the public part.
- Uncertain terminal parsing becomes plain `TextPart` content. It must not become a
  structured card with a client-visible confidence flag.
- `UnknownPart` is a safe forward-compatibility fallback, not a raw payload viewer.
- Scraped text uses `format: 'plain'`; markdown is opt-in only.

### 1.5 Stable part IDs

- OpenCode uses its native `partID`.
- Claude uses `${entryUuid}:${contentBlockIndex}` because one JSONL entry can contain
  multiple text, thinking, and tool blocks.
- A Claude tool result updates the original tool part found by `tool_use_id`; it does not
  allocate a replacement part.
- Terminal capture uses
  `${conversationId}:${sha1(kind + '\0' + text).slice(0,12)}:${ordinal}`.

The store updates parts by stable ID. Stable terminal part IDs are load-bearing because they
prevent every capture poll from remounting the transcript and collapsing expanded tools.

### 1.6 Uniform client semantics

The gateway presents the same behavior regardless of source:

- An accepted prompt immediately creates exactly one normalized user part.
- Native transcript or screen echoes are correlated and suppressed gateway-side.
- Permission cards remain pending until the gateway confirms or infers completion.
- A permission raised by a descendant conversation is hoisted onto its root
  conversation. The root's `attention` and `status` reflect any pending permission
  in its tree; descendant conversations do not flag attention from a hoisted
  permission. The card's prompt is gateway-authored and may reference the
  descendant (for example a subagent title prefix). The PWA needs no per-child
  permission surface. Answering routes by `permission_id` to the original source
  session, so the client never needs the descendant conversation id.
- Every source produces gateway push updates. Internal file watches and polling are hidden.
- Every conversation supports a current snapshot and cursor-based WebSocket continuation.
- Available history is represented by `truncated_before_seq`, not a replay or fidelity tier.
- Model and usage values are nullable and shown only when their corresponding feature is
  present.

---

## 2. Wire API

All routes remain under the existing `Bearer GATEWAY_SECRET` middleware. Conversation and
profile IDs are URL-encoded and treated as opaque strings.

### 2.1 Launch profiles

The PWA does not contain an agent-kind or host-mode selector. The gateway publishes inert
launch choices:

```ts
export interface LaunchProfile {
  id: string;
  label: string;
  icon: string | null;
}
```

| Method | Route | Body | Returns |
|---|---|---|---|
| `GET` | `/api/chat/profiles` | - | `LaunchProfile[]` |
| `POST` | `/api/chat` | `{profile_id, cwd, title?}` | `Conversation` |

The profile ID is opaque. The gateway owns its adapter, process, and hosting decisions.

### 2.2 Conversations

```ts
export interface ConversationSnapshot {
  conversation: Conversation;
  parts: ChatPart[];
  pending_permissions: PermissionPart[];
  cursor: number;
  truncated_before_seq: number | null;
}

export interface ChatTreeSnapshot {
  root_id: ConversationId;
  nodes: ConversationSnapshot[]; // parents before children
}
```

| Method | Route | Body / query | Returns |
|---|---|---|---|
| `GET` | `/api/chat` | `?root=1` | `Conversation[]` |
| `GET` | `/api/chat/:id` | - | `ChatTreeSnapshot` |
| `POST` | `/api/chat/:id/prompt` | `{text, attachments?}` | `{ok, echo_part_id}` |
| `POST` | `/api/chat/:id/permission` | `{permission_id, response, text?, choice_id?}` | `{ok}` |
| `POST` | `/api/chat/:id/interrupt` | - | `{ok}` |
| `POST` | `/api/chat/:id/rename` | `{title}` | `{ok}` |
| `DELETE` | `/api/chat/:id` | - | `{ok}` |

`GET /api/chat/:id` returns the entire current subtree so existing child windows are fully
hydrated on first open and reload.

### 2.3 WebSocket protocol

```ts
export type ChatFrame =
  | { type: 'gateway.hello'; protocol: number; features: string[] }
  | { type: 'gateway.topology'; snapshot: SessionSnapshot }
  | { type: 'gateway.chat.list'; conversations: Conversation[] }
  | { type: 'gateway.chat.conversation'; conversation: Conversation }
  | { type: 'gateway.chat.removed'; conversation_id: ConversationId;
      reason: 'closed' | 'gone' }
  | { type: 'gateway.chat.parts'; conversation_id: ConversationId;
      cursor: number; parts: ChatPart[] }
  | { type: 'gateway.chat.reset'; conversation_id: ConversationId };

export type ClientFrame =
  | { type: 'chat.subscribe'; root_id: ConversationId;
      cursors: Record<ConversationId, number> }
  | { type: 'chat.unsubscribe'; root_id: ConversationId }
  | { type: 'subscribe_raw'; enabled: boolean }
  | { type: 'ping' };
```

Resume behavior is explicit:

1. On cold open, fetch `GET /api/chat/:id`.
2. Build the local tree and retain every node cursor.
3. Subscribe to the root with those cursors.
4. The registry atomically sends all newer states retained by the store.
5. If a cursor predates retained state, emit `gateway.chat.reset` for that conversation.
6. On reset, refetch the tree and resubscribe.
7. On WebSocket reconnect, resubscribe with reducer-held cursors.
8. Descendants added beneath a subscribed root become subscribed automatically.

The registry tracks subscriptions per socket and per root. Disconnecting a socket removes
all its subscriptions. The scrape adapter polls only while at least one client observes its
conversation.

The raw Herdr firehose is disabled by default and available only to the development UI after
an explicit `subscribe_raw`. The gateway keeps topology in memory and broadcasts debounced
`gateway.topology` snapshots instead of making every native event trigger a PWA refetch.

---

## 3. Gateway architecture

### 3.1 File layout

```text
apps/gateway/src/
  chat/
    ids.ts          opaque deterministic IDs; no public parsing contract
    store.ts        parts, cursors, pending permissions, retention
    registry.ts     topology reconciliation, routing, subscriptions, lifecycle
    frames.ts       public frame builders
    routes.ts       chat and launch-profile routes
  adapters/
    types.ts        private source interfaces and native metadata
    index.ts        adapter factories and launch-profile registration
    opencode.ts     OpenCode HTTP/SSE normalization
    claude.ts       Claude JSONL and subagent normalization
    scrape.ts       observed terminal source and polling lifecycle
    scrape-parse.ts terminal parsing with no public types
  process/
    child-server.ts child lifecycle, health polling, process-group shutdown
    sse.ts          reconnecting SSE reader
  herdr.ts           topology owner
```

Source-specific public state and frames are absent. Verified process, HTTP, SSE, ownership,
and buffering mechanics remain private gateway implementation details.

### 3.2 Private adapter interface

```ts
export interface AdapterContext {
  readonly herdr: HerdrSocketClient;
  readonly emit: AdapterEmitter;
  readonly topology: () => SessionSnapshot | null;
  readonly gatewayOrigin: string;
  readonly hookToken: string;
  readonly log: (message: string, detail?: unknown) => void;
}

export interface AdapterEmitter {
  conversation(info: ConversationUpsert): void;
  parts(id: ConversationId, parts: PartUpsert[]): void;
  removed(id: ConversationId, reason: 'closed' | 'gone'): void;
  reset(id: ConversationId): void;
}

export interface AgentSource {
  readonly sourceId: string;
  start(): Promise<void>;
  stop(reason: 'shutdown' | 'gone' | 'user'): Promise<void>;
  conversations(): Conversation[];
  hydrate(id: ConversationId): Promise<void>;
  setObserved(id: ConversationId, observed: boolean): void;
  sendPrompt(id: ConversationId, input: PromptInput): Promise<void>;
  answerPermission(
    id: ConversationId,
    permissionId: string,
    answer: PermissionAnswer,
  ): Promise<void>;
  interrupt(id: ConversationId): Promise<void>;
  rename?(id: ConversationId, title: string): Promise<void>;
  closeConversation?(id: ConversationId): Promise<void>;
}
```

Adapter matching, source quality, native session IDs, host details, and behavioral quirks are
private gateway concepts. Internal source capability presets may exist, but they must not be
exported from `@crook/shared` or serialized to the PWA. The registry derives only the public
`features` needed for UI actions.

### 3.3 Registry and store

The registry:

- Reconciles every Herdr pane against private adapter factories on topology changes and the
  existing 15-second resync.
- Keeps the same public pane conversation ID when a better source becomes available.
- Stops a source when its pane disappears.
- Routes actions by conversation ID without exposing the source.
- Tracks root subscriptions per socket and converts them into per-conversation observation
  counts.
- Calls `setObserved` only on zero-to-one and one-to-zero transitions.
- Owns clean shutdown for all sources.

The store:

- Owns every externally visible sequence number.
- Bumps a part's sequence on every mutation, including streaming appends and permission
  resolution.
- Deduplicates and updates by stable part ID.
- Batches adapter part upserts into one WebSocket frame.
- Indexes pending permissions while preserving each permission in transcript order.
- Retains at most `CHAT_PART_WINDOW = 2000` current parts per conversation.
- Records `truncated_before_seq` when older parts are evicted.
- Can determine whether a subscriber cursor is resumable; otherwise it requests a reset.

### 3.4 OpenCode source

Retain the verified mechanics from `drivers.ts`:

- Free-port allocation.
- Detached `opencode serve --port N` process.
- `/global/health` polling.
- Process-group termination.
- Reconnecting `/event` SSE reader with idle timeout.
- 150 ms delta batching and the ordering that prevents cumulative text duplication.
- Owned-session tracking so historical project sessions do not appear as live children.

Implement the missing normalized behavior:

- Hydrate full history from `GET /session/:id/message` rather than relying only on live SSE.
- Map every supported native part to the public union and safely normalize unknown types.
- Handle both `permission.asked` and `permission.replied`.
- Include pending permissions in hydration and snapshots.
- Map `parentID` to the normalized conversation tree.
- Ensure accepted prompts create exactly one gateway user part and correlate the native echo.
- Verify abort, attachments, rename, tokens, and close before advertising their features.

This is more than changing the old output shape; replay and permission completion are new
first-class requirements.

### 3.5 Claude source

- Resolve `${CLAUDE_CONFIG_DIR:-~/.claude}/projects/<slug(cwd)>/<sessionId>.jsonl`.
- Fall back to a scan for the exact `<sessionId>.jsonl` filename and cache the result per
  pane.
- Hydrate the existing file before beginning incremental tailing.
- Tail from a byte offset with `fs.watch` and a one-second poll backstop.
- A shrinking or replaced file resets and rehydrates the conversation.
- Use `${entryUuid}:${contentBlockIndex}` for content-block part IDs.
- Join `tool_result` and richer `toolUseResult` content to the original tool part by
  `tool_use_id`.
- Map bare-string user content to user text parts.
- Map model and usage only when present and advertise their display features accordingly.
- Drop control entries such as `ai-title`, `last-prompt`, `mode`, `permission-mode`, and
  `file-history-snapshot`.
- Watch the session's `subagents` directory, including creation after the root watcher starts.
- Link `.meta.json.toolUseId` to the parent `ToolPart.spawned_conversation_id` even if the
  metadata and parent tool arrive out of order.
- Support older inline `isSidechain` entries.

Input uses Herdr pane input. A blocked edge captures the current prompt and creates a
normalized `PermissionPart` only when the parser can identify actionable options.

### 3.6 Terminal-capture source

Terminal parsing is private gateway code. The PWA receives no parser markers, glyph rules, or
capture metadata.

- Poll `pane.read` every three seconds only while observed.
- Perform one capture immediately when observation begins and on a blocked edge.
- Preserve stable IDs across unchanged captures.
- Emit structured tool or thinking parts only for unambiguous parser matches.
- Emit ambiguous content as plain text.
- Drop terminal chrome and dividers rather than inventing semantic status events.
- Synthesize the user part when a prompt is accepted and suppress the terminal echo by
  normalized text matching with a bounded TTL.
- Stop polling immediately when the final observer unsubscribes or disconnects.

### 3.7 Permission completion

Permission state is uniformly event-confirmed:

- A POST records the requested response but does not resolve the public part.
- OpenCode resolves from `permission.replied` or authoritative hydration.
- Pane-hosted sources remember locally submitted responses.
- The next unblocked state or disappearance of the captured prompt confirms completion.
- If a local response is awaiting confirmation, mark the part `answered` with that response.
- If no local response is awaiting confirmation, mark it `answered_elsewhere`.
- If confirmation does not arrive, leave the permission pending; the PWA watchdog re-enables
  its controls.
- Expiry is used only when the underlying mechanism has a real deadline, or when the
  descendant conversation that raised a hoisted permission disappears before
  resolution. In that case the part is moved to `expired` on its root conversation.

---

## 4. PWA architecture

### 4.1 Files

| Concern | Path |
|---|---|
| shared contract | `packages/shared/src/chat.ts`, `chat-schemas.ts` |
| state and transport | `lib/conversations.ts`, `conversation-transport.ts`, `useConversations.ts` |
| route and push navigation | `lib/conversation-route.ts`, `lib/sw-navigation.ts`, `sw.ts` |
| conversation UI | `components/ConversationList.tsx`, `ChatScreen.tsx`, `ChatParts.tsx` |
| permissions and tools | `components/PermissionCard.tsx`, `ToolCard.tsx` |
| launch and subagents | `components/SpawnSheet.tsx`, `SubagentWindow.tsx` |
| normalized fixtures | `dev-ui.tsx` |

Presentation primitives remain generic: responsive layout, safe-area handling, sticky
scrolling, subagent connectors, markdown, code blocks, tools, the composer, sheets, settings,
and icons. PWA state and behavior contain no source model, pane operations, or terminal parser.

### 4.2 Client state

`lib/conversations.ts` is a flat reducer keyed by opaque conversation ID. It stores:

- The current `Conversation`.
- Parts keyed by stable part ID and ordered by transcript position.
- Pending permissions.
- Pending local prompts.
- Permission responses awaiting confirmation.
- The last cursor.
- Child IDs derived from `parent_id`.

The client builds a `ConversationNode` tree only for rendering. Incoming user parts clear
matching pending prompts. Pending prompts expire after a bounded TTL if no authoritative
part arrives.

Opening a chat performs the snapshot-then-subscribe sequence. Closing it unsubscribes before
discarding open-screen state. A socket reconnect retains state and resumes from its cursors.

### 4.3 One chat screen

`App.tsx` owns one `openConversationId` and renders one `ChatScreen`. The existing independent
driver and pane overlays are deleted.

`ChatScreen` receives a normalized tree and generic actions:

```ts
export interface ChatActions {
  send(id: ConversationId, text: string, attachments?: Attachment[]): Promise<void>;
  respondPermission(
    id: ConversationId,
    permissionId: string,
    response: PermissionResponse,
    options?: { text?: string; choice_id?: string },
  ): Promise<void>;
  interrupt(id: ConversationId): Promise<void>;
  rename(id: ConversationId, title: string): Promise<void>;
  close(id: ConversationId): Promise<void>;
  refresh(id: ConversationId): Promise<void>;
}
```

Controls are shown only when their public feature exists. Refresh remains a universal client
recovery action and is not evidence of how the source works.

### 4.4 Part rendering

`ChatParts` branches only on the public part union:

- User text uses `UserBubble`.
- Markdown text uses `Prose`.
- Plain text uses whitespace-preserving text without markdown interpretation.
- Code text uses the existing generic code block.
- Thinking uses the existing amber treatment.
- Tools use `ToolCard` with the gateway-authored title and normalized input/output.
- Pending permissions render in the composer area; resolved permissions render inline.
- Status and error parts use generic transcript lines.
- Unknown parts render a safe label and text, never raw native data.

The existing PWA `toolSummary` argument-key ladder is deleted. Humanizing tool names and
inputs is an adapter responsibility.

### 4.5 Permission UI

`PermissionCard` renders `PermissionPart.options` in order and uses only each option's label
and tone. It does not know permission modes or agent kinds.

- A tap marks the selected response as resolving but leaves the card visible.
- The card resolves only from an updated permission part.
- A ten-second watchdog re-enables controls if no authoritative update arrives.
- A free-text row appears only when the options contain `reply`.
- Numbered choices pass `choice_id` through the generic action.
- Pending permissions appear in the composer area and may also be hoisted above the list.

### 4.6 Launch UI

`SpawnSheet` fetches `LaunchProfile[]` and submits the selected opaque `profile_id`. It may
render profile labels and icons but contains no agent-kind list, host selector, or profile ID
switch.

### 4.7 Push routing

- Push creation includes `/c/<conversation-id>`.
- The PWA opens the matching conversation from `/c/:id`.
- If the conversation is gone, the PWA returns to the list with a concise message.
- The service worker calls `client.navigate(url)` before focusing an existing window.
- If no suitable client exists, it calls `openWindow(url)`.

This requires changes in gateway notification creation, PWA route handling, and `sw.ts`; it
is not only a `push.ts` change.

---

## 5. Shared Herdr protocol prerequisites

Before adapter discovery is implemented, reconcile runtime schemas with the vendored Herdr
schema and TypeScript protocol:

- Add `agent_session` and `foreground_cwd` to `agentInfoSchema`.
- Add `title`, `tokens`, and `screen_detection_skipped` where present in current Herdr data.
- Add `agent_session` and `scroll` to pane parsing where required.
- Add `layouts` to `sessionSnapshotSchema`.
- Add missing `pane.report_metadata`, `workspace.report_metadata`, and
  `pane.report_agent_session` request definitions.
- Add schema tests proving fields required by conversation discovery survive parsing.

This is required for Claude transcript resolution; casting a stripped Zod result to
`SessionSnapshot` is not sufficient.

---

## 6. Implemented cut-over

The build contains only the v2 architecture. There are no compatibility routes, frames,
reducers, or runtime toggles. The implemented layers are:

1. Strict shared chat and Herdr runtime schemas with contract tests.
2. Gateway-owned opaque identity, storage, action routing, snapshots, and subscriptions.
3. Private OpenCode, Claude transcript, and observed terminal-capture sources.
4. One normalized PWA reducer, transport, conversation list, and chat screen.
5. Conversation deep links and end-to-end blocked push navigation.

What each of those layers is verified to do is section 7 below; what the runtimes underneath
them were measured to do is `_docs/verified-surfaces.md`.

---

## 7. Verification

### Contract and store

- Assert serialized conversations and parts contain none of: `kind`, `adapter`, `fidelity`,
  `confidence`, `host`, `id_stability`, `replay`, `multi_client`, `echoes_user_input`, native
  session IDs, pane IDs, ports, process IDs, or raw adapter metadata.
- Assert unsupported actions return `409` with the missing public feature.
- Assert every mutation advances the conversation cursor.
- Assert snapshot-to-subscribe races deliver the latest state without loss or duplication.
- Assert reconnect resumes from reducer-held cursors.
- Assert an old cursor receives `gateway.chat.reset` after retention truncation.
- Assert a tree snapshot contains complete parts and pending permissions for every child.

### Identity and subscriptions

- Assert terminal-capture to Claude-source promotion preserves the public conversation ID.
- Assert a pane conversation is reconstructed with the same ID after gateway restart.
- Assert a pane session rotation resets the existing public conversation.
- Assert a gateway-owned conversation is removed when its process is closed.
- Assert scrape polling starts on the first observer and stops after the final unsubscribe or
  socket disconnect.
- Assert new subagents beneath an observed root become observed automatically.

### OpenCode

- Create a conversation through a launch profile, prompt it, and hydrate the full transcript.
- Force a permission, reload during the pending state, and confirm the card returns from the
  snapshot.
- Answer the permission and confirm `permission.replied` resolves the existing part.
- Spawn a subagent and verify the normalized parent/tool/child edges.
- Close the root and confirm its process group is gone.
- Do not advertise attachments, abort, rename, tokens, or other optional features until the
  corresponding operation has been exercised successfully.

### Claude

- Resolve a live pane from `agent_session.value` without relying on a surfaced path.
- Parse one JSONL entry containing multiple blocks and assert every part ID is unique and
  stable.
- Join `tool_use` and `tool_result` into one tool part.
- Create a Task subagent and verify `.meta.json.toolUseId` links it to the parent tool even
  when files arrive out of order.
- Send a prompt through the generic endpoint.
- Approve a captured permission and verify event-confirmed resolution.
- Answer a prompt at the desk and verify `answered_elsewhere`.

### Terminal capture

- Reuse realistic captures from the current development UI as gateway fixtures.
- Assert content-stable IDs across a capture that grows by one line.
- Assert ambiguous tool/thinking text remains a plain text part.
- Assert accepted prompt synthesis and terminal echo suppression produce one user part.
- Assert no capture occurs while the conversation has no observers.

### PWA and push

- Assert components branch only on public features, part types, and permission options.
- Assert launch profiles are rendered without profile-ID or label branching.
- Assert only one chat overlay can be open.
- Reload during streaming and during a pending permission.
- Disconnect and reconnect while parts are changing.
- Click a push notification with no PWA window and with an existing PWA window.
- Verify missing deep links fall back to the conversation list.
- Update `dev-ui.tsx` and ensure it compiles after all old components and types are deleted.
- Run a repository search confirming backend-specific names, terminal glyphs, and provenance
  terms do not appear in PWA behavior outside neutral fixture text or gateway-authored labels.

### Final checks

- Run unit and contract tests.
- Run the repository build and typecheck.
- Run Biome and dependency/dead-code checks.
- Run the app for a mobile and desktop visual pass.
- Verify phone safe areas, `100dvh`, sticky scrolling, permission placement, subagent drawer
  behavior, and desktop connector geometry.
