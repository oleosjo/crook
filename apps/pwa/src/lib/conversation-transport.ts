import {
  type Attachment,
  actionResultSchema,
  type ClientFrame,
  type ControlOwner,
  type Conversation,
  type CreateConversationBody,
  chatFrameSchema,
  chatTreeSnapshotSchema,
  conversationDiagnosticsSchema,
  conversationSchema,
  historyPageResultSchema,
  launchProfileSchema,
  type PermissionResponse,
  type PromptResult,
  promptResultSchema,
} from '@crook/shared';
import { type ChatCache, createChatCache } from './chat-cache';
import { type GatewayConfig, toWsUrl, transportBaseUrl } from './config';
import {
  type ConversationsAction,
  type ConversationsState,
  conversationCursors,
  conversationSnapshot,
  conversationsReducer,
  createConversationsState,
  PERMISSION_WATCHDOG_MS,
  type PendingPrompt,
} from './conversations';

const MAX_RETRY_DELAY_MS = 15_000;
const SOCKET_OPEN = 1;

/**
 * How often the client proves the socket is still carrying traffic, and how long it waits for the
 * answer.
 *
 * Neither end of this connection pings on its own, and an idle WebSocket over a phone's network is
 * not a connection that stays up: iOS suspends the page, and a VPN tunnel re-handshakes on a path
 * that may have changed underneath the flow. What comes back reports `readyState` OPEN and never
 * fires a close event, so `connection` reads 'connected' while every frame written to it is
 * discarded. The heartbeat exists to turn that silence into a close the reconnect path can act on.
 */
const HEARTBEAT_INTERVAL_MS = 20_000;
const PONG_TIMEOUT_MS = 10_000;

/**
 * Nothing here is a long poll — the transcript streams over the socket — so a request that has not
 * answered in this long is a stalled network rather than a slow gateway. Left unbounded, a prompt
 * sent over a dead path sits in `submitting` forever, which is the one state the retry UI cannot
 * offer to do anything about.
 */
const REQUEST_TIMEOUT_MS = 20_000;

function uuidV4(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = [...bytes].map(b => b.toString(16).padStart(2, '0'));
  return `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex
    .slice(6, 8)
    .join('')}-${hex.slice(8, 10).join('')}-${hex.slice(10, 16).join('')}`;
}

export type ChatConnectionState = 'disconnected' | 'connecting' | 'connected';

export interface ConversationTransportState {
  conversations: ConversationsState;
  connection: ChatConnectionState;
  error: string | null;
  open_conversation_id: string | null;
  open_root_id: string | null;
  list_authoritative: boolean;
  mutations_enabled: boolean;
  /**
   * Whether the on-device cache has been read yet — true even when it held nothing, and when there
   * was no cache to read at all.
   *
   * Reading it is not instant: a scope has to be derived, IndexedDB opened and three stores drained
   * before the first conversation can be dispatched. Until that lands an empty board means "not
   * asked yet" rather than "nothing there", and the app has no business telling the reader which.
   */
  cache_loaded: boolean;
}

export interface WebSocketLike {
  readonly readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: unknown) => void) | null;
  send(data: string): void;
  close(): void;
}

type Timer = ReturnType<typeof globalThis.setTimeout>;

interface PermissionTimer {
  responseId: string;
  timer: Timer;
}

export interface ConversationTransportOptions {
  fetch?: typeof globalThis.fetch;
  createSocket?: (url: string) => WebSocketLike;
  now?: () => number;
  setTimeout?: (callback: () => void, delay: number) => Timer;
  clearTimeout?: (timer: Timer) => void;
  setInterval?: (callback: () => void, delay: number) => Timer;
  clearInterval?: (timer: Timer) => void;
  cache?: ChatCache | Promise<ChatCache | null> | null;
}

interface ActiveSubscription {
  requestId: string;
  /**
   * The root this subscription is known to be about, or null when it was sent for a conversation
   * whose root the client does not know yet — which is every subscribe-led open. The gateway
   * resolves any id in the tree to its root and names it in the synced frame, so an unresolved
   * subscription accepts whatever root comes back under its own request id.
   */
  rootId: string | null;
  epoch: string;
  /**
   * The open this subscription is hydrating, when it is one. Compared against `openGeneration` so
   * an answer to a superseded open is discarded rather than applied over the current one.
   */
  openGeneration?: number;
}

interface Schema<T> {
  parse(value: unknown): T;
}

class ChatRequestError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly feature: string | null;

  constructor(message: string, status: number, code: string | null, feature: string | null) {
    super(message);
    this.name = 'ChatRequestError';
    this.status = status;
    this.code = code;
    this.feature = feature;
  }
}

export function isConversationGoneError(error: unknown): boolean {
  return error instanceof ChatRequestError && error.status === 404;
}

export class ConversationTransport {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly createSocket: (url: string) => WebSocketLike;
  private readonly now: () => number;
  private readonly setTimer: (callback: () => void, delay: number) => Timer;
  private readonly clearTimer: (timer: Timer) => void;
  private readonly setRepeatingTimer: (callback: () => void, delay: number) => Timer;
  private readonly clearRepeatingTimer: (timer: Timer) => void;
  private readonly listeners = new Set<() => void>();
  private readonly permissionTimers = new Map<string, PermissionTimer>();
  private readonly rootRevisions = new Map<string, number>();
  private readonly refreshEpochs = new Map<string, number>();
  private socket: WebSocketLike | null = null;
  private retryTimer: Timer | null = null;
  private resetRetryTimer: Timer | null = null;
  private heartbeatTimer: Timer | null = null;
  private pongTimer: Timer | null = null;
  private retryCount = 0;
  private resetRetryCount = 0;
  private stopped = true;
  private subscriptionPaused = false;
  private openGeneration = 0;
  private permissionSequence = 0;
  private subscriptionSequence = 0;
  private gatewayEpoch: string | null = null;
  private persistedGatewayEpoch: string | null = null;
  private activeSubscription: ActiveSubscription | null = null;
  private openSync: { generation: number; resolve: () => void } | null = null;
  private epochReconciliation: Promise<void> | null = null;
  private readonly cacheReady: Promise<ChatCache | null>;
  private listRequestEpoch = 0;
  private listRevision = 0;
  private resetRecovery: Promise<void> | null = null;
  private loadingCache = false;
  private readonly pendingSnapshotRoots = new Set<string>();
  private pendingConversationsWrite = false;
  private snapshotWriteRunning = false;
  private snapshot: ConversationTransportState = {
    conversations: createConversationsState(),
    connection: 'disconnected',
    error: null,
    open_conversation_id: null,
    open_root_id: null,
    list_authoritative: false,
    mutations_enabled: false,
    cache_loaded: false,
  };

  constructor(config: GatewayConfig, options: ConversationTransportOptions = {}) {
    this.baseUrl = transportBaseUrl(config.baseUrl);
    this.token = config.token;
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.createSocket =
      options.createSocket ?? ((url: string) => new WebSocket(url) as unknown as WebSocketLike);
    this.now = options.now ?? Date.now;
    const setTimer = options.setTimeout ?? globalThis.setTimeout.bind(globalThis);
    const clearTimer = options.clearTimeout ?? globalThis.clearTimeout.bind(globalThis);
    const setRepeating = options.setInterval ?? globalThis.setInterval.bind(globalThis);
    const clearRepeating = options.clearInterval ?? globalThis.clearInterval.bind(globalThis);
    this.setTimer = (callback, delay) => setTimer(callback, delay);
    this.clearTimer = timer => clearTimer(timer);
    this.setRepeatingTimer = (callback, delay) => setRepeating(callback, delay);
    this.clearRepeatingTimer = timer => clearRepeating(timer);
    this.cacheReady = Promise.resolve(
      options.cache === undefined ? createChatCache(config) : options.cache,
    ).catch(() => null);
  }

  readonly getSnapshot = (): ConversationTransportState => this.snapshot;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    void this.initializeCache();
    void this.refreshList().catch(error => this.setError(error));
    this.connect();
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.openGeneration += 1;
    this.listRequestEpoch += 1;
    const rootId = this.snapshot.open_root_id;
    if (rootId) this.send({ type: 'chat.unsubscribe', root_id: rootId });
    this.stopHeartbeat();
    if (this.retryTimer !== null) this.clearTimer(this.retryTimer);
    if (this.resetRetryTimer !== null) this.clearTimer(this.resetRetryTimer);
    this.retryTimer = null;
    this.resetRetryTimer = null;
    for (const entry of this.permissionTimers.values()) this.clearTimer(entry.timer);
    this.permissionTimers.clear();
    const socket = this.socket;
    this.socket = null;
    socket?.close();
    this.activeSubscription = null;
    this.update({ connection: 'disconnected', mutations_enabled: false });
  }

  /**
   * Throws away the current socket and connects again now, instead of waiting out the backoff.
   *
   * For the person tapping RETRY this is the whole point: the old button refreshed the conversation
   * list over HTTP and never touched the socket, so the one control offered on an offline board
   * could not fix what the board was complaining about. It is also the right answer to coming back
   * online, where the path a live socket was pinned to is the one thing known to be gone.
   */
  reconnect(): void {
    if (this.stopped) return;
    if (this.retryTimer !== null) this.clearTimer(this.retryTimer);
    this.retryTimer = null;
    this.retryCount = 0;
    this.discardSocket();
    void this.refreshList().catch(error => this.setError(error));
    this.connect();
  }

  /**
   * Asks the gateway to prove the socket is still alive, and reconnects if it cannot.
   *
   * Returning to a backgrounded app is the moment a zombie socket is most likely and least visible,
   * but it is also the moment a perfectly good one is common — a glance at another app costs
   * nothing. So this probes rather than reconnecting: an answered ping keeps the transcript and the
   * subscription, and an unanswered one is dropped by the same deadline the heartbeat uses.
   */
  probe(): void {
    if (this.stopped) return;
    // An attempt already in flight is left to finish. Replacing one is how 'connecting' becomes a
    // state the app never leaves: iOS fires several visibility changes while a PWA is being brought
    // up, and each one would discard the socket that was about to open — while the conversation list
    // kept refreshing over HTTP, so the board looked current and only the status looked stuck.
    if (this.snapshot.connection === 'connecting') return;
    if (this.snapshot.connection !== 'connected' || this.socket?.readyState !== SOCKET_OPEN) {
      this.reconnect();
      return;
    }
    this.startHeartbeat();
    this.sendHeartbeat();
  }

  async refreshList(): Promise<void> {
    const epoch = ++this.listRequestEpoch;
    const revision = this.listRevision;
    let conversations: Conversation[];
    try {
      conversations = await this.request('/api/chat?root=1', conversationSchema.array());
    } catch (error) {
      if (this.stopped || epoch !== this.listRequestEpoch || revision !== this.listRevision) return;
      throw error;
    }
    if (this.stopped || epoch !== this.listRequestEpoch || revision !== this.listRevision) return;
    this.applyConversationList(conversations);
  }

  /**
   * Adopts a list the gateway sent as the complete set of roots.
   *
   * The reducer drops whatever no longer hangs off one of them, so a conversation that ended while
   * the socket was down disappears on the reconnect rather than lingering as a record only lookups
   * could see. If the open conversation is what vanished, this is the same news a `removed` frame
   * carries and it is handled the same way.
   */
  private applyConversationList(conversations: Conversation[]): void {
    const openRootId = this.snapshot.open_root_id;
    this.dispatch({ type: 'list', conversations, authoritative: true });
    this.update({ list_authoritative: true });
    if (openRootId && !conversations.some(conversation => conversation.id === openRootId)) {
      this.handleRemoved(openRootId);
    }
    this.schedulePersistConversations();
  }

  async profiles() {
    return this.request('/api/chat/profiles', launchProfileSchema.array());
  }

  /** Developer diagnostics. Display only — never branch UI behavior on the result. */
  async diagnostics(conversationId: string) {
    return this.request(
      `/api/chat/${encodeURIComponent(conversationId)}/diagnostics`,
      conversationDiagnosticsSchema,
    );
  }

  async launch(input: CreateConversationBody) {
    const conversation = await this.request('/api/chat', conversationSchema, {
      method: 'POST',
      body: JSON.stringify(input),
    });
    this.listRevision += 1;
    this.dispatch({ type: 'conversation', conversation });
    return conversation;
  }

  async open(conversationId: string): Promise<void> {
    if (this.resetRecovery) await this.resetRecovery;
    const resumePausedSubscription = this.subscriptionPaused;
    this.clearResetRetry();
    const cache = await this.cacheReady;
    if (this.epochReconciliation) await this.epochReconciliation;
    const cached = await cache?.snapshotForConversation(conversationId).catch(() => null);
    if (cached) {
      this.dispatch({ type: 'hydrate', snapshot: cached });
      this.update({
        open_conversation_id: conversationId,
        open_root_id: cached.root_id,
        mutations_enabled: false,
      });
      if (!this.gatewayEpoch) return;
      if (this.persistedGatewayEpoch === this.gatewayEpoch) {
        this.subscriptionPaused = false;
        this.sendSubscription();
        return;
      }
    }
    try {
      await this.hydrateOpen(conversationId, resumePausedSubscription);
    } catch (error) {
      const retryConversationId = this.snapshot.open_conversation_id;
      if (
        resumePausedSubscription &&
        retryConversationId &&
        !(error instanceof ChatRequestError && error.status === 404)
      ) {
        this.scheduleResetRecovery(retryConversationId);
      }
      throw error;
    }
  }

  dismiss(): void {
    const rootId = this.snapshot.open_root_id;
    this.openGeneration += 1;
    this.openSync = null;
    this.subscriptionPaused = false;
    this.activeSubscription = null;
    this.clearResetRetry();
    if (rootId) {
      this.send({ type: 'chat.unsubscribe', root_id: rootId });
      this.dispatch({ type: 'discard', root_id: rootId });
    }
    this.clearActionTimers();
    this.update({
      open_conversation_id: null,
      open_root_id: null,
      mutations_enabled: false,
    });
  }

  async sendPrompt(
    conversationId: string,
    text: string,
    attachments: Attachment[] = [],
  ): Promise<PromptResult> {
    this.assertMutationReady(conversationId);
    const prompt: PendingPrompt = {
      id: uuidV4(),
      conversation_id: conversationId,
      text,
      attachments,
      created_at: this.now(),
      echo_part_id: null,
      state: 'submitting',
      error: null,
    };
    const cache = await this.cacheReady;
    await cache?.writePrompt(prompt);
    this.dispatch({
      type: 'prompt.pending',
      prompt,
    });
    return this.submitPrompt(prompt);
  }

  async retryPrompt(conversationId: string, promptId: string): Promise<PromptResult> {
    this.assertMutationReady(conversationId);
    const prompt = this.snapshot.conversations.records[conversationId]?.pending_prompts.find(
      current => current.id === promptId,
    );
    if (!prompt || (prompt.state !== 'failed' && prompt.state !== 'delivery_unknown')) {
      throw new Error('prompt is not retryable');
    }
    const submitting = { ...prompt, state: 'submitting' as const, error: null };
    await (await this.cacheReady)?.writePrompt(submitting);
    this.dispatch({
      type: 'prompt.status',
      conversation_id: conversationId,
      prompt_id: promptId,
      state: 'submitting',
      error: null,
    });
    return this.submitPrompt(submitting);
  }

  async dismissPrompt(conversationId: string, promptId: string): Promise<void> {
    await (await this.cacheReady)?.deletePrompt(promptId);
    this.dispatch({ type: 'prompt.dismiss', conversation_id: conversationId, prompt_id: promptId });
  }

  private async submitPrompt(prompt: PendingPrompt): Promise<PromptResult> {
    try {
      const result = await this.request(
        `/api/chat/${encodeURIComponent(prompt.conversation_id)}/prompt`,
        promptResultSchema,
        {
          method: 'POST',
          body: JSON.stringify({
            client_prompt_id: prompt.id,
            text: prompt.text,
            ...(prompt.attachments.length > 0 ? { attachments: prompt.attachments } : {}),
          }),
        },
      );
      const accepted: PendingPrompt = {
        ...prompt,
        state: 'accepted',
        echo_part_id: result.echo_part_id,
        error: null,
      };
      const cache = await this.cacheReady;
      await cache?.writePrompt(accepted).catch(() => {});
      this.dispatch({
        type: 'prompt.status',
        conversation_id: prompt.conversation_id,
        prompt_id: prompt.id,
        state: 'accepted',
        echo_part_id: result.echo_part_id,
        error: null,
      });
      if (!this.pendingPrompt(prompt.conversation_id, prompt.id)) {
        await this.reconcileCachedPrompt(accepted);
      }
      return result;
    } catch (error) {
      const state: PendingPrompt['state'] =
        error instanceof ChatRequestError ? 'failed' : 'delivery_unknown';
      const message = error instanceof Error ? error.message : 'prompt request failed';
      const failed = { ...prompt, state, error: message };
      if (this.pendingPrompt(prompt.conversation_id, prompt.id)) {
        await (await this.cacheReady)?.writePrompt(failed).catch(() => {});
      }
      this.dispatch({
        type: 'prompt.status',
        conversation_id: prompt.conversation_id,
        prompt_id: prompt.id,
        state,
        error: message,
      });
      throw error;
    }
  }

  async respondPermission(
    conversationId: string,
    permissionId: string,
    response: PermissionResponse,
    options: { text?: string; choice_id?: string } = {},
  ): Promise<void> {
    this.assertMutationReady(conversationId);
    const timerKey = permissionTimerKey(conversationId, permissionId);
    const responseId = `permission-${this.now()}-${this.permissionSequence++}`;
    this.clearPermissionTimer(timerKey);
    this.dispatch({
      type: 'permission.pending',
      conversation_id: conversationId,
      response: {
        id: responseId,
        permission_id: permissionId,
        response,
        submitted_at: this.now(),
      },
    });
    let timer: Timer;
    timer = this.setTimer(() => {
      const current = this.permissionTimers.get(timerKey);
      if (current?.responseId !== responseId || current.timer !== timer) return;
      this.permissionTimers.delete(timerKey);
      this.dispatch({
        type: 'permission.watchdog',
        conversation_id: conversationId,
        permission_id: permissionId,
        response_id: responseId,
      });
    }, PERMISSION_WATCHDOG_MS);
    this.permissionTimers.set(timerKey, { responseId, timer });

    try {
      await this.request(
        `/api/chat/${encodeURIComponent(conversationId)}/permission`,
        actionResultSchema,
        {
          method: 'POST',
          body: JSON.stringify({
            permission_id: permissionId,
            response,
            ...options,
          }),
        },
      );
    } catch (error) {
      this.clearPermissionTimer(timerKey, responseId);
      this.dispatch({
        type: 'permission.watchdog',
        conversation_id: conversationId,
        permission_id: permissionId,
        response_id: responseId,
      });
      throw error;
    }
  }

  async answerQuestion(
    conversationId: string,
    questionId: string,
    answers: string[][],
  ): Promise<void> {
    this.assertMutationReady(conversationId, true);
    await this.request(
      `/api/chat/${encodeURIComponent(conversationId)}/question`,
      actionResultSchema,
      {
        method: 'POST',
        body: JSON.stringify({ question_id: questionId, answers }),
      },
    );
  }

  async interrupt(conversationId: string): Promise<void> {
    this.assertMutationReady(conversationId);
    await this.action(conversationId, 'interrupt');
  }

  /**
   * Asks the gateway to project an older page of the agent's own transcript.
   *
   * The gateway rewrites the transcript in place rather than streaming the page, because older
   * turns have to land above what is already shown and part order here is arrival order. It
   * announces that as a reset, which the transport already recovers from by re-hydrating, so
   * there is nothing to merge on this side.
   */
  async loadEarlierHistory(conversationId: string): Promise<void> {
    if (!this.snapshot.conversations.records[conversationId]) {
      throw new Error('conversation is not available');
    }
    await this.request(
      `/api/chat/${encodeURIComponent(conversationId)}/history`,
      historyPageResultSchema,
      {
        method: 'POST',
      },
    );
    await this.refresh(conversationId);
  }

  async transferControl(conversationId: string, target: ControlOwner): Promise<void> {
    this.assertMutationReady(conversationId);
    await this.request(
      `/api/chat/${encodeURIComponent(conversationId)}/control`,
      actionResultSchema,
      { method: 'POST', body: JSON.stringify({ target }) },
    );
  }

  /**
   * Opens a fresh Herdr pane for a session Crook already owns.
   *
   * Not a transfer: ownership does not move and the runtime is not interrupted. Losing the pane
   * only cost the conversation its place on screen, so getting one back is a display repair.
   *
   * The gateway rejects this unless Crook owns the conversation and no pane is bound, so it cannot
   * be used to put a second pane — and a second process — on one session.
   */
  async attachPane(conversationId: string): Promise<void> {
    this.assertMutationReady(conversationId);
    await this.request(`/api/chat/${encodeURIComponent(conversationId)}/pane`, actionResultSchema, {
      method: 'POST',
    });
  }

  async rename(conversationId: string, title: string): Promise<void> {
    this.assertMutationReady(conversationId);
    await this.request(
      `/api/chat/${encodeURIComponent(conversationId)}/rename`,
      actionResultSchema,
      { method: 'POST', body: JSON.stringify({ title }) },
    );
  }

  /**
   * Closing is reachable from the conversation list, where nothing is open, so it deliberately
   * does not require the conversation to be the synchronized root. Requiring that made the close
   * button on an orphaned conversation a silent no-op.
   */
  async close(conversationId: string): Promise<void> {
    if (!this.snapshot.conversations.records[conversationId]) {
      throw new Error('conversation is not available');
    }
    if (this.snapshot.connection !== 'connected') {
      throw new Error('Conversation cannot be closed while the gateway is unreachable.');
    }
    await this.request(`/api/chat/${encodeURIComponent(conversationId)}`, actionResultSchema, {
      method: 'DELETE',
    });
    this.handleRemoved(conversationId);
  }

  async refresh(conversationId: string): Promise<void> {
    const current = this.snapshot.conversations.records[conversationId];
    if (
      this.snapshot.open_conversation_id &&
      (conversationId === this.snapshot.open_conversation_id ||
        current?.conversation.root_id === this.snapshot.open_root_id)
    ) {
      await this.open(this.snapshot.open_conversation_id);
      return;
    }
    const epoch = (this.refreshEpochs.get(conversationId) ?? 0) + 1;
    this.refreshEpochs.set(conversationId, epoch);
    const knownRootId = current?.conversation.root_id ?? conversationId;
    const revision = this.rootRevision(knownRootId);
    const snapshot = await this.request(
      `/api/chat/${encodeURIComponent(conversationId)}`,
      chatTreeSnapshotSchema,
    );
    if (
      this.refreshEpochs.get(conversationId) !== epoch ||
      this.rootRevision(knownRootId) !== revision
    ) {
      return;
    }
    this.dispatch({ type: 'hydrate', snapshot });
    this.bumpRootRevision(snapshot.root_id);
  }

  private connect(): void {
    if (this.stopped) return;
    this.stopHeartbeat();
    this.gatewayEpoch = null;
    this.activeSubscription = null;
    this.update({
      connection: 'connecting',
      mutations_enabled: false,
    });
    let socket: WebSocketLike;
    try {
      const url = `${toWsUrl(this.baseUrl)}?token=${encodeURIComponent(this.token)}`;
      socket = this.createSocket(url);
    } catch (error) {
      this.update({ connection: 'disconnected' });
      this.setError(error);
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    // Started here rather than on open, so the first tick also bounds the handshake. A WebSocket
    // whose SYN goes unanswered sits in CONNECTING for as long as the OS is willing to wait —
    // over a minute on a phone — and fires neither error nor close, so without this 'connecting'
    // is a state with no exit and the reconnect backoff is never reached.
    this.startHeartbeat();
    socket.onopen = () => {
      if (this.socket !== socket || this.stopped) return;
      this.retryCount = 0;
      this.update({ connection: 'connected', error: null });
      this.startHeartbeat();
      this.sendSubscription();
    };
    socket.onmessage = event => {
      if (this.socket !== socket || typeof event.data !== 'string') return;
      this.handleMessage(event.data);
    };
    // A close is specified to follow an error, and when it does it finds a socket the transport has
    // already let go of and does nothing. Acting on the error directly is for the browsers that do
    // not send that close — reporting 'disconnected' and then never retrying was the other way this
    // status came adrift from what the connection was doing.
    socket.onerror = () => {
      if (this.socket === socket) this.dropDeadSocket();
    };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.stopHeartbeat();
      this.gatewayEpoch = null;
      this.activeSubscription = null;
      this.update({ connection: 'disconnected', mutations_enabled: false });
      this.scheduleReconnect();
    };
  }

  /**
   * Detaches the current socket without letting it schedule a reconnect.
   *
   * Clearing the field before closing is what makes that work: every handler on the socket is
   * guarded on still being the current one, so the close this triggers lands on a socket the
   * transport has already stopped listening to. The caller decides what happens next.
   */
  private discardSocket(): void {
    const socket = this.socket;
    this.socket = null;
    this.stopHeartbeat();
    this.gatewayEpoch = null;
    this.activeSubscription = null;
    socket?.close();
    this.update({ connection: 'disconnected', mutations_enabled: false });
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = this.setRepeatingTimer(() => this.sendHeartbeat(), HEARTBEAT_INTERVAL_MS);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) this.clearRepeatingTimer(this.heartbeatTimer);
    this.heartbeatTimer = null;
    if (this.pongTimer !== null) this.clearTimer(this.pongTimer);
    this.pongTimer = null;
  }

  /**
   * Writes one ping and starts the clock on the answer. A probe already outstanding is left to its
   * own deadline rather than restarted, so a socket that has stopped answering is declared dead on
   * schedule instead of being given a fresh grace period every interval.
   */
  private sendHeartbeat(): void {
    if (this.stopped || !this.socket) return;
    // Not open by the time the first tick comes round means the handshake is not going to finish.
    // Same treatment as a socket that stopped answering: let go of it and go back through backoff.
    if (this.socket.readyState !== SOCKET_OPEN) {
      this.dropDeadSocket();
      return;
    }
    if (this.pongTimer !== null) return;
    this.send({ type: 'ping' });
    this.pongTimer = this.setTimer(() => {
      this.pongTimer = null;
      this.dropDeadSocket();
    }, PONG_TIMEOUT_MS);
  }

  private dropDeadSocket(): void {
    if (this.stopped) return;
    this.discardSocket();
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.retryTimer !== null) return;
    const delay = Math.min(1_000 * 2 ** this.retryCount, MAX_RETRY_DELAY_MS);
    this.retryCount += 1;
    this.retryTimer = this.setTimer(() => {
      this.retryTimer = null;
      this.connect();
    }, delay);
  }

  private handleMessage(data: string): void {
    // The gateway answers a ping with the bare string, not a frame, so this has to come before the
    // JSON parse that every other message goes through.
    if (data === 'pong') {
      if (this.pongTimer !== null) this.clearTimer(this.pongTimer);
      this.pongTimer = null;
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return;
    }
    const result = chatFrameSchema.safeParse(parsed);
    if (!result.success) return;
    const frame = result.data;
    switch (frame.type) {
      case 'gateway.hello': {
        this.gatewayEpoch = frame.epoch;
        const reconciliation = this.reconcileGatewayEpoch(frame.epoch).finally(() => {
          if (this.epochReconciliation === reconciliation) this.epochReconciliation = null;
        });
        this.epochReconciliation = reconciliation;
        return;
      }
      case 'gateway.chat.synced': {
        const active = this.activeSubscription;
        if (
          !active ||
          frame.request_id !== active.requestId ||
          (active.rootId !== null && frame.root_id !== active.rootId) ||
          frame.epoch !== active.epoch ||
          frame.epoch !== this.gatewayEpoch
        ) {
          return;
        }
        this.activeSubscription = { ...active, rootId: frame.root_id };
        this.dispatch({ type: 'cursors', cursors: frame.cursors });
        // A subscribe sent to hydrate an open is what tells that open which root it landed on, and
        // that the tree beneath it has arrived. Everything the snapshot would have said is already
        // on screen by the time this frame is read: the conversation and parts frames precede it.
        if (active.openGeneration !== undefined) {
          if (active.openGeneration !== this.openGeneration) return;
          const sync = this.openSync?.generation === active.openGeneration ? this.openSync : null;
          if (sync) this.openSync = null;
          this.update({ open_root_id: frame.root_id, mutations_enabled: true, error: null });
          sync?.resolve();
        } else {
          this.update({ mutations_enabled: true, error: null });
        }
        void this.markGatewayLive(frame.epoch, frame.root_id);
        return;
      }
      case 'gateway.chat.list':
        this.listRevision += 1;
        this.listRequestEpoch += 1;
        this.applyConversationList(frame.conversations);
        return;
      case 'gateway.chat.conversation':
        this.bumpRootRevision(frame.conversation.root_id);
        if (frame.conversation.parent_id === null) this.listRevision += 1;
        this.dispatch({ type: 'conversation', conversation: frame.conversation });
        return;
      case 'gateway.chat.parts':
        this.bumpRootRevision(
          this.snapshot.conversations.records[frame.conversation_id]?.conversation.root_id ??
            frame.conversation_id,
        );
        this.dispatch({
          type: 'parts',
          conversation_id: frame.conversation_id,
          cursor: frame.cursor,
          parts: frame.parts,
        });
        return;
      case 'gateway.chat.removed':
        this.handleRemoved(frame.conversation_id);
        return;
      case 'gateway.chat.reset':
        this.handleReset(frame.conversation_id);
        return;
    }
  }

  private handleRemoved(conversationId: string): void {
    const record = this.snapshot.conversations.records[conversationId];
    const removedRootId = record?.conversation.root_id ?? conversationId;
    this.bumpRootRevision(removedRootId);
    if (conversationId === removedRootId) this.listRevision += 1;
    this.dispatch({ type: 'removed', conversation_id: conversationId });
    if (removedRootId === this.snapshot.open_root_id && conversationId === removedRootId) {
      this.openGeneration += 1;
      this.subscriptionPaused = false;
      this.clearResetRetry();
      this.clearActionTimers();
      this.activeSubscription = null;
      this.update({
        open_conversation_id: null,
        open_root_id: null,
        mutations_enabled: false,
      });
    } else if (this.snapshot.open_conversation_id === conversationId) {
      this.update({ open_conversation_id: removedRootId });
    }
  }

  private handleReset(conversationId: string): void {
    const record = this.snapshot.conversations.records[conversationId];
    const rootId = record?.conversation.root_id ?? conversationId;
    this.bumpRootRevision(rootId);
    this.dispatch({ type: 'reset', conversation_id: conversationId });
    this.update({ mutations_enabled: false });
    if (
      rootId !== this.snapshot.open_root_id ||
      this.resetRecovery ||
      this.resetRetryTimer !== null ||
      // An open is already in flight and its snapshot leg is the recovery. This is the gateway
      // answering the subscribe that open sent — with cursors it could not resume from — and
      // starting a second hydration on top of it would only cancel the first.
      this.openSync !== null
    ) {
      return;
    }
    const selectedId = this.snapshot.open_conversation_id ?? rootId;
    this.recoverReset(selectedId);
  }

  private recoverReset(conversationId: string): void {
    if (this.resetRecovery || this.resetRetryTimer !== null || this.stopped) return;
    const generation = this.openGeneration + 1;
    const recovery = this.hydrateOpen(conversationId, true)
      .then(() => {
        this.resetRetryCount = 0;
      })
      .catch(error => {
        if (
          generation === this.openGeneration &&
          this.snapshot.open_conversation_id &&
          !(error instanceof ChatRequestError && error.status === 404)
        ) {
          this.scheduleResetRecovery(conversationId);
        }
      })
      .finally(() => {
        if (this.resetRecovery === recovery) this.resetRecovery = null;
      });
    this.resetRecovery = recovery;
  }

  private scheduleResetRecovery(conversationId: string): void {
    if (this.stopped || this.resetRetryTimer !== null) return;
    const delay = Math.min(1_000 * 2 ** this.resetRetryCount, MAX_RETRY_DELAY_MS);
    this.resetRetryCount += 1;
    let timer: Timer;
    timer = this.setTimer(() => {
      if (this.resetRetryTimer !== timer) return;
      this.resetRetryTimer = null;
      this.recoverReset(conversationId);
    }, delay);
    this.resetRetryTimer = timer;
  }

  private async hydrateOpen(conversationId: string, pauseOnFailure = false): Promise<void> {
    const generation = ++this.openGeneration;
    const previousConversationId = this.snapshot.open_conversation_id;
    const previousRootId = this.snapshot.open_root_id;
    const previousSubscriptionPaused = this.subscriptionPaused;
    if (pauseOnFailure) this.subscriptionPaused = true;
    if (previousRootId) this.send({ type: 'chat.unsubscribe', root_id: previousRootId });
    this.activeSubscription = null;
    // Re-hydrating the tree that is already open keeps it on screen while the snapshot is
    // fetched. Clearing the root unconditionally tore the whole chat down — transcript, composer
    // draft and scroll position — and rebuilt it on every reset, refresh and epoch reconciliation,
    // which is a flash the reader has no way to distinguish from losing the conversation. Mutations
    // stay disabled meanwhile, so nothing pretends to be live. Opening a *different* conversation
    // does clear it: showing one transcript under another's title would be a lie, not a delay.
    const retainedRootId =
      previousRootId !== null &&
      this.snapshot.conversations.records[conversationId]?.conversation.root_id === previousRootId
        ? previousRootId
        : null;
    this.update({
      open_conversation_id: conversationId,
      open_root_id: retainedRootId,
      mutations_enabled: false,
    });

    // The socket is already open and already authenticated, and a subscribe carrying the cursors
    // this client holds returns the same tree the snapshot does — 5ms against 110-500ms for the
    // HTTP leg, measured on the machine the gateway runs on, and on a phone it is one connection
    // instead of two racing each other. So both are sent and the open finishes on whichever answers
    // first. What this really removes is the wait with no way out: the snapshot is bounded only by
    // the request timeout and has no retry, so a stalled fetch used to mean twenty seconds of
    // "Loading conversation…" that only closing the chat could end.
    //
    // The snapshot is still asked for rather than kept as a fallback, because *asking* is what makes
    // the gateway hydrate the source behind this conversation — a Crook-owned session backfills its
    // transcript there, and a subscribe alone never triggers it. It just no longer decides when the
    // chat appears.
    const synced = this.awaitOpenSubscription(generation);
    const settled = this.request(
      `/api/chat/${encodeURIComponent(conversationId)}`,
      chatTreeSnapshotSchema,
    ).then(
      snapshot => ({ ok: true as const, snapshot }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    this.sendOpenSubscription(conversationId, generation);

    const winner = await Promise.race([synced, settled]);
    if (winner === 'synced') {
      // The snapshot is left running and its answer discarded, whatever it turns out to be. The
      // subscribe delivered the same tree and the socket has been streaming over the top of it
      // since; applying a body fetched before all of that would push the transcript backwards —
      // `hydrate` replaces a conversation's parts and its cursor with what the snapshot holds, so a
      // token that arrived in between would be dropped and then never re-sent. Anything the
      // gateway hydrated on the strength of the request reaches this client as frames anyway.
      void settled;
      return;
    }

    if (winner.ok) {
      const snapshot = winner.snapshot;
      this.clearOpenSubscription(generation);
      if (generation !== this.openGeneration || this.stopped) return;
      this.dispatch({ type: 'hydrate', snapshot });
      this.bumpRootRevision(snapshot.root_id);
      this.subscriptionPaused = false;
      this.update({
        open_root_id: snapshot.root_id,
        mutations_enabled: false,
        error: null,
      });
      await this.persistRoot(snapshot.root_id);
      this.sendSubscription();
      return;
    }

    {
      const error = winner.error;
      this.clearOpenSubscription(generation);
      if (generation === this.openGeneration) {
        if (error instanceof ChatRequestError && error.status === 404) {
          const requestedRecord = this.snapshot.conversations.records[conversationId];
          const requestedRootId = requestedRecord?.conversation.root_id ?? conversationId;
          const requestedRoot = requestedRootId === conversationId;
          if (requestedRoot) {
            this.listRevision += 1;
            this.listRequestEpoch += 1;
          }
          this.dispatch({ type: 'removed', conversation_id: conversationId });
          if (previousRootId && requestedRootId !== previousRootId) {
            this.subscriptionPaused = previousSubscriptionPaused;
            this.update({
              open_conversation_id: previousConversationId,
              open_root_id: previousRootId,
            });
            this.sendSubscription();
          } else if (previousRootId && !requestedRoot) {
            this.subscriptionPaused = previousSubscriptionPaused;
            this.update({
              open_conversation_id:
                previousConversationId === conversationId ? previousRootId : previousConversationId,
              open_root_id: previousRootId,
            });
            this.sendSubscription();
          } else {
            this.subscriptionPaused = false;
            this.clearActionTimers();
            this.activeSubscription = null;
            this.update({
              open_conversation_id: null,
              open_root_id: null,
              mutations_enabled: false,
            });
          }
        } else if (previousRootId) {
          this.subscriptionPaused = pauseOnFailure ? true : previousSubscriptionPaused;
          this.update({
            open_conversation_id: previousConversationId,
            open_root_id: previousRootId,
          });
          if (!this.subscriptionPaused) this.sendSubscription();
        } else {
          this.subscriptionPaused = false;
          this.activeSubscription = null;
          this.update({
            open_conversation_id: null,
            open_root_id: null,
            mutations_enabled: false,
          });
        }
        this.setError(error);
      }
      throw error;
    }
  }

  /**
   * A promise that settles when the subscription sent for this open reports itself synced.
   *
   * It never rejects and never resolves for anything else: an open that the gateway answers with a
   * reset, or that is superseded before it syncs, simply leaves this pending and lets the snapshot
   * leg decide. Nothing waits on it alone.
   */
  private awaitOpenSubscription(generation: number): Promise<'synced'> {
    return new Promise<'synced'>(resolve => {
      this.openSync = { generation, resolve: () => resolve('synced') };
    });
  }

  /**
   * Subscribes for a conversation whose tree the client may not have yet.
   *
   * Any id in the tree is enough — the gateway resolves it to the root and names that root in the
   * synced frame — so this can run before anything is known about the conversation beyond its id.
   * Cursors are sent only for a tree already held; without one, empty cursors ask for all of it.
   */
  private sendOpenSubscription(conversationId: string, generation: number): void {
    if (!this.gatewayEpoch || this.subscriptionPaused) return;
    if (this.socket?.readyState !== SOCKET_OPEN) return;
    const rootId =
      this.snapshot.conversations.records[conversationId]?.conversation.root_id ?? null;
    const requestId = `subscription-${++this.subscriptionSequence}`;
    this.activeSubscription = {
      requestId,
      rootId,
      epoch: this.gatewayEpoch,
      openGeneration: generation,
    };
    this.send({
      type: 'chat.subscribe',
      request_id: requestId,
      epoch: this.gatewayEpoch,
      root_id: rootId ?? conversationId,
      cursors: rootId ? conversationCursors(this.snapshot.conversations, rootId) : {},
    });
  }

  /** Stops an open's subscription from settling that open, once something else has decided it. */
  private clearOpenSubscription(generation: number): void {
    if (this.openSync?.generation === generation) this.openSync = null;
    if (this.activeSubscription?.openGeneration === generation) this.activeSubscription = null;
  }

  private sendSubscription(): void {
    const rootId = this.snapshot.open_root_id;
    if (!rootId || !this.gatewayEpoch || this.subscriptionPaused) return;
    const requestId = `subscription-${++this.subscriptionSequence}`;
    this.activeSubscription = { requestId, rootId, epoch: this.gatewayEpoch };
    this.update({ mutations_enabled: false });
    this.send({
      type: 'chat.subscribe',
      request_id: requestId,
      epoch: this.gatewayEpoch,
      root_id: rootId,
      cursors: conversationCursors(this.snapshot.conversations, rootId),
    });
  }

  private send(frame: ClientFrame): void {
    if (this.socket?.readyState !== SOCKET_OPEN) return;
    this.socket.send(JSON.stringify(frame));
  }

  private async action(conversationId: string, action: string): Promise<void> {
    await this.request(
      `/api/chat/${encodeURIComponent(conversationId)}/${action}`,
      actionResultSchema,
      { method: 'POST' },
    );
  }

  private async request<T>(path: string, schema: Schema<T>, init: RequestInit = {}): Promise<T> {
    const timeout = init.signal ? null : requestTimeoutSignal();
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        ...init,
        ...(timeout ? { signal: timeout } : {}),
        headers: {
          Authorization: `Bearer ${this.token}`,
          'Content-Type': 'application/json',
          ...init.headers,
        },
      });
    } catch (error) {
      // Reported as a plain Error rather than a ChatRequestError on purpose: a request that timed
      // out may well have been carried out, and `submitPrompt` reads that distinction to decide
      // between 'failed' and 'delivery_unknown'. Only a real answer from the gateway is proof.
      if (timeout && isAbort(error)) throw new Error('The gateway did not answer in time.');
      throw error;
    }
    const body = await readResponseBody(response);
    if (!response.ok) throw requestError(response.status, body);
    return schema.parse(body);
  }

  private dispatch(action: ConversationsAction): void {
    const previous = this.snapshot.conversations;
    const conversations = conversationsReducer(previous, action);
    if (conversations === previous) return;
    this.update({ conversations });
    this.reconcileResolvedPrompts(previous, conversations);
    if (!this.loadingCache && action.type !== 'discard' && !action.type.startsWith('prompt.')) {
      void this.persistAfterDispatch(action);
    }
  }

  /**
   * Drops the cached copy of every prompt the reducer just resolved.
   *
   * This runs on every frame of a streaming turn, so it checks whether there is an outbox at all
   * before building anything to compare against: an unsent prompt is rare and short-lived, and
   * flattening every record's outbox per frame was pure allocation for the whole time there was
   * nothing outstanding.
   */
  private reconcileResolvedPrompts(previous: ConversationsState, next: ConversationsState): void {
    const records = Object.values(previous.records);
    if (!records.some(record => record.pending_prompts.length > 0)) return;
    const pendingIds = new Set(
      Object.values(next.records).flatMap(record =>
        record.pending_prompts.map(prompt => prompt.id),
      ),
    );
    for (const record of records) {
      for (const prompt of record.pending_prompts) {
        if (!pendingIds.has(prompt.id)) void this.reconcileCachedPrompt(prompt);
      }
    }
  }

  private update(update: Partial<ConversationTransportState>): void {
    this.snapshot = { ...this.snapshot, ...update };
    for (const listener of this.listeners) listener();
  }

  private setError(error: unknown): void {
    this.update({ error: error instanceof Error ? error.message : 'chat request failed' });
  }

  private async initializeCache(): Promise<void> {
    try {
      const cache = await this.cacheReady;
      if (!cache || this.stopped) return;
      const [gateway, cachedConversations, prompts] = await Promise.all([
        cache.gateway(),
        cache.conversations(),
        cache.prompts(),
      ]);
      if (this.stopped) return;
      this.persistedGatewayEpoch = gateway?.epoch ?? null;

      if (!this.snapshot.list_authoritative && cachedConversations.length > 0) {
        this.loadingCache = true;
        const roots = cachedConversations.filter(conversation => conversation.parent_id === null);
        this.dispatch({ type: 'list', conversations: roots });
        for (const conversation of cachedConversations) {
          if (conversation.parent_id !== null) {
            this.dispatch({ type: 'conversation', conversation });
          }
        }
        this.loadingCache = false;
      }

      const restored: PendingPrompt[] = [];
      for (const prompt of prompts) {
        if (prompt.state === 'reconciled') {
          await cache.deletePrompt(prompt.id);
          continue;
        }
        if (prompt.state === 'submitting') {
          const unknown = {
            ...prompt,
            state: 'delivery_unknown' as const,
            error: 'Delivery could not be confirmed after the app closed.',
          };
          await cache.writePrompt(unknown);
          restored.push(unknown);
        } else {
          restored.push(prompt);
        }
      }
      this.dispatch({ type: 'prompt.restore', prompts: restored });
      for (const prompt of restored) {
        if (!this.pendingPrompt(prompt.conversation_id, prompt.id)) {
          await this.reconcileCachedPrompt(prompt);
        }
      }
    } catch {
      this.loadingCache = false;
      // IndexedDB is an enhancement; a blocked or unavailable database must not prevent live use.
    } finally {
      // Every way out of here counts as read, including the ones that read nothing: what the flag
      // says is that the board is no longer waiting on the cache, not that the cache had anything.
      this.update({ cache_loaded: true });
    }
  }

  private async reconcileGatewayEpoch(epoch: string): Promise<void> {
    const cache = await this.cacheReady;
    if (this.gatewayEpoch !== epoch || this.stopped) return;
    if (cache && this.persistedGatewayEpoch === null) {
      this.persistedGatewayEpoch = (await cache.gateway().catch(() => null))?.epoch ?? null;
    }

    if (this.persistedGatewayEpoch !== epoch) {
      this.activeSubscription = null;
      this.update({ mutations_enabled: false });
      await cache?.clearSnapshots().catch(() => {});
      this.persistedGatewayEpoch = epoch;
      await cache?.writeGateway(epoch).catch(() => {});
      const selectedId = this.snapshot.open_conversation_id;
      if (selectedId && this.gatewayEpoch === epoch) {
        void this.hydrateOpen(selectedId).catch(error => this.setError(error));
      }
      return;
    }

    if (this.snapshot.open_root_id) {
      this.sendSubscription();
    } else if (this.snapshot.open_conversation_id) {
      void this.hydrateOpen(this.snapshot.open_conversation_id).catch(error =>
        this.setError(error),
      );
    }
  }

  private async markGatewayLive(epoch: string, rootId: string): Promise<void> {
    const cache = await this.cacheReady;
    this.persistedGatewayEpoch = epoch;
    await Promise.all([cache?.writeGateway(epoch).catch(() => {}), this.persistRoot(rootId)]);
  }

  private async persistAfterDispatch(action: ConversationsAction): Promise<void> {
    switch (action.type) {
      case 'list':
        this.schedulePersistConversations();
        return;
      case 'conversation':
        this.schedulePersistConversations();
        this.schedulePersistRoot(action.conversation.root_id);
        return;
      case 'hydrate':
        this.schedulePersistRoot(action.snapshot.root_id);
        return;
      case 'parts': {
        const rootId =
          this.snapshot.conversations.records[action.conversation_id]?.conversation.root_id;
        if (rootId) this.schedulePersistRoot(rootId);
        return;
      }
      case 'removed':
        this.schedulePersistConversations();
        return;
      default:
        return;
    }
  }

  private async persistConversations(): Promise<void> {
    const cache = await this.cacheReady;
    if (!cache) return;
    const roots = new Set(this.snapshot.conversations.root_ids);
    const conversations = Object.values(this.snapshot.conversations.records)
      .map(record => record.conversation)
      .filter(conversation => roots.has(conversation.root_id));
    await cache.replaceConversations(conversations).catch(() => {});
  }

  /**
   * Coalesces snapshot writes by keeping exactly one in flight. Everything that arrives while a
   * write is running collapses into a single follow-up write, so a streaming turn costs one write
   * per IndexedDB round trip instead of one per frame.
   */
  private schedulePersistRoot(rootId: string): void {
    this.pendingSnapshotRoots.add(rootId);
    this.startPersisting();
  }

  /**
   * The same coalescing for the conversation list.
   *
   * A `conversation` frame used to write both the whole list and the whole open snapshot straight
   * through, uncoalesced — and an open Herdr-owned chat produced one of those per pane read. For a
   * conversation of any size that was a full serialize of the entire cached tree, several times a
   * second, describing a terminal that had not changed.
   */
  private schedulePersistConversations(): void {
    this.pendingConversationsWrite = true;
    this.startPersisting();
  }

  private startPersisting(): void {
    if (this.snapshotWriteRunning) return;
    this.snapshotWriteRunning = true;
    void this.drainSnapshotWrites();
  }

  private async drainSnapshotWrites(): Promise<void> {
    try {
      while (this.pendingSnapshotRoots.size > 0 || this.pendingConversationsWrite) {
        if (this.pendingConversationsWrite) {
          this.pendingConversationsWrite = false;
          await this.persistConversations();
        }
        const roots = [...this.pendingSnapshotRoots];
        this.pendingSnapshotRoots.clear();
        for (const rootId of roots) await this.persistRoot(rootId);
      }
    } finally {
      this.snapshotWriteRunning = false;
    }
  }

  private async persistRoot(rootId: string): Promise<void> {
    const cache = await this.cacheReady;
    const value = conversationSnapshot(this.snapshot.conversations, rootId);
    if (!cache || !value) return;
    await cache.writeSnapshot(value).catch(() => {});
  }

  private pendingPrompt(conversationId: string, promptId: string): PendingPrompt | null {
    return (
      this.snapshot.conversations.records[conversationId]?.pending_prompts.find(
        prompt => prompt.id === promptId,
      ) ?? null
    );
  }

  private async reconcileCachedPrompt(prompt: PendingPrompt): Promise<void> {
    const cache = await this.cacheReady;
    if (!cache) return;
    await cache.writePrompt({ ...prompt, state: 'reconciled', error: null }).catch(() => {});
    await cache.deletePrompt(prompt.id).catch(() => {});
  }

  private assertMutationReady(conversationId: string, requireOwnership = false): void {
    const record = this.snapshot.conversations.records[conversationId];
    if (
      !this.snapshot.mutations_enabled ||
      !record ||
      record.conversation.root_id !== this.snapshot.open_root_id
    ) {
      throw new Error('Conversation is read-only until gateway synchronization completes.');
    }
    if (
      requireOwnership &&
      (record.conversation.control?.owner !== 'crook' ||
        record.conversation.control.state !== 'active')
    ) {
      throw new Error('Conversation is controlled by Herdr. Respond in Herdr.');
    }
  }

  private clearPermissionTimer(key: string, responseId?: string): void {
    const entry = this.permissionTimers.get(key);
    if (responseId && entry?.responseId !== responseId) return;
    if (entry) this.clearTimer(entry.timer);
    this.permissionTimers.delete(key);
  }

  private clearActionTimers(): void {
    for (const entry of this.permissionTimers.values()) this.clearTimer(entry.timer);
    this.permissionTimers.clear();
  }

  private clearResetRetry(): void {
    if (this.resetRetryTimer !== null) this.clearTimer(this.resetRetryTimer);
    this.resetRetryTimer = null;
    this.resetRetryCount = 0;
  }

  private rootRevision(rootId: string): number {
    return this.rootRevisions.get(rootId) ?? 0;
  }

  private bumpRootRevision(rootId: string): void {
    this.rootRevisions.set(rootId, this.rootRevision(rootId) + 1);
  }
}

/** Undefined where `AbortSignal.timeout` is missing: a bounded request is an improvement on an
 * unbounded one, not a requirement for the transport to work at all. */
function requestTimeoutSignal(): AbortSignal | null {
  if (typeof AbortSignal === 'undefined' || typeof AbortSignal.timeout !== 'function') return null;
  return AbortSignal.timeout(REQUEST_TIMEOUT_MS);
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

async function readResponseBody(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function requestError(status: number, body: unknown): ChatRequestError {
  const detail = isRecord(body) && isRecord(body.error) ? body.error : null;
  const code = typeof detail?.code === 'string' ? detail.code : null;
  const feature = typeof detail?.feature === 'string' ? detail.feature : null;
  const serverMessage = typeof detail?.message === 'string' ? detail.message.trim() : '';
  const message =
    serverMessage || (feature ? `${feature} is not supported` : `request failed (${status})`);
  return new ChatRequestError(message, status, code, feature);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function permissionTimerKey(conversationId: string, permissionId: string): string {
  return `${conversationId}\0${permissionId}`;
}
