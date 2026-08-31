import { describe, expect, it } from 'vitest';
import {
  TerminalConnection,
  type TerminalConnectionOptions,
  type TerminalSocketLike,
  type TerminalStatus,
} from './terminal-connection';

describe('TerminalConnection', () => {
  it('opens at the geometry it was started with and resets on the backlog', () => {
    const rig = createRig();
    rig.connection.start({ cols: 46, rows: 33 });
    rig.sockets[0]?.open();

    expect(rig.sockets[0]?.frames()).toContainEqual({
      type: 'terminal.open',
      cols: 46,
      rows: 33,
    });

    rig.sockets[0]?.receive({
      type: 'terminal.ready',
      session_id: 'primary',
      cols: 46,
      rows: 33,
      backlog: 'WAS ON SCREEN',
      resumed: true,
    });

    expect(rig.status.at(-1)).toBe('connected');
    // A reattach replaces the screen rather than appending to it: the backlog is the screen as it
    // stood, so writing it under what is already there would draw the interface twice.
    expect(rig.output).toEqual([{ data: 'WAS ON SCREEN', reset: true }]);

    rig.sockets[0]?.receive({ type: 'terminal.output', data: 'more' });
    expect(rig.output.at(-1)).toEqual({ data: 'more', reset: false });
    rig.connection.stop();
  });

  it('names the conversation, so the gateway resolves the pane', () => {
    const rig = createRig({ conversationId: 'conv_123' });
    rig.connection.start({ cols: 44, rows: 30 });
    rig.sockets[0]?.open();

    // The pane itself is never on the wire: it is the gateway's to resolve, and a phone that slept
    // through a pane change would otherwise attach a reader to somebody else's terminal.
    expect(rig.sockets[0]?.frames()).toContainEqual({
      type: 'terminal.open',
      cols: 44,
      rows: 30,
      conversation_id: 'conv_123',
    });
    rig.connection.stop();
  });

  it('sends a resize only when the geometry actually changed', () => {
    const rig = createRig();
    rig.connection.start({ cols: 46, rows: 33 });
    rig.sockets[0]?.open();

    rig.connection.resize(46, 33);
    rig.connection.resize(40, 33);
    rig.connection.resize(40, 33);

    expect(rig.sockets[0]?.frames().filter(f => f.type === 'terminal.resize')).toEqual([
      { type: 'terminal.resize', cols: 40, rows: 33 },
    ]);
    rig.connection.stop();
  });

  it('re-states its size after attaching, to take the shared pty back', () => {
    const rig = createRig();
    rig.connection.start({ cols: 46, rows: 33 });
    rig.sockets[0]?.open();
    rig.sockets[0]?.receive({
      type: 'terminal.ready',
      session_id: 'primary',
      cols: 46,
      rows: 33,
      backlog: '',
      resumed: true,
    });

    // Nothing forced yet: attaching already reflowed the session, and the re-statement is only
    // there for a desktop client that reclaims it during the handshake.
    expect(rig.sockets[0]?.frames().filter(f => f.type === 'terminal.resize')).toEqual([]);

    const assert = rig.timers.at(-1);
    expect(assert?.delay).toBe(1_000);
    assert?.callback();

    expect(rig.sockets[0]?.frames().filter(f => f.type === 'terminal.resize')).toEqual([
      { type: 'terminal.resize', cols: 46, rows: 33, force: true },
    ]);
    rig.connection.stop();
  });

  it('drops a socket that stops answering and reconnects', () => {
    const rig = createRig();
    rig.connection.start({ cols: 46, rows: 33 });
    rig.sockets[0]?.open();
    const socket = rig.sockets[0];
    if (socket) socket.autoPong = false;

    rig.heartbeats[0]?.();
    const deadline = rig.timers.at(-1);
    expect(deadline?.delay).toBe(10_000);
    deadline?.callback();

    expect(rig.status.at(-1)).toBe('disconnected');
    const retry = rig.timers.at(-1);
    expect(retry?.delay).toBe(1_000);
    retry?.callback();
    expect(rig.sockets).toHaveLength(2);
    rig.connection.stop();
  });

  it('leaves a connection attempt in flight alone when woken', () => {
    const rig = createRig();
    rig.connection.start({ cols: 46, rows: 33 });

    rig.connection.probe();
    rig.connection.probe();

    expect(rig.sockets).toHaveLength(1);
    rig.sockets[0]?.open();
    expect(rig.sockets[0]?.frames()).toContainEqual({
      type: 'terminal.open',
      cols: 46,
      rows: 33,
    });
    rig.connection.stop();
  });

  it('ends the session when dismissed, but not when merely interrupted', () => {
    const dismissed = createRig();
    dismissed.connection.start({ cols: 46, rows: 33 });
    dismissed.sockets[0]?.open();
    dismissed.connection.close();
    expect(dismissed.sockets[0]?.frames()).toContainEqual({ type: 'terminal.close' });

    // A socket that drops on its own leaves the pty alone, so the phone can come back to it.
    const pocketed = createRig();
    pocketed.connection.start({ cols: 46, rows: 33 });
    pocketed.sockets[0]?.open();
    pocketed.sockets[0]?.close();
    expect(pocketed.sockets[0]?.frames()).not.toContainEqual({ type: 'terminal.close' });
    pocketed.connection.stop();
  });

  it('reports an exited session rather than retrying it forever', () => {
    const rig = createRig();
    rig.connection.start({ cols: 46, rows: 33 });
    rig.sockets[0]?.open();
    rig.sockets[0]?.receive({ type: 'terminal.exit', code: 0, signal: null });

    expect(rig.status.at(-1)).toBe('exited');
    rig.connection.stop();
  });
});

function createRig(extra: TerminalConnectionOptions = {}) {
  const sockets: FakeSocket[] = [];
  const status: TerminalStatus[] = [];
  const output: Array<{ data: string; reset: boolean }> = [];
  const timers: Array<{ callback: () => void; delay: number }> = [];
  const heartbeats: Array<() => void> = [];

  const options: TerminalConnectionOptions = {
    createSocket(url) {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
    setTimeout(callback, delay) {
      timers.push({ callback, delay });
      return {} as ReturnType<typeof globalThis.setTimeout>;
    },
    clearTimeout() {},
    setInterval(callback) {
      heartbeats.push(callback);
      return {} as ReturnType<typeof globalThis.setInterval>;
    },
    clearInterval() {},
    ...extra,
  };

  const connection = new TerminalConnection(
    { baseUrl: 'http://gateway.test', token: 'secret' },
    {
      onOutput: (data, reset) => output.push({ data, reset }),
      onStatus: next => status.push(next),
    },
    options,
  );

  return { connection, sockets, status, output, timers, heartbeats };
}

class FakeSocket implements TerminalSocketLike {
  readyState = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  readonly sent: string[] = [];
  autoPong = true;

  constructor(readonly url: string) {}

  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  receive(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  send(data: string): void {
    this.sent.push(data);
    if ((JSON.parse(data) as { type?: string }).type === 'ping' && this.autoPong) {
      this.onmessage?.({ data: 'pong' });
    }
  }

  close(): void {
    this.readyState = 3;
    this.onclose?.({});
  }

  frames(): Array<Record<string, unknown>> {
    return this.sent.map(value => JSON.parse(value) as Record<string, unknown>);
  }
}
