import { EventEmitter } from 'node:events';
import { existsSync, readdirSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type {
  HerdrEventEnvelope,
  HerdrMethod,
  HerdrRequest,
  HerdrResponse,
  RequestParamsMap,
  ResultFor,
  Subscription,
} from './protocol';

export interface HerdrSocketClientOptions {
  socketPath?: string;
  requestTimeoutMs?: number;
  /** Deadline for the subscription socket's connect. Defaults to {@link requestTimeoutMs}. */
  connectTimeoutMs?: number;
  reconnectDelayMs?: number;
  maxReconnectAttempts?: number;
}

/** Where Herdr keeps its socket, its config, and its per-session directories. */
export function herdrConfigDir(): string {
  return join(homedir(), '.config', 'herdr');
}

/** The conventional socket for a named session. */
export function herdrSessionSocketPath(session: string): string {
  return join(herdrConfigDir(), 'sessions', session, 'herdr.sock');
}

/** The socket of the session-less Herdr — what a bare `herdr` with no `--session` talks to. */
export function herdrDefaultSocketPath(): string {
  return join(herdrConfigDir(), 'herdr.sock');
}

/**
 * The sessions this machine actually has, newest listing order aside — names only, and only the
 * ones with a socket in them, since a directory left behind by a session that has since stopped is
 * not something to point a gateway at.
 */
export function listHerdrSessions(): string[] {
  const root = join(herdrConfigDir(), 'sessions');
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .filter(name => existsSync(join(root, name, 'herdr.sock')))
      .sort();
  } catch {
    // No sessions directory at all, or one this process may not read. Either way there is nothing
    // to discover, and that is an answer rather than a failure.
    return [];
  }
}

/**
 * The session Crook manages, or null when there is no one answer.
 *
 * There is no default name here on purpose: which session someone keeps their agents in is a fact
 * about their machine, not about Crook, and a name compiled into the source is right for exactly
 * one person. So it is asked for in three descending degrees of directness — the name someone set,
 * the name implied by a socket path they set, and the name of the only session that exists — and
 * when none of those answers, it says so rather than guessing.
 *
 * `HERDR_SESSION` is also the variable Herdr itself sets inside a pane, so a gateway launched from
 * within a session follows that session.
 */
export function resolveHerdrSession(
  env: NodeJS.ProcessEnv = process.env,
  sessions: () => string[] = listHerdrSessions,
): string | null {
  const named = env.HERDR_SESSION?.trim();
  if (named) return named;
  const explicit = env.HERDR_SOCKET_PATH?.trim();
  if (explicit) return sessionFromSocketPath(explicit);
  // One session is not a guess, it is the only reading. Several is genuinely ambiguous, and
  // picking one of them for the reader would be the same mistake as hardcoding a name.
  const found = sessions();
  return found.length === 1 ? (found[0] ?? null) : null;
}

/**
 * Which Herdr the gateway talks to, and so which agents Crook can see at all.
 *
 * `HERDR_SOCKET_PATH` wins because it is the most specific thing anyone can say: a socket that is
 * not where the convention puts it cannot be named, only pointed at. Otherwise this is the
 * conventional path for whichever session {@link resolveHerdrSession} settled on — and if it
 * settled on none, the session-less socket, which is the same Herdr a bare client would reach.
 */
export function resolveHerdrSocketPath(
  env: NodeJS.ProcessEnv = process.env,
  sessions: () => string[] = listHerdrSessions,
): string {
  const explicit = env.HERDR_SOCKET_PATH?.trim();
  if (explicit) return explicit;
  const session = resolveHerdrSession(env, sessions);
  return session === null ? herdrDefaultSocketPath() : herdrSessionSocketPath(session);
}

/** The `<name>` in `.../sessions/<name>/herdr.sock`, or null if the path is not of that shape. */
export function sessionFromSocketPath(socketPath: string): string | null {
  const directory = dirname(socketPath);
  if (basename(dirname(directory)) !== 'sessions') return null;
  const name = basename(directory);
  return name === '' ? null : name;
}

function isHerdrResponse(value: unknown): value is HerdrResponse {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.id === 'string';
}

export class HerdrRequestError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'HerdrRequestError';
    this.code = code;
  }
}

/**
 * Client for herdr's Unix socket API.
 *
 * The server closes the connection after responding to any non-subscription
 * request, so those use a fresh ephemeral connection per call. Subscription
 * connections stay open and stream events, so those use a dedicated persistent
 * connection with automatic resubscribe-on-reconnect.
 */
export class HerdrSocketClient {
  private readonly socketPath: string;
  private readonly requestTimeoutMs: number;
  private readonly connectTimeoutMs: number;
  private readonly reconnectDelayMs: number;
  private readonly maxReconnectAttempts: number;
  private readonly events = new EventEmitter();

  private subscriptionSocket: Socket | null = null;
  private subscriptionBuffer = '';
  private subscriptionConnected = false;
  private subscriptions: Subscription[] = [];
  private subscribedSubscriptions: Subscription[] | null = null;
  private manuallyClosed = false;
  private reconnectAttempts = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private requestSeq = 0;
  private subscriptionQueue = Promise.resolve();

  constructor(options: HerdrSocketClientOptions = {}) {
    this.socketPath = options.socketPath ?? resolveHerdrSocketPath();
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.connectTimeoutMs = options.connectTimeoutMs ?? this.requestTimeoutMs;
    this.reconnectDelayMs = options.reconnectDelayMs ?? 1_000;
    this.maxReconnectAttempts = options.maxReconnectAttempts ?? Infinity;
  }

  request<TMethod extends HerdrMethod>(
    method: TMethod,
    params: RequestParamsMap[TMethod],
  ): Promise<ResultFor<TMethod>> {
    return new Promise<unknown>((resolve, reject) => {
      const id = `gw:${++this.requestSeq}`;
      const payload: HerdrRequest<TMethod> = { id, method, params };
      const socket = createConnection(this.socketPath);
      let buffer = '';
      let settled = false;

      const finish = (error: Error | null, result?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        if (error) reject(error);
        else resolve(result);
      };

      const timer = setTimeout(() => {
        finish(new Error(`herdr request timed out: ${method}`));
      }, this.requestTimeoutMs);

      socket.on('connect', () => {
        socket.write(`${JSON.stringify(payload)}\n`);
      });
      socket.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
        let newlineIndex = buffer.indexOf('\n');
        while (newlineIndex !== -1) {
          const line = buffer.slice(0, newlineIndex);
          buffer = buffer.slice(newlineIndex + 1);
          newlineIndex = buffer.indexOf('\n');
          if (line.length === 0) continue;
          const message = parseLine(line);
          if (!isHerdrResponse(message)) continue;
          if (message.id !== id) continue;
          if ('error' in message) {
            finish(new HerdrRequestError(message.error.code, message.error.message));
          } else {
            finish(null, message.result);
          }
        }
      });
      socket.on('error', (error: NodeJS.ErrnoException) => {
        finish(new Error(`herdr socket error (${error.code ?? error.message})`));
      });
      socket.on('close', () => {
        finish(new Error(`herdr socket closed before response: ${method}`));
      });
    }) as Promise<ResultFor<TMethod>>;
  }

  /**
   * Replaces the live subscription set.
   *
   * Herdr accepts exactly one `events.subscribe` per connection. A second one on an already
   * subscribed socket is never answered and silently stops the stream, so widening the set has to
   * mean a new connection. Sending it in place instead killed every event the moment a late
   * subscriber appeared, and left consumers polling on their own timers with no error to show for
   * it. Calls are serialised so a burst of subscribers converges on one socket carrying the last
   * set rather than racing each other's teardown.
   */
  subscribe(subscriptions: Subscription[]): Promise<void> {
    this.subscriptions = subscriptions;
    const resubscribe = this.subscriptionQueue.then(async () => {
      if (this.manuallyClosed) return;
      // The replacement is connected and subscribed *before* the old one is dropped. Every scope
      // change goes through here — an observer starting or stopping, so every open, close, transfer
      // and discovery pass — and tearing down first meant each of those blinded every pane for the
      // length of a reconnect. Herdr delivers a burst of duplicate events across the overlap
      // instead, which consumers already tolerate: each one just drives another pane read.
      await this.ensureSubscriptionSocket();
    });
    this.subscriptionQueue = resubscribe.catch(() => {});
    return resubscribe;
  }

  private retireSubscriptionSocket(socket: Socket | null): void {
    if (!socket) return;
    // The close handler exists to recover from Herdr dropping us; a deliberate swap is not that,
    // and letting it run would race a reconnect against the socket that just replaced this one.
    socket.removeAllListeners('close');
    socket.removeAllListeners('error');
    socket.removeAllListeners('data');
    socket.destroy();
  }

  onEvent(listener: (envelope: HerdrEventEnvelope) => void): () => void {
    this.events.on('event', listener);
    return () => this.events.off('event', listener);
  }

  close(): void {
    this.manuallyClosed = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.subscriptionSocket?.destroy();
    this.subscriptionSocket = null;
    this.subscriptionConnected = false;
    this.subscribedSubscriptions = null;
    this.events.removeAllListeners();
  }

  private async ensureSubscriptionSocket(): Promise<void> {
    if (
      this.subscriptionConnected &&
      this.subscriptionSocket &&
      this.subscribedSubscriptions === this.subscriptions
    ) {
      return;
    }
    await this.openSubscriptionSocket();
  }

  /**
   * Connects a socket carrying the current subscription set and makes it the live one.
   *
   * The socket it replaces is retired only once this one is up, so widening or narrowing the set
   * costs an overlap rather than a gap. A connect that never completes leaves the old socket in
   * place and still streaming — the set is stale, but stale events beat none, and the reconnect
   * this schedules will try the new set again.
   */
  private openSubscriptionSocket(): Promise<void> {
    const previous = this.subscriptionSocket;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.retireSubscriptionSocket(socket);
        this.scheduleReconnect();
        reject(error);
      };

      const socket = createConnection(this.socketPath, () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.retireSubscriptionSocket(previous);
        this.subscriptionSocket = socket;
        this.subscriptionConnected = true;
        this.subscriptionBuffer = '';
        this.reconnectAttempts = 0;
        this.sendSubscriptionRequest();
        resolve();
      });

      // A connect with no deadline is not a connect. This is awaited through `subscriptionQueue`,
      // one serialised chain for the whole process, so a socket that neither connects nor fails
      // held every later `subscribe()` behind it forever, with no error to show for it.
      const timer = setTimeout(() => {
        fail(new Error('herdr subscription socket connect timed out'));
      }, this.connectTimeoutMs);
      timer.unref?.();

      socket.on('data', (chunk: Buffer) => {
        if (this.subscriptionSocket === socket) this.handleSubscriptionData(chunk);
      });
      socket.on('error', (error: NodeJS.ErrnoException) => {
        if (this.subscriptionSocket === socket) this.subscriptionConnected = false;
        if (settled) {
          this.scheduleReconnect();
          return;
        }
        fail(new Error(`herdr subscription socket error (${error.code ?? error.message})`));
      });
      socket.on('close', () => {
        if (this.subscriptionSocket === socket) this.subscriptionConnected = false;
        if (settled) this.scheduleReconnect();
      });
    });
  }

  private sendSubscriptionRequest(): void {
    if (!this.subscriptionSocket) return;
    const id = `gw:sub:${++this.requestSeq}`;
    const subscriptions = this.subscriptions;
    const payload = {
      id,
      method: 'events.subscribe' as const,
      params: { subscriptions },
    };
    this.subscriptionSocket.write(`${JSON.stringify(payload)}\n`);
    // What the live socket is actually carrying, so a reconnect can tell "already connected" from
    // "connected to the set we have since moved on from" — the latter has to reconnect anyway.
    this.subscribedSubscriptions = subscriptions;
  }

  private handleSubscriptionData(chunk: Buffer): void {
    this.subscriptionBuffer += chunk.toString('utf8');
    let newlineIndex = this.subscriptionBuffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const line = this.subscriptionBuffer.slice(0, newlineIndex);
      this.subscriptionBuffer = this.subscriptionBuffer.slice(newlineIndex + 1);
      newlineIndex = this.subscriptionBuffer.indexOf('\n');
      if (line.length === 0) continue;
      const message = parseLine(line);
      if (message === null) continue;
      if (isHerdrResponse(message)) continue;
      if (typeof message === 'object' && message !== null) {
        const candidate = message as Record<string, unknown>;
        if (typeof candidate.event === 'string') {
          this.events.emit('event', message as HerdrEventEnvelope);
        }
      }
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null || this.manuallyClosed) return;
    if (this.reconnectAttempts >= this.maxReconnectAttempts) return;
    this.reconnectAttempts += 1;
    const delay = this.reconnectDelayMs * 2 ** Math.min(this.reconnectAttempts - 1, 5);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.manuallyClosed) return;
      const reconnect = this.subscriptionQueue.then(() => this.ensureSubscriptionSocket());
      this.subscriptionQueue = reconnect.catch(() => {
        this.scheduleReconnect();
      });
    }, delay);
  }
}

function parseLine(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}
