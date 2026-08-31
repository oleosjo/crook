import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ConversationId } from '@crook/shared';
import {
  ChildServerProcess,
  findFreePort,
  type HealthWaitOptions,
} from '../../../process/child-server.ts';
import { ReconnectingSse, type ReconnectingSseOptions } from '../../../process/sse.ts';
import type {
  AgentSession,
  InteractionAnswer,
  ProviderEvent,
  ProviderPromptInput,
  ProviderResumeCursor,
  StopReason,
} from '../../types.ts';
import {
  modelReference,
  type NativeObject,
  type NativeSession,
  OpenCodeNormalizer,
  parsePermissions,
  parseQuestions,
  parseSession,
  parseSessions,
  parseTranscript,
  permissionReply,
} from './normalize.ts';

const REQUEST_TIMEOUT_MS = 15_000;
const SSE_IDLE_TIMEOUT_MS = 5 * 60_000;
const CURSOR_VERSION = 1;

export interface OpenCodeOwnedProcess {
  readonly process: Pick<ChildProcess, 'once' | 'off'> & { readonly pid?: number | undefined };
  readonly processExited: boolean;
  waitUntilHealthy(check: () => Promise<boolean>, options?: HealthWaitOptions): Promise<boolean>;
  diagnostic(lines?: number): string;
  stop(): Promise<void>;
}

export interface OpenCodeEventStream {
  start(): Promise<void>;
  stop(): Promise<void>;
}

export interface OpenCodeSessionDependencies {
  fetcher: typeof fetch;
  allocatePort: () => Promise<number>;
  createProcess(input: {
    command: string;
    args: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
  }): OpenCodeOwnedProcess;
  createSse(options: ReconnectingSseOptions): OpenCodeEventStream;
  randomPassword: () => string;
  newMessageId: () => string;
  now: () => number;
  log: (message: string, detail?: unknown) => void;
}

export interface OpenCodeSessionOpenInput {
  conversationId: ConversationId;
  cwd: string;
  title?: string | undefined;
  model?: string | undefined;
  nativeSessionId?: string | undefined;
  cursor?: ProviderResumeCursor | undefined;
  bin: string;
  env?: NodeJS.ProcessEnv | undefined;
  dependencies: OpenCodeSessionDependencies;
}

interface CursorValue {
  nativeSessionId: string;
  eventId: string | null;
}

export class OpenCodeSession implements AgentSession {
  readonly id: string;

  private readonly authHeader: string;
  private readonly normalizer: OpenCodeNormalizer;
  private emitter: ((event: ProviderEvent) => void) | undefined;
  private stream: OpenCodeEventStream | undefined;
  private tail: Promise<void> = Promise.resolve();
  private stopPromise: Promise<void> | undefined;
  private stopped = false;
  private started = false;
  private connections = 0;
  private cursor: CursorValue;

  private constructor(
    private readonly input: OpenCodeSessionOpenInput,
    private readonly cwd: string,
    private readonly baseUrl: string,
    private readonly child: OpenCodeOwnedProcess,
    root: NativeSession,
    password: string,
    cursor: CursorValue,
  ) {
    this.id = root.id;
    this.cursor = cursor;
    this.authHeader = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
    this.normalizer = new OpenCodeNormalizer(
      input.conversationId,
      root.id,
      cwd,
      event => this.emitter?.(event),
      input.dependencies.now,
    );
  }

  static async open(input: OpenCodeSessionOpenInput): Promise<OpenCodeSession> {
    const dependencies = input.dependencies;
    const cwd = canonicalPath(input.cwd);
    const port = await dependencies.allocatePort();
    const password = dependencies.randomPassword();
    const baseUrl = `http://127.0.0.1:${port}`;
    const authHeader = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
    const child = dependencies.createProcess({
      command: input.bin,
      args: ['serve', '--hostname', '127.0.0.1', '--port', String(port)],
      cwd,
      env: serverEnvironment(input.env, password),
    });
    const request = createRequest(baseUrl, cwd, authHeader, dependencies.fetcher);
    try {
      const healthy = await child.waitUntilHealthy(async () => {
        try {
          const value = await request.json('/global/health');
          return isObject(value) && value.healthy === true;
        } catch {
          return false;
        }
      });
      if (!healthy) {
        const detail = child.diagnostic();
        throw new Error(
          child.processExited
            ? `${input.bin} serve exited before it was ready${detail ? `; ${detail}` : ''}`
            : `${input.bin} serve did not become healthy${detail ? `; ${detail}` : ''}`,
        );
      }

      let root: NativeSession | null;
      if (input.nativeSessionId) {
        const value = await request.json(`/session/${encodeURIComponent(input.nativeSessionId)}`);
        root = parseSession(value);
        if (!root || root.id !== input.nativeSessionId) {
          throw new Error(`OpenCode session not found: ${input.nativeSessionId}`);
        }
      } else {
        const model = modelReference(input.model);
        root = parseSession(
          await request.json('/session', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              title: input.title?.trim() || 'New conversation',
              ...(model ? { model: { id: model.modelID, providerID: model.providerID } } : {}),
            }),
          }),
        );
        if (!root) throw new Error('OpenCode returned an invalid created session');
      }
      assertCanonicalCwd(root, cwd);
      const cursor = parseCursor(input.cursor, root.id);
      return new OpenCodeSession(input, cwd, baseUrl, child, root, password, cursor);
    } catch (error) {
      await child.stop().catch(stopError => {
        dependencies.log('OpenCode startup cleanup failed', stopError);
      });
      throw error;
    }
  }

  async start(emit: (event: ProviderEvent) => void): Promise<void> {
    if (this.stopped) throw new Error('OpenCode session is stopped');
    if (this.started) return;
    if (this.child.processExited) throw new Error('OpenCode server exited before session start');
    this.started = true;
    this.emitter = emit;
    this.child.process.once('exit', this.onProcessExit);
    this.stream = this.input.dependencies.createSse({
      url: `${this.baseUrl}/event?directory=${encodeURIComponent(this.cwd)}`,
      fetcher: this.input.dependencies.fetcher,
      headers: { Authorization: this.authHeader },
      idleTimeoutMs: SSE_IDLE_TIMEOUT_MS,
      onMessage: message => this.onSseMessage(message.data, message.id),
      onConnected: () => {
        this.connections += 1;
        if (this.connections > 1) {
          void this.queue(async () => this.hydrateAuthoritative()).catch(error => {
            if (!this.stopped) this.emitRuntimeError('OpenCode reconnect hydration failed', error);
          });
        }
      },
      onError: error => {
        if (!this.stopped) this.input.dependencies.log('OpenCode event stream error', error);
      },
    });
    void this.stream.start().catch(error => {
      if (!this.stopped) this.emitRuntimeError('OpenCode event stream stopped', error);
    });
  }

  hydrate(): Promise<void> {
    this.assertRunning();
    return this.queue(async () => this.hydrateAuthoritative());
  }

  async sendPrompt(input: ProviderPromptInput): Promise<void> {
    this.assertRunning();
    const nativeId = this.normalizer.nativeIdForConversation(input.conversationId);
    const parts: NativeObject[] = [{ type: 'text', text: input.text }];
    for (const attachment of input.attachments ?? []) {
      parts.push({
        type: 'file',
        mime: attachment.media_type,
        filename: attachment.name,
        url: attachment.url,
      });
    }
    const model = modelReference(this.input.model);
    // Naming the message up front is what lets the normalizer recognise OpenCode's record of this
    // turn when it streams back, and drop it in favour of the echo the store already holds.
    const messageId = this.input.dependencies.newMessageId();
    this.normalizer.noteOwnPrompt(messageId);
    try {
      await this.request().empty(`/session/${encodeURIComponent(nativeId)}/prompt_async`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messageID: messageId, parts, ...(model ? { model } : {}) }),
      });
    } catch (error) {
      this.normalizer.forgetOwnPrompt(messageId);
      throw error;
    }
  }

  async answerInteraction(id: string, answer: InteractionAnswer): Promise<void> {
    this.assertRunning();
    const open = this.normalizer.interaction(id);
    if (!open) throw new Error(`OpenCode interaction not found: ${id}`);
    if (open.interaction.type !== answer.type) {
      throw new Error(`OpenCode interaction type mismatch: ${id}`);
    }
    if (answer.type === 'permission') {
      const publicAnswer = answer.response;
      await this.request().empty(`/permission/${encodeURIComponent(id)}/reply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reply: permissionReply(publicAnswer),
          ...(answer.text ? { message: answer.text } : {}),
        }),
      });
      this.normalizer.confirmInteraction(id, {
        state: 'answered',
        answeredWith: publicAnswer,
      });
      return;
    }
    await this.request().empty(`/question/${encodeURIComponent(id)}/reply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ answers: answer.answers }),
    });
    this.normalizer.confirmInteraction(id, { state: 'answered' });
  }

  async interrupt(): Promise<void> {
    this.assertRunning();
    await this.request().empty(`/session/${encodeURIComponent(this.id)}/abort`, { method: 'POST' });
  }

  stop(_reason: StopReason): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopPromise = this.stopOwnedRuntime().catch(error => {
      this.stopPromise = undefined;
      throw error;
    });
    return this.stopPromise;
  }

  resumeCursor(): ProviderResumeCursor {
    return { version: CURSOR_VERSION, value: structuredClone(this.cursor) };
  }

  private async stopOwnedRuntime(): Promise<void> {
    this.stopped = true;
    const stream = this.stream;
    if (stream) {
      await stream.stop();
      if (this.stream === stream) this.stream = undefined;
    }
    this.child.process.off('exit', this.onProcessExit);
    const pid = this.child.process.pid;
    await this.child.stop();
    if (!this.child.processExited || (pid !== undefined && processGroupExists(pid))) {
      throw new Error('OpenCode process group did not stop');
    }
  }

  private async hydrateAuthoritative(): Promise<void> {
    const request = this.request();
    const [rootValue, sessionsValue, statusesValue, permissionsValue, questionsValue] =
      await Promise.all([
        request.json(`/session/${encodeURIComponent(this.id)}`),
        request.json('/session'),
        request.json('/session/status'),
        request.json('/permission'),
        request.json('/question'),
      ]);
    const root = parseSession(rootValue);
    if (!root || root.id !== this.id) throw new Error(`OpenCode session not found: ${this.id}`);
    assertCanonicalCwd(root, this.cwd);
    const sessions = parseSessions(sessionsValue).filter(
      session => !session.directory || canonicalPath(session.directory) === this.cwd,
    );
    const owned = ownedSessionIds(this.id, sessions);
    const transcripts = new Map<string, ReturnType<typeof parseTranscript>>();
    await Promise.all(
      [...owned].map(async nativeId => {
        const value = await request.json(`/session/${encodeURIComponent(nativeId)}/message`);
        transcripts.set(nativeId, parseTranscript(value));
      }),
    );
    this.normalizer.hydrate({
      root,
      sessions,
      statuses: isObject(statusesValue) ? statusesValue : {},
      transcripts,
      permissions: parsePermissions(permissionsValue),
      questions: parseQuestions(questionsValue),
    });
  }

  private onSseMessage(data: string, streamId: string | null): void {
    let event: unknown;
    try {
      event = JSON.parse(data);
    } catch {
      return;
    }
    const body = isObject(event) && isObject(event.payload) ? event.payload : event;
    const eventId = streamId ?? (isObject(body) && typeof body.id === 'string' ? body.id : null);
    void this.queue(async () => {
      this.normalizer.handleEvent(event);
      if (eventId) {
        this.cursor = { nativeSessionId: this.id, eventId };
        this.emitter?.({ type: 'resume.updated', cursor: this.resumeCursor() });
      }
    }).catch(error => {
      if (!this.stopped) this.emitRuntimeError('OpenCode event normalization failed', error);
    });
  }

  private readonly onProcessExit = (): void => {
    if (this.stopped) return;
    this.stopped = true;
    void this.stream?.stop().catch(() => {});
    this.emitRuntimeError('OpenCode server exited unexpectedly', undefined, false);
  };

  private emitRuntimeError(message: string, error?: unknown, recoverable = true): void {
    const detail =
      error instanceof Error ? `: ${error.message}` : error ? `: ${String(error)}` : '';
    this.emitter?.({ type: 'runtime.error', message: `${message}${detail}`, recoverable });
  }

  private queue(run: () => Promise<void>): Promise<void> {
    const next = this.tail.then(run, run);
    this.tail = next.catch(() => {});
    return next;
  }

  private request() {
    return createRequest(this.baseUrl, this.cwd, this.authHeader, this.input.dependencies.fetcher);
  }

  private assertRunning(): void {
    if (!this.started) throw new Error('OpenCode session has not started');
    if (this.stopped) throw new Error('OpenCode session is stopped');
  }
}

function createRequest(baseUrl: string, cwd: string, authHeader: string, fetcher: typeof fetch) {
  async function request(path: string, init: RequestInit = {}): Promise<Response> {
    const url = new URL(path, baseUrl);
    url.searchParams.set('directory', cwd);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetcher(url, {
        ...init,
        headers: { Authorization: authHeader, ...init.headers },
        signal: controller.signal,
      });
      if (!response.ok)
        throw new Error(`OpenCode request failed: ${response.status} ${url.pathname}`);
      return response;
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    async json(path: string, init?: RequestInit): Promise<unknown> {
      return (await request(path, init)).json();
    },
    async empty(path: string, init?: RequestInit): Promise<void> {
      await request(path, init);
    },
  };
}

/**
 * Mints an id in OpenCode's own format: `<prefix>_`, a 48-bit ordering key, then random base62.
 *
 * The key is the creation time in milliseconds measured from OpenCode's epoch and shifted left to
 * leave room for a counter, so ids minted inside one millisecond still order by creation. OpenCode
 * sorts a session's messages by this key, so a prompt Crook names itself has to be built the same
 * way — an id that sorts wrong would file the turn in the wrong place in OpenCode's own transcript,
 * which is the copy every hydration reads back.
 */
const OPENCODE_EPOCH_MS = 0x19000000000;
const OPENCODE_ID_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
let openCodeIdCounter = 0;

export function openCodeAscendingId(prefix: string, now: () => number = Date.now): string {
  const elapsed = BigInt(Math.max(0, now() - OPENCODE_EPOCH_MS));
  const counter = BigInt(openCodeIdCounter++ & 0xfff);
  const ordering = ((elapsed << 12n) | counter).toString(16).padStart(12, '0');
  const random = randomBytes(14);
  let suffix = '';
  for (const byte of random) suffix += OPENCODE_ID_ALPHABET[byte % OPENCODE_ID_ALPHABET.length];
  return `${prefix}_${ordering}${suffix}`;
}

function serverEnvironment(
  extra: NodeJS.ProcessEnv | undefined,
  password: string,
): NodeJS.ProcessEnv {
  const env = { ...process.env, ...extra };
  for (const name of [
    'HERDR_ENV',
    'HERDR_PANE_ID',
    'HERDR_SOCKET_PATH',
    'HERDR_TAB_ID',
    'HERDR_WORKSPACE_ID',
    'HERDR_SESSION',
  ]) {
    delete env[name];
  }
  env.OPENCODE_SERVER_USERNAME = 'opencode';
  env.OPENCODE_SERVER_PASSWORD = password;
  return env;
}

function parseCursor(
  cursor: ProviderResumeCursor | undefined,
  nativeSessionId: string,
): CursorValue {
  if (!cursor) return { nativeSessionId, eventId: null };
  if (cursor.version !== CURSOR_VERSION || !isObject(cursor.value)) {
    throw new Error('OpenCode resume cursor is incompatible');
  }
  if (cursor.value.nativeSessionId !== nativeSessionId) {
    throw new Error('OpenCode resume cursor belongs to a different native session');
  }
  const eventId = cursor.value.eventId;
  if (eventId !== null && typeof eventId !== 'string') {
    throw new Error('OpenCode resume cursor is invalid');
  }
  return { nativeSessionId, eventId };
}

function ownedSessionIds(rootId: string, sessions: NativeSession[]): Set<string> {
  const owned = new Set([rootId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const session of sessions) {
      if (owned.has(session.id) || !session.parentID || !owned.has(session.parentID)) continue;
      owned.add(session.id);
      changed = true;
    }
  }
  return owned;
}

function assertCanonicalCwd(session: NativeSession, cwd: string): void {
  if (!session.directory || canonicalPath(session.directory) !== cwd) {
    throw new Error(
      `OpenCode session cwd mismatch: expected ${cwd}, received ${session.directory ?? 'unknown'}`,
    );
  }
}

function canonicalPath(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync.native(absolute);
  } catch {
    return absolute;
  }
}

function isObject(value: unknown): value is NativeObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function processGroupExists(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function defaultOpenCodeDependencies(): OpenCodeSessionDependencies {
  return {
    fetcher: fetch,
    allocatePort: findFreePort,
    createProcess: input => new ChildServerProcess(input),
    createSse: options => new ReconnectingSse(options),
    randomPassword: () => randomBytes(32).toString('base64url'),
    newMessageId: () => openCodeAscendingId('msg'),
    now: Date.now,
    log: () => {},
  };
}
