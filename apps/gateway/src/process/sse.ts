export interface SseMessage {
  event: string | null;
  id: string | null;
  data: string;
}

export interface ReconnectingSseOptions {
  url: string;
  onMessage: (message: SseMessage) => void;
  onError?: ((error: unknown) => void) | undefined;
  onConnected?: (() => void) | undefined;
  onReconnect?: (() => void | Promise<void>) | undefined;
  fetcher?: typeof fetch | undefined;
  headers?: RequestInit['headers'] | undefined;
  connectTimeoutMs?: number | undefined;
  idleTimeoutMs?: number | undefined;
  reconnectDelayMs?: number | undefined;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
const DEFAULT_IDLE_TIMEOUT_MS = 120_000;
const DEFAULT_RECONNECT_DELAY_MS = 1_000;

export async function readSseStream(
  response: Response,
  onMessage: (message: SseMessage) => void,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
): Promise<boolean> {
  if (!response.ok || !response.body) {
    throw new Error(`SSE request failed with status ${response.status}`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let received = false;
  try {
    while (true) {
      let idleTimer: NodeJS.Timeout | undefined;
      const idle = new Promise<'idle'>(resolve => {
        idleTimer = setTimeout(() => resolve('idle'), idleTimeoutMs);
      });
      const result = await Promise.race([reader.read(), idle]);
      clearTimeout(idleTimer);
      if (result === 'idle') {
        await reader.cancel();
        break;
      }
      if (result.done) {
        buffer += decoder.decode();
        break;
      }
      received = true;
      buffer += decoder.decode(result.value, { stream: true });
      buffer = drainEvents(buffer, onMessage);
    }
    if (buffer.trim()) emitEvent(buffer, onMessage);
    return received;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export class ReconnectingSse {
  private readonly options: ReconnectingSseOptions;
  private controller: AbortController | null = null;
  private running: Promise<void> | null = null;
  private stopped = false;

  constructor(options: ReconnectingSseOptions) {
    this.options = options;
  }

  start(): Promise<void> {
    if (!this.running) {
      this.stopped = false;
      this.running = this.run().finally(() => {
        this.running = null;
      });
    }
    return this.running;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.controller?.abort();
    await this.running;
  }

  private async run(): Promise<void> {
    const fetcher = this.options.fetcher ?? fetch;
    while (!this.stopped) {
      const controller = new AbortController();
      this.controller = controller;
      const connectTimer = setTimeout(
        () => controller.abort(),
        this.options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
      );
      try {
        const response = await fetcher(this.options.url, {
          signal: controller.signal,
          headers: { Accept: 'text/event-stream', ...this.options.headers },
        });
        clearTimeout(connectTimer);
        this.options.onConnected?.();
        await readSseStream(
          response,
          this.options.onMessage,
          this.options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
        );
      } catch (error) {
        if (!this.stopped) this.options.onError?.(error);
      } finally {
        clearTimeout(connectTimer);
        controller.abort();
        if (this.controller === controller) this.controller = null;
      }
      if (!this.stopped) {
        await abortableDelay(
          this.options.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS,
          () => this.stopped,
        );
        if (!this.stopped) {
          try {
            await this.options.onReconnect?.();
          } catch (error) {
            this.options.onError?.(error);
          }
        }
      }
    }
  }
}

function drainEvents(buffer: string, onMessage: (message: SseMessage) => void): string {
  let boundary = eventBoundary(buffer);
  while (boundary) {
    emitEvent(buffer.slice(0, boundary.index), onMessage);
    buffer = buffer.slice(boundary.index + boundary.length);
    boundary = eventBoundary(buffer);
  }
  return buffer;
}

function eventBoundary(buffer: string): { index: number; length: number } | null {
  const match = /\r?\n\r?\n/.exec(buffer);
  return match ? { index: match.index, length: match[0].length } : null;
}

function emitEvent(block: string, onMessage: (message: SseMessage) => void): void {
  let event: string | null = null;
  let id: string | null = null;
  const data: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue;
    const separator = line.indexOf(':');
    const field = separator === -1 ? line : line.slice(0, separator);
    const value = separator === -1 ? '' : line.slice(separator + 1).replace(/^ /, '');
    if (field === 'event') event = value;
    else if (field === 'id') id = value;
    else if (field === 'data') data.push(value);
  }
  if (data.length > 0) onMessage({ event, id, data: data.join('\n') });
}

async function abortableDelay(ms: number, stopped: () => boolean): Promise<void> {
  const deadline = Date.now() + ms;
  while (!stopped() && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, Math.min(25, deadline - Date.now())));
  }
}
