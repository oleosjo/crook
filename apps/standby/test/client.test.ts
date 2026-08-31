import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StandbyClient, type StandbyResult } from '../src/client.js';
import {
  encodeFrame,
  FrameDecoder,
  type GatewayMessage,
  type StandbyMessage,
} from '../src/protocol.js';
import type { Renderer } from '../src/renderer.js';

interface Harness {
  client: StandbyClient;
  input: PassThrough | RawThrowingInput;
  messages: StandbyMessage[];
  result: Promise<StandbyResult>;
  send(message: GatewayMessage): void;
  waitFor(predicate: (message: StandbyMessage) => boolean): Promise<StandbyMessage>;
  close(): Promise<void>;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(cleanup => cleanup()));
});

describe('standby client', () => {
  it('refuses a message from a stale epoch', async () => {
    const harness = await createHarness();
    await authenticate(harness);
    harness.send({
      type: 'gateway.status',
      standby_id: 'standby-1',
      epoch: 'old-epoch',
      view: view(),
    });

    await expect(harness.result).resolves.toMatchObject({ reason: 'stale_epoch' });
  });

  it('heartbeats with its authenticated identity', async () => {
    const harness = await createHarness();
    await authenticate(harness, 10);

    const heartbeat = await harness.waitFor(message => message.type === 'standby.heartbeat');
    expect(heartbeat).toMatchObject({
      standby_id: 'standby-1',
      epoch: 'epoch-1',
      sequence: expect.any(Number),
    });
    if (heartbeat.type === 'standby.heartbeat') {
      harness.send({
        type: 'gateway.heartbeat',
        standby_id: 'standby-1',
        epoch: 'epoch-1',
        sequence: heartbeat.sequence,
      });
    }
    harness.input.write('q');
    const release = await harness.waitFor(message => message.type === 'standby.release');
    acknowledgeRelease(harness, release);
    await harness.result;
  });

  it('asks the gateway to hand back and keeps holding the pane until it does', async () => {
    const harness = await createHarness();
    await authenticate(harness);
    harness.input.write('\n');
    const request = await harness.waitFor(message => message.type === 'standby.transfer_request');
    if (request.type !== 'standby.transfer_request') throw new Error('expected transfer request');

    // The gateway relaunches the provider in a pane of its own and closes this one; standby has
    // nothing left to do but keep rendering until that happens.
    expect(harness.messages).toContainEqual(
      expect.objectContaining({ event: 'transfer_requested' }),
    );
    harness.send({
      type: 'gateway.status',
      standby_id: 'standby-1',
      epoch: 'epoch-1',
      view: view(),
    });
    await harness.waitFor(
      message => message.type === 'standby.lifecycle' && message.event === 'status',
    );
  });

  it('q detaches through a gateway release', async () => {
    const harness = await createHarness();
    await authenticate(harness);
    harness.input.write('q');
    const release = await harness.waitFor(
      message => message.type === 'standby.release' && message.reason === 'detach',
    );
    acknowledgeRelease(harness, release);

    await expect(harness.result).resolves.toEqual({ reason: 'detached' });
    expect(harness.messages).toContainEqual(expect.objectContaining({ event: 'detaching' }));
  });

  it('survives a TTY stdin whose setRawMode throws and still requests transfer via Enter', async () => {
    const harness = await createHarness({ rawInputThrows: true });
    await authenticate(harness);
    expect(harness.messages.length).toBeGreaterThan(0);

    harness.input.write('\r');
    const request = await harness.waitFor(message => message.type === 'standby.transfer_request');
    expect(request).toMatchObject({ standby_id: 'standby-1', epoch: 'epoch-1' });
  });
});

async function createHarness(options?: { rawInputThrows?: boolean }): Promise<Harness> {
  const directory = await mkdtemp(join(tmpdir(), 'crook-standby-client-'));
  const socketPath = join(directory, 'gateway.sock');
  const server = createServer();
  const sockets = new Set<Socket>();
  let peer: Socket | undefined;
  const messages: StandbyMessage[] = [];
  const waiters: Array<{
    predicate: (message: StandbyMessage) => boolean;
    resolve: (message: StandbyMessage) => void;
  }> = [];
  server.on('connection', socket => {
    sockets.add(socket);
    peer = socket;
    const decoder = new FrameDecoder();
    socket.on('data', chunk => {
      for (const input of decoder.push(chunk)) {
        const message = input as StandbyMessage;
        messages.push(message);
        for (const waiter of [...waiters]) {
          if (!waiter.predicate(message)) continue;
          waiters.splice(waiters.indexOf(waiter), 1);
          waiter.resolve(message);
        }
      }
    });
    socket.on('close', () => sockets.delete(socket));
  });
  await listen(server, socketPath);

  const input = options?.rawInputThrows ? new RawThrowingInput() : new PassThrough();
  const renderer: Renderer = { render: vi.fn(), message: vi.fn() };
  const client = new StandbyClient(
    {
      socketPath,
      capability: 'handoff-secret',
      standbyId: 'standby-1',
      epoch: 'epoch-1',
      provider: 'claude',
    },
    { input, renderer, reconnectDelayMs: 10, releaseTimeoutMs: 100 },
  );
  const result = client.run();

  const close = async () => {
    client.detach();
    for (const socket of sockets) socket.destroy();
    await closeServer(server);
    await rm(directory, { recursive: true });
  };
  cleanups.push(close);
  return {
    client,
    input,
    messages,
    result,
    send(message) {
      if (!peer) throw new Error('standby is not connected');
      peer.write(encodeFrame(message));
    },
    waitFor(predicate) {
      const existing = messages.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise(resolve => waiters.push({ predicate, resolve }));
    },
    close,
  };
}

async function authenticate(harness: Harness, heartbeatInterval = 1_000): Promise<void> {
  await harness.waitFor(message => message.type === 'standby.hello');
  harness.send({
    type: 'gateway.welcome',
    protocol: 1,
    standby_id: 'standby-1',
    epoch: 'epoch-1',
    heartbeat_interval_ms: heartbeatInterval,
    view: view(),
  });
  await harness.waitFor(
    message => message.type === 'standby.lifecycle' && message.event === 'attached',
  );
}

function acknowledgeRelease(harness: Harness, release: StandbyMessage): void {
  if (release.type !== 'standby.release') throw new Error('expected release');
  harness.send({
    type: 'gateway.released',
    standby_id: 'standby-1',
    epoch: 'epoch-1',
    reason: release.reason,
  });
}

function view() {
  return {
    provider: 'claude' as const,
    status: 'working' as const,
    activity: 'Refactoring authentication',
    updated_at: new Date().toISOString(),
    title: 'Rework the session store',
    cwd: '/home/you/projects/crook',
  };
}

function listen(server: Server, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, resolve);
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise(resolve => {
    if (!server.listening) {
      resolve();
      return;
    }
    server.close(() => resolve());
  });
}

class RawThrowingInput extends PassThrough {
  setRawMode(_enable: boolean): void {
    const error = new Error('setRawMode failed with errno: 5') as Error & { errno?: number };
    error.errno = 5;
    throw error;
  }
  override resume(): this {
    return super.resume();
  }
}
