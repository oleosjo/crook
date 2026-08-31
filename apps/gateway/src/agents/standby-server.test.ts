import { mkdtemp, rm, stat } from 'node:fs/promises';
import { createConnection, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  encodeFrame,
  FrameDecoder,
  type GatewayMessage,
  STANDBY_PROTOCOL_VERSION,
} from '@crook/standby/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CrookDatabase } from '../storage/database.ts';
import type { OwnershipCoordinator } from './ownership/coordinator.ts';
import { SqliteOwnershipStore } from './ownership/store.ts';
import { StandbySocketServer } from './standby-server.ts';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => Promise.all(cleanups.splice(0).map(cleanup => cleanup())));

describe('gateway standby socket', () => {
  it('authenticates a local epoch, heartbeats, and releases on detach', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'crook-standby-server-'));
    const database = new CrookDatabase(':memory:', { epoch: 'gateway' });
    const store = new SqliteOwnershipStore(
      database,
      () => 100,
      () => 'lease',
    );
    store.createBinding({
      conversationId: 'conversation-1',
      provider: 'claude',
      providerInstanceId: 'default',
      continuationKey: 'claude-session-id',
      nativeSessionId: 'native-1',
      canonicalCwd: '/workspace',
      providerHome: '/home/test/.claude',
      owner: 'crook',
      state: 'CROOK_OWNED',
      paneId: 'pane-1',
      terminalId: 'terminal-1',
      standbyId: 'standby-1',
      standbyCapability: 'capability-1',
    });
    const coordinator = { reportStandby: vi.fn() } as unknown as OwnershipCoordinator;
    const server = new StandbySocketServer({
      socketPath: join(directory, 'gateway.sock'),
      store,
      coordinator: () => coordinator,
      view: () => ({
        provider: 'claude',
        status: 'idle',
        activity: null,
        updated_at: new Date(0).toISOString(),
        title: null,
        cwd: null,
      }),
      transferToHerdr: async () => {},
      heartbeatIntervalMs: 50,
      heartbeatTimeoutMs: 500,
    });
    await server.start();
    cleanups.push(async () => {
      await server.close();
      database.close();
      await rm(directory, { recursive: true, force: true });
    });
    expect((await stat(server.socketPath)).mode & 0o777).toBe(0o600);

    const peer = await connect(server.socketPath);
    const frames = frameQueue(peer);
    peer.write(
      encodeFrame({
        type: 'standby.hello',
        protocol: STANDBY_PROTOCOL_VERSION,
        standby_id: 'standby-1',
        epoch: '0',
        capability: 'capability-1',
      }),
    );
    await expect(frames.next()).resolves.toMatchObject({ type: 'gateway.welcome', epoch: '0' });
    const stalePeer = await connect(server.socketPath);
    const staleFrames = frameQueue(stalePeer);
    stalePeer.write(
      encodeFrame({
        type: 'standby.hello',
        protocol: STANDBY_PROTOCOL_VERSION,
        standby_id: 'standby-1',
        epoch: '99',
        capability: 'capability-1',
      }),
    );
    await expect(staleFrames.next()).resolves.toMatchObject({
      type: 'gateway.reject',
      code: 'stale_epoch',
    });
    stalePeer.destroy();
    peer.write(
      encodeFrame({
        type: 'standby.heartbeat',
        standby_id: 'standby-1',
        epoch: '0',
        sequence: 1,
        sent_at: new Date().toISOString(),
      }),
    );
    await expect(frames.next()).resolves.toMatchObject({ type: 'gateway.heartbeat', sequence: 1 });

    peer.write(
      encodeFrame({
        type: 'standby.release',
        standby_id: 'standby-1',
        epoch: '0',
        sequence: 2,
        reason: 'detach',
      }),
    );
    await expect(frames.next()).resolves.toMatchObject({
      type: 'gateway.released',
      reason: 'detach',
    });
    peer.destroy();
  });

  it('rejects the transfer release a standby older than the return rework still sends', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'crook-standby-server-'));
    const database = new CrookDatabase(':memory:', { epoch: 'gateway' });
    const store = new SqliteOwnershipStore(
      database,
      () => 100,
      () => 'lease',
    );
    store.createBinding({
      conversationId: 'conversation-1',
      provider: 'claude',
      providerInstanceId: 'default',
      continuationKey: 'claude-session-id',
      nativeSessionId: 'native-1',
      canonicalCwd: '/workspace',
      providerHome: '/home/test/.claude',
      owner: 'crook',
      state: 'CROOK_OWNED',
      paneId: 'pane-1',
      terminalId: 'terminal-1',
      standbyId: 'standby-1',
      standbyCapability: 'capability-1',
    });
    const server = new StandbySocketServer({
      socketPath: join(directory, 'gateway.sock'),
      store,
      coordinator: () => ({ reportStandby: vi.fn() }) as unknown as OwnershipCoordinator,
      view: () => ({
        provider: 'claude',
        status: 'idle',
        activity: null,
        updated_at: new Date(0).toISOString(),
        title: null,
        cwd: null,
      }),
      transferToHerdr: async () => {},
      heartbeatIntervalMs: 50,
      heartbeatTimeoutMs: 500,
    });
    await server.start();
    cleanups.push(async () => {
      await server.close();
      database.close();
      await rm(directory, { recursive: true, force: true });
    });

    const peer = await connect(server.socketPath);
    const frames = frameQueue(peer);
    peer.write(
      encodeFrame({
        type: 'standby.hello',
        protocol: STANDBY_PROTOCOL_VERSION,
        standby_id: 'standby-1',
        epoch: '0',
        capability: 'capability-1',
      }),
    );
    await expect(frames.next()).resolves.toMatchObject({ type: 'gateway.welcome' });

    peer.write(
      encodeFrame({
        type: 'standby.release',
        standby_id: 'standby-1',
        epoch: '0',
        sequence: 1,
        reason: 'transfer',
        grant_id: 'grant-1',
        grant_capability: 'one-use',
      } as never),
    );
    await expect(frames.next()).resolves.toMatchObject({
      type: 'gateway.reject',
      code: 'protocol_error',
    });
    peer.destroy();
  });
});

function connect(path: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
}

function frameQueue(socket: Socket) {
  const decoder = new FrameDecoder();
  const values: GatewayMessage[] = [];
  const waiters: Array<(value: GatewayMessage) => void> = [];
  socket.on('data', chunk => {
    for (const value of decoder.push(chunk)) {
      const frame = value as GatewayMessage;
      const waiter = waiters.shift();
      if (waiter) waiter(frame);
      else values.push(frame);
    }
  });
  return {
    next(): Promise<GatewayMessage> {
      const value = values.shift();
      return value ? Promise.resolve(value) : new Promise(resolve => waiters.push(resolve));
    },
  };
}
