import { type TerminalServerFrame, terminalServerFrameSchema } from '@crook/shared';
import type { GatewayConfig } from './config';
import { transportBaseUrl } from './config';

/**
 * The socket behind Crook's terminal.
 *
 * Separate from {@link import('./conversation-transport').ConversationTransport} on purpose: that
 * one reconciles a projection of conversations and has an epoch, cursors and a cache to keep
 * honest. This carries bytes. What the two do share is the lesson about phones — an idle socket
 * over a tunnel dies without saying so — so the heartbeat and the wake behaviour are the same
 * shape here, and for the same reasons.
 */

const HEARTBEAT_INTERVAL_MS = 20_000;
const PONG_TIMEOUT_MS = 10_000;
const MAX_RETRY_DELAY_MS = 15_000;
/**
 * How long after attaching to re-state our size.
 *
 * Attaching reflows the session to this screen, but a desktop client redrawing during the handshake
 * takes it straight back — the pty is shared, and the last size stated wins. One late re-statement
 * settles the argument in favour of whoever just opened the terminal, which is the reader who is
 * actually looking. Switching back to the desktop reflows it there again, by the same rule.
 */
const REASSERT_DELAY_MS = 1_000;
const SOCKET_OPEN = 1;

export type TerminalStatus = 'connecting' | 'connected' | 'disconnected' | 'exited';

export interface TerminalSocketLike {
  readonly readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: unknown) => void) | null;
  send(data: string): void;
  close(): void;
}

type Timer = ReturnType<typeof globalThis.setTimeout>;

export interface TerminalConnectionOptions {
  /** Which pty to attach to. See `session` on the open frame; the default is the readable one. */
  session?: string;
  /**
   * Attach to the pane this conversation is being watched in, rather than to the workspace.
   *
   * Supplies `session`: the gateway keys the pty by the pane it resolves, which is the only side
   * that knows it. See `conversation_id` on the open frame for why the pane is never named here.
   */
  conversationId?: string;
  /** Whether the geometry describes the Herdr window or the pane inside it. See the open frame. */
  target?: 'window' | 'pane';
  createSocket?: (url: string) => TerminalSocketLike;
  setTimeout?: (callback: () => void, delay: number) => Timer;
  clearTimeout?: (timer: Timer) => void;
  setInterval?: (callback: () => void, delay: number) => Timer;
  clearInterval?: (timer: Timer) => void;
}

export interface TerminalHandlers {
  /** Bytes for the emulator. `reset` is true when they replace the screen rather than extend it. */
  onOutput(data: string, reset: boolean): void;
  onStatus(status: TerminalStatus, detail?: string): void;
}

function terminalUrl(baseUrl: string, token: string): string {
  const url = new URL(transportBaseUrl(baseUrl));
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = '/terminal';
  url.search = `token=${encodeURIComponent(token)}`;
  return url.toString();
}

export class TerminalConnection {
  private readonly url: string;
  private readonly handlers: TerminalHandlers;
  private readonly createSocket: (url: string) => TerminalSocketLike;
  private readonly setTimer: (callback: () => void, delay: number) => Timer;
  private readonly clearTimer: (timer: Timer) => void;
  private readonly setRepeatingTimer: (callback: () => void, delay: number) => Timer;
  private readonly clearRepeatingTimer: (timer: Timer) => void;
  private socket: TerminalSocketLike | null = null;
  private retryTimer: Timer | null = null;
  private heartbeatTimer: Timer | null = null;
  private pongTimer: Timer | null = null;
  private assertTimer: Timer | null = null;
  private retryCount = 0;
  private stopped = true;
  private geometry = { cols: 80, rows: 24 };
  private readonly session: string | undefined;
  private readonly target: 'window' | 'pane' | undefined;
  private readonly conversationId: string | undefined;

  constructor(
    config: GatewayConfig,
    handlers: TerminalHandlers,
    options: TerminalConnectionOptions = {},
  ) {
    this.url = terminalUrl(config.baseUrl, config.token);
    this.handlers = handlers;
    this.session = options.session;
    this.target = options.target;
    this.conversationId = options.conversationId;
    this.createSocket =
      options.createSocket ??
      ((url: string) => new WebSocket(url) as unknown as TerminalSocketLike);
    const setTimer = options.setTimeout ?? globalThis.setTimeout.bind(globalThis);
    const clearTimer = options.clearTimeout ?? globalThis.clearTimeout.bind(globalThis);
    const setRepeating = options.setInterval ?? globalThis.setInterval.bind(globalThis);
    const clearRepeating = options.clearInterval ?? globalThis.clearInterval.bind(globalThis);
    this.setTimer = (callback, delay) => setTimer(callback, delay);
    this.clearTimer = timer => clearTimer(timer);
    this.setRepeatingTimer = (callback, delay) => setRepeating(callback, delay);
    this.clearRepeatingTimer = timer => clearRepeating(timer);
  }

  start(geometry: { cols: number; rows: number }): void {
    this.geometry = geometry;
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
  }

  /**
   * Ends the session and then stops, for a reader who is finished rather than merely interrupted.
   *
   * {@link stop} deliberately leaves the pty running so a pocketed phone can come back to it. That
   * is the wrong behaviour when the terminal is being dismissed: the session stays attached, and a
   * desktop sharing it stays reflowed to phone shape until something ends it.
   */
  close(): void {
    this.send({ type: 'terminal.close' });
    this.stop();
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.retryTimer !== null) this.clearTimer(this.retryTimer);
    this.retryTimer = null;
    this.cancelAssert();
    this.discardSocket();
  }

  /** Reconnects now instead of waiting out the backoff — the retry control, and coming back online. */
  reconnect(): void {
    if (this.stopped) return;
    if (this.retryTimer !== null) this.clearTimer(this.retryTimer);
    this.retryTimer = null;
    this.retryCount = 0;
    this.discardSocket();
    this.connect();
  }

  /** See the chat transport: probe a live socket on wake, leave an attempt in flight alone. */
  probe(): void {
    if (this.stopped) return;
    if (this.socket && this.socket.readyState !== SOCKET_OPEN) return;
    if (!this.socket) {
      this.reconnect();
      return;
    }
    this.startHeartbeat();
    this.sendHeartbeat();
    // Coming back to this screen is a claim on the size, the same as opening it was.
    this.assertGeometry();
  }

  write(data: string): void {
    this.send({ type: 'terminal.input', data });
  }

  resize(cols: number, rows: number): void {
    if (cols === this.geometry.cols && rows === this.geometry.rows) return;
    this.geometry = { cols, rows };
    this.send({ type: 'terminal.resize', cols, rows });
  }

  /**
   * Re-states the current size even though it has not changed, taking the shared pty back from
   * whatever other client last reflowed it. See `force` on the resize frame.
   */
  assertGeometry(): void {
    this.send({ type: 'terminal.resize', ...this.geometry, force: true });
  }

  private connect(): void {
    if (this.stopped) return;
    this.stopHeartbeat();
    this.handlers.onStatus('connecting');
    let socket: TerminalSocketLike;
    try {
      socket = this.createSocket(this.url);
    } catch (error) {
      this.handlers.onStatus(
        'disconnected',
        error instanceof Error ? error.message : 'could not open a socket',
      );
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    this.startHeartbeat();
    socket.onopen = () => {
      if (this.socket !== socket || this.stopped) return;
      this.retryCount = 0;
      this.startHeartbeat();
      this.send({
        type: 'terminal.open',
        ...this.geometry,
        ...(this.session === undefined ? {} : { session: this.session }),
        ...(this.target === undefined ? {} : { target: this.target }),
        ...(this.conversationId === undefined ? {} : { conversation_id: this.conversationId }),
      });
    };
    socket.onmessage = event => {
      if (this.socket !== socket || typeof event.data !== 'string') return;
      this.handleMessage(event.data);
    };
    socket.onerror = () => {
      if (this.socket === socket) this.dropSocket();
    };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.stopHeartbeat();
      this.handlers.onStatus('disconnected');
      this.scheduleReconnect();
    };
  }

  private handleMessage(data: string): void {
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
    const result = terminalServerFrameSchema.safeParse(parsed);
    if (!result.success) return;
    const frame: TerminalServerFrame = result.data;
    switch (frame.type) {
      case 'terminal.ready':
        // The backlog is the screen as it stood, so it replaces what the emulator is showing
        // rather than being appended to it — otherwise a reattach stacks a second copy of the
        // interface under the first.
        this.handlers.onStatus('connected');
        this.handlers.onOutput(frame.backlog, true);
        this.scheduleAssert();
        return;
      case 'terminal.output':
        this.handlers.onOutput(frame.data, false);
        return;
      case 'terminal.exit':
        this.handlers.onStatus('exited', frame.code === null ? undefined : `exit ${frame.code}`);
        return;
      case 'terminal.error':
        this.handlers.onStatus('disconnected', frame.message);
        return;
    }
  }

  private send(frame: Record<string, unknown>): void {
    if (this.socket?.readyState !== SOCKET_OPEN) return;
    this.socket.send(JSON.stringify(frame));
  }

  private scheduleAssert(): void {
    this.cancelAssert();
    this.assertTimer = this.setTimer(() => {
      this.assertTimer = null;
      this.assertGeometry();
    }, REASSERT_DELAY_MS);
  }

  private cancelAssert(): void {
    if (this.assertTimer !== null) this.clearTimer(this.assertTimer);
    this.assertTimer = null;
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

  private sendHeartbeat(): void {
    if (this.stopped || !this.socket) return;
    if (this.socket.readyState !== SOCKET_OPEN) {
      this.dropSocket();
      return;
    }
    if (this.pongTimer !== null) return;
    this.send({ type: 'ping' });
    this.pongTimer = this.setTimer(() => {
      this.pongTimer = null;
      this.dropSocket();
    }, PONG_TIMEOUT_MS);
  }

  private discardSocket(): void {
    const socket = this.socket;
    this.socket = null;
    this.stopHeartbeat();
    socket?.close();
    if (!this.stopped) this.handlers.onStatus('disconnected');
  }

  private dropSocket(): void {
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
}
