import { timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, rm, stat } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { dirname, isAbsolute } from 'node:path';
import {
  encodeFrame,
  FrameDecoder,
  type GatewayMessage,
  STANDBY_PROTOCOL_VERSION,
  type StandbyMessage,
  type StandbyView,
} from '@crook/standby/protocol';
import type { OwnershipCoordinator } from './ownership/coordinator.ts';
import {
  type AgentBinding,
  type OwnershipLease,
  paneBoundLease,
  type SqliteOwnershipStore,
} from './ownership/store.ts';

interface Connection {
  socket: Socket;
  decoder: FrameDecoder;
  binding: AgentBinding | null;
  epoch: string | null;
  lastSequence: number;
  lastHeartbeat: number;
}

interface Waiter {
  epoch: string;
  resolve: (value: { standbyId: string }) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export interface StandbyServerOptions {
  socketPath: string;
  store: SqliteOwnershipStore;
  coordinator: () => OwnershipCoordinator;
  view: (conversationId: string) => StandbyView;
  transferToHerdr: (conversationId: string) => Promise<void>;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
}

export class StandbySocketServer {
  private server: Server | null = null;
  private readonly connections = new Map<string, Connection>();
  private readonly waiters = new Map<string, Waiter[]>();
  private sweepTimer: NodeJS.Timeout | null = null;
  private boundInode: number | undefined;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;

  constructor(private readonly options: StandbyServerOptions) {
    if (!isAbsolute(options.socketPath)) throw new Error('Standby socket path must be absolute');
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 2_000;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? this.heartbeatIntervalMs * 4;
  }

  get socketPath(): string {
    return this.options.socketPath;
  }

  async start(): Promise<void> {
    if (this.server) return;
    await mkdir(dirname(this.socketPath), { recursive: true, mode: 0o700 });
    await rm(this.socketPath, { force: true });
    const server = createServer(socket => this.accept(socket));
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.socketPath, () => {
        server.off('error', reject);
        resolve();
      });
    });
    await chmod(this.socketPath, 0o600);
    this.boundInode = await this.currentInode();
    this.sweepTimer = setInterval(() => this.sweep(), this.heartbeatIntervalMs);
    this.sweepTimer.unref();
  }

  async close(): Promise<void> {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
    for (const connection of this.connections.values()) connection.socket.destroy();
    this.connections.clear();
    for (const waiters of this.waiters.values()) {
      for (const waiter of waiters) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error('Standby server stopped'));
      }
    }
    this.waiters.clear();
    const server = this.server;
    this.server = null;
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    // Node leaves the socket file behind, so a shutting-down gateway has to unlink it — but only
    // its own. A watcher restart overlaps two gateways: the new one binds a fresh socket at the
    // same path while the old one is still draining, and an unconditional unlink here deleted the
    // *successor's* socket. The listener survived on an unlinked inode, so every standby that
    // launched afterwards got ECONNREFUSED and every transfer failed on a heartbeat timeout.
    const inode = await this.currentInode();
    if (inode !== undefined && inode === this.boundInode)
      await rm(this.socketPath, { force: true });
    this.boundInode = undefined;
  }

  private async currentInode(): Promise<number | undefined> {
    try {
      return (await stat(this.socketPath)).ino;
    } catch {
      return undefined;
    }
  }

  waitForHeartbeat(
    binding: AgentBinding,
    authorization: OwnershipLease,
  ): Promise<{
    standbyId: string;
  }> {
    if (!binding.standbyId) return Promise.reject(new Error('Binding has no standby identity'));
    const existing = this.connections.get(binding.standbyId);
    const epoch = String(authorization.ownershipEpoch);
    if (existing?.binding?.conversationId === binding.conversationId && existing.epoch === epoch) {
      return Promise.resolve({ standbyId: binding.standbyId });
    }
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        epoch,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.removeWaiter(binding.conversationId, waiter);
          reject(new Error('Timed out waiting for standby heartbeat'));
        }, 15_000),
      };
      const values = this.waiters.get(binding.conversationId) ?? [];
      values.push(waiter);
      this.waiters.set(binding.conversationId, values);
    });
  }

  isConnected(binding: AgentBinding, epoch: number): boolean {
    if (!binding.standbyId) return false;
    const connection = this.connections.get(binding.standbyId);
    return (
      connection?.binding?.conversationId === binding.conversationId &&
      connection.epoch === String(epoch) &&
      Date.now() - connection.lastHeartbeat <= this.heartbeatTimeoutMs
    );
  }

  publish(conversationId: string): void {
    const binding = this.options.store.getBinding(conversationId);
    if (!binding?.standbyId) return;
    const connection = this.connections.get(binding.standbyId);
    if (!connection?.epoch) return;
    connection.binding = binding;
    this.send(connection, {
      type: 'gateway.status',
      standby_id: binding.standbyId,
      epoch: connection.epoch,
      view: this.options.view(conversationId),
    });
  }

  private accept(socket: Socket): void {
    const connection: Connection = {
      socket,
      decoder: new FrameDecoder(),
      binding: null,
      epoch: null,
      lastSequence: -1,
      lastHeartbeat: Date.now(),
    };
    socket.on('data', chunk => {
      try {
        for (const value of connection.decoder.push(chunk)) {
          void this.receive(connection, parseStandbyMessage(value)).catch(() => socket.destroy());
        }
      } catch (error) {
        this.reject(
          connection,
          'protocol_error',
          error instanceof Error ? error.message : String(error),
        );
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => this.disconnected(connection));
  }

  private async receive(connection: Connection, message: StandbyMessage): Promise<void> {
    if (message.type === 'standby.hello') {
      await this.authenticate(connection, message);
      return;
    }
    const binding = connection.binding;
    if (!binding?.standbyId || !connection.epoch) {
      this.reject(connection, 'authentication_failed', 'Standby must authenticate first');
      return;
    }
    if (message.standby_id !== binding.standbyId || message.epoch !== connection.epoch) {
      this.reject(connection, 'stale_epoch', 'Standby identity or epoch is stale');
      return;
    }
    if ('sequence' in message) {
      if (message.sequence <= connection.lastSequence) return;
      connection.lastSequence = message.sequence;
    }
    if (message.type === 'standby.heartbeat') {
      connection.lastHeartbeat = Date.now();
      this.send(connection, {
        type: 'gateway.heartbeat',
        standby_id: binding.standbyId,
        epoch: connection.epoch,
        sequence: message.sequence,
      });
      this.resolveWaiters(binding.conversationId, connection.epoch, binding.standbyId);
      return;
    }
    if (message.type === 'standby.lifecycle') {
      // Painting the agent's state means painting it *somewhere*: the report names a pane, so a
      // conversation whose pane is gone has nothing to report onto. Skipping is the whole cost —
      // Crook runs the provider itself, and its ownership does not live in that pane.
      const lease = this.options.store.authorization(binding.conversationId);
      const authorization = lease ? paneBoundLease(lease) : null;
      if (authorization) {
        await this.options.coordinator().reportStandby({
          authorization,
          source: 'crook:standby',
          agent: binding.provider,
          state: message.status === 'done' ? 'idle' : message.status,
          sessionId: binding.nativeSessionId,
          message: message.activity ?? 'Controlled by Crook',
          seq: message.sequence,
        });
      }
      return;
    }
    if (message.type === 'standby.transfer_request') {
      void this.options.transferToHerdr(binding.conversationId).catch(() => {});
      return;
    }
    if (message.type === 'standby.release') {
      this.release(connection, message);
    }
  }

  private async authenticate(
    connection: Connection,
    hello: Extract<StandbyMessage, { type: 'standby.hello' }>,
  ): Promise<void> {
    if (hello.protocol !== STANDBY_PROTOCOL_VERSION) {
      this.reject(connection, 'protocol_error', 'Unsupported standby protocol');
      return;
    }
    const record = this.options.store
      .snapshots()
      .find(value => value.binding.standbyId === hello.standby_id);
    if (
      !record?.binding.standbyCapability ||
      !secureEqual(record.binding.standbyCapability, hello.capability)
    ) {
      this.reject(connection, 'authentication_failed', 'Invalid standby capability');
      return;
    }
    if (String(record.ownership.ownershipEpoch) !== hello.epoch) {
      this.reject(connection, 'stale_epoch', 'Standby ownership epoch is stale');
      return;
    }
    const previous = this.connections.get(hello.standby_id);
    if (previous && previous !== connection) previous.socket.destroy();
    connection.binding = record.binding;
    connection.epoch = hello.epoch;
    connection.lastHeartbeat = Date.now();
    this.connections.set(hello.standby_id, connection);
    this.send(connection, {
      type: 'gateway.welcome',
      protocol: STANDBY_PROTOCOL_VERSION,
      standby_id: hello.standby_id,
      epoch: hello.epoch,
      heartbeat_interval_ms: this.heartbeatIntervalMs,
      view: this.options.view(record.binding.conversationId),
    });
  }

  private release(
    connection: Connection,
    message: Extract<StandbyMessage, { type: 'standby.release' }>,
  ): void {
    const binding = connection.binding;
    if (!binding?.standbyId || !connection.epoch) return;
    this.send(connection, {
      type: 'gateway.released',
      standby_id: binding.standbyId,
      epoch: connection.epoch,
      reason: message.reason,
    });
  }

  private reject(
    connection: Connection,
    code: Extract<GatewayMessage, { type: 'gateway.reject' }>['code'],
    message: string,
  ): void {
    this.send(connection, { type: 'gateway.reject', code, message });
    connection.socket.end();
  }

  private send(connection: Connection, message: GatewayMessage): void {
    if (!connection.socket.destroyed) connection.socket.write(encodeFrame(message));
  }

  private disconnected(connection: Connection): void {
    const standbyId = connection.binding?.standbyId;
    if (standbyId && this.connections.get(standbyId) === connection) {
      this.connections.delete(standbyId);
    }
  }

  private sweep(): void {
    const cutoff = Date.now() - this.heartbeatTimeoutMs;
    for (const connection of this.connections.values()) {
      if (connection.lastHeartbeat < cutoff) connection.socket.destroy();
    }
  }

  private resolveWaiters(conversationId: string, epoch: string, standbyId: string): void {
    const waiters = this.waiters.get(conversationId) ?? [];
    const retained: Waiter[] = [];
    for (const waiter of waiters) {
      if (waiter.epoch === epoch) {
        clearTimeout(waiter.timer);
        waiter.resolve({ standbyId });
      } else retained.push(waiter);
    }
    if (retained.length > 0) this.waiters.set(conversationId, retained);
    else this.waiters.delete(conversationId);
  }

  private removeWaiter(conversationId: string, target: Waiter): void {
    const retained = (this.waiters.get(conversationId) ?? []).filter(waiter => waiter !== target);
    if (retained.length > 0) this.waiters.set(conversationId, retained);
    else this.waiters.delete(conversationId);
  }
}

function secureEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left);
  const rightBytes = Buffer.from(right);
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}

function parseStandbyMessage(input: unknown): StandbyMessage {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new Error('Standby message must be an object');
  }
  const value = input as Record<string, unknown>;
  if (typeof value.type !== 'string') throw new Error('Standby message type is required');
  if (typeof value.standby_id !== 'string' || typeof value.epoch !== 'string') {
    throw new Error('Standby identity is required');
  }
  const allowed = new Set([
    'standby.hello',
    'standby.heartbeat',
    'standby.lifecycle',
    'standby.transfer_request',
    'standby.release',
  ]);
  if (!allowed.has(value.type)) throw new Error(`Unknown standby message: ${value.type}`);
  // A standby binary older than the return rework still releases with `transfer` and then waits to
  // exec the provider itself. Naming the reason here turns that into one clean protocol rejection
  // and a reconnect, rather than an acknowledgement it would act on.
  if (value.type === 'standby.release' && value.reason !== 'detach' && value.reason !== 'signal') {
    throw new Error(`Unknown standby release reason: ${String(value.reason)}`);
  }
  return input as StandbyMessage;
}
