import { randomUUID } from 'node:crypto';
import { createConnection, type Socket } from 'node:net';
import {
  encodeFrame,
  FrameDecoder,
  type GatewayMessage,
  type LifecycleEvent,
  type Provider,
  parseGatewayMessage,
  STANDBY_PROTOCOL_VERSION,
  type StandbyMessage,
  type StandbyView,
} from './protocol.js';
import type { Renderer } from './renderer.js';

export interface StandbyConfig {
  socketPath: string;
  capability: string;
  standbyId: string;
  epoch: string;
  provider: Provider;
}

export type StandbyResult =
  | { reason: 'detached' | 'signal' }
  | {
      reason: 'stale_epoch' | 'authentication_failed' | 'standby_replaced' | 'failed';
      message: string;
    };

export interface StandbyDependencies {
  input: NodeJS.ReadableStream;
  renderer: Renderer;
  connect?: ((path: string) => Socket) | undefined;
  reconnectDelayMs?: number | undefined;
  releaseTimeoutMs?: number | undefined;
}

export class StandbyClient {
  private socket: Socket | undefined;
  private decoder = new FrameDecoder();
  private view: StandbyView;
  private authenticated = false;
  private stopping = false;
  private sequence = 0;
  private heartbeatTimer: NodeJS.Timeout | undefined;
  private heartbeatWatchdog: NodeJS.Timeout | undefined;
  private heartbeatIntervalMs = 5_000;
  private readonly pendingHeartbeatSequences = new Set<number>();
  private reconnectTimer: NodeJS.Timeout | undefined;
  private releaseTimer: NodeJS.Timeout | undefined;
  private transferRequestId: string | undefined;
  private resolveRun: ((result: StandbyResult) => void) | undefined;
  private inputHandler: ((chunk: Buffer | string) => void) | undefined;
  private rawInputEnabled = false;

  constructor(
    private readonly config: StandbyConfig,
    private readonly dependencies: StandbyDependencies,
  ) {
    this.view = {
      provider: config.provider,
      status: 'unknown',
      activity: null,
      updated_at: new Date().toISOString(),
      title: null,
      cwd: null,
    };
  }

  run(): Promise<StandbyResult> {
    return new Promise(resolve => {
      this.resolveRun = resolve;
      this.prepareInput();
      this.dependencies.renderer.render(this.view, 'connecting');
      this.connect();
    });
  }

  requestTransfer(): void {
    if (this.stopping || this.transferRequestId) return;
    if (!this.authenticated) {
      this.dependencies.renderer.message(
        'Transfer is unavailable while the gateway is disconnected.',
      );
      return;
    }
    this.transferRequestId = randomUUID();
    this.send({
      type: 'standby.transfer_request',
      standby_id: this.config.standbyId,
      epoch: this.config.epoch,
      request_id: this.transferRequestId,
    });
    this.lifecycle('transfer_requested');
    this.dependencies.renderer.message(
      'Transfer requested; waiting for the gateway to drain Crook.',
    );
  }

  detach(reason: 'detach' | 'signal' = 'detach'): void {
    if (this.stopping) return;
    this.stopping = true;
    if (!this.authenticated) {
      this.finish({ reason: reason === 'detach' ? 'detached' : 'signal' });
      return;
    }
    this.lifecycle('detaching');
    this.send({
      type: 'standby.release',
      standby_id: this.config.standbyId,
      epoch: this.config.epoch,
      sequence: this.nextSequence(),
      reason,
    });
    this.releaseTimer = setTimeout(() => {
      this.finish({ reason: reason === 'detach' ? 'detached' : 'signal' });
    }, this.dependencies.releaseTimeoutMs ?? 1_000);
  }

  private connect(): void {
    if (this.stopping) return;
    this.authenticated = false;
    this.decoder = new FrameDecoder();
    const connect = this.dependencies.connect ?? createConnection;
    const socket = connect(this.config.socketPath);
    this.socket = socket;
    socket.on('connect', () => {
      if (socket !== this.socket || this.stopping) return;
      this.send({
        type: 'standby.hello',
        protocol: STANDBY_PROTOCOL_VERSION,
        capability: this.config.capability,
        standby_id: this.config.standbyId,
        epoch: this.config.epoch,
      });
    });
    socket.on('data', chunk => {
      if (socket !== this.socket) return;
      try {
        for (const input of this.decoder.push(chunk)) this.receive(parseGatewayMessage(input));
      } catch (error) {
        this.dependencies.renderer.message(
          `Gateway protocol error: ${error instanceof Error ? error.message : String(error)}`,
        );
        socket.destroy();
      }
    });
    socket.on('error', () => {
      // close drives reconnect; socket errors are expected during gateway restarts.
    });
    socket.on('close', () => {
      if (socket !== this.socket) return;
      this.socket = undefined;
      this.authenticated = false;
      this.clearHeartbeat();
      if (this.stopping) return;
      this.dependencies.renderer.render(this.view, 'reconnecting');
      this.reconnectTimer = setTimeout(
        () => this.connect(),
        this.dependencies.reconnectDelayMs ?? 500,
      );
    });
  }

  private receive(message: GatewayMessage): void {
    if (message.type === 'gateway.reject') {
      if (message.code === 'protocol_error') {
        this.fail(message.message);
        return;
      }
      this.finish({ reason: message.code, message: message.message });
      return;
    }
    if (message.standby_id !== this.config.standbyId || message.epoch !== this.config.epoch) {
      this.finish({
        reason: 'stale_epoch',
        message: 'Gateway message does not match this standby ID and epoch; refusing transfer.',
      });
      return;
    }
    if (!this.authenticated && message.type !== 'gateway.welcome') {
      this.fail('Gateway sent a message before authentication completed');
      return;
    }

    switch (message.type) {
      case 'gateway.welcome':
        if (message.view.provider !== this.config.provider) {
          this.fail('Gateway provider does not match the standby launch identity');
          return;
        }
        this.authenticated = true;
        this.view = message.view;
        this.dependencies.renderer.render(this.view, 'connected');
        this.lifecycle('attached');
        this.startHeartbeat(message.heartbeat_interval_ms);
        this.replayPendingTransfer();
        break;
      case 'gateway.status':
        if (message.view.provider !== this.config.provider) {
          this.fail('Gateway status changed provider unexpectedly');
          return;
        }
        this.view = message.view;
        this.dependencies.renderer.render(this.view, 'connected');
        this.lifecycle('status');
        break;
      case 'gateway.heartbeat':
        if (this.pendingHeartbeatSequences.delete(message.sequence)) {
          this.armHeartbeatWatchdog(this.heartbeatIntervalMs);
        }
        break;
      case 'gateway.released':
        this.handleReleased(message.reason);
        break;
    }
  }

  private replayPendingTransfer(): void {
    if (!this.transferRequestId) return;
    this.send({
      type: 'standby.transfer_request',
      standby_id: this.config.standbyId,
      epoch: this.config.epoch,
      request_id: this.transferRequestId,
    });
  }

  private handleReleased(reason: 'detach' | 'signal'): void {
    if (!this.stopping) return;
    this.finish({ reason: reason === 'detach' ? 'detached' : 'signal' });
  }

  private startHeartbeat(intervalMs: number): void {
    this.clearHeartbeat();
    this.heartbeatIntervalMs = intervalMs;
    const beat = () => {
      const sequence = this.nextSequence();
      this.pendingHeartbeatSequences.add(sequence);
      if (this.pendingHeartbeatSequences.size > 100) {
        const oldest = this.pendingHeartbeatSequences.values().next().value;
        if (oldest !== undefined) this.pendingHeartbeatSequences.delete(oldest);
      }
      this.send({
        type: 'standby.heartbeat',
        standby_id: this.config.standbyId,
        epoch: this.config.epoch,
        sequence,
        sent_at: new Date().toISOString(),
      });
    };
    beat();
    this.heartbeatTimer = setInterval(beat, intervalMs);
    this.armHeartbeatWatchdog(intervalMs);
  }

  private armHeartbeatWatchdog(intervalMs = 5_000): void {
    if (this.heartbeatWatchdog) clearTimeout(this.heartbeatWatchdog);
    this.heartbeatWatchdog = setTimeout(
      () => {
        this.socket?.destroy();
      },
      Math.max(intervalMs * 3, 250),
    );
  }

  private lifecycle(event: LifecycleEvent): void {
    this.send(this.lifecycleMessage(event));
  }

  private lifecycleMessage(event: LifecycleEvent): StandbyMessage {
    return {
      type: 'standby.lifecycle',
      standby_id: this.config.standbyId,
      epoch: this.config.epoch,
      sequence: this.nextSequence(),
      event,
      provider: this.view.provider,
      status: this.view.status,
      activity: this.view.activity,
      occurred_at: new Date().toISOString(),
    };
  }

  private send(message: StandbyMessage): void {
    if (!this.socket || this.socket.destroyed) return;
    this.socket.write(encodeFrame(message));
  }

  private prepareInput(): void {
    const input = this.dependencies.input;
    this.enableRawInput();
    input.setEncoding?.('utf8');
    this.inputHandler = chunk => {
      const text = chunk.toString();
      if (text.includes('q') || text.includes('Q')) {
        this.detach();
      } else if (text.includes('\r') || text.includes('\n')) {
        this.requestTransfer();
      } else if (text.includes('\u0003')) {
        this.detach('signal');
      }
    };
    input.on('data', this.inputHandler);
    input.resume();
  }

  private restoreInput(): void {
    const input = this.dependencies.input;
    if (this.inputHandler) input.off('data', this.inputHandler);
    this.inputHandler = undefined;
    this.disableRawInput();
    input.pause();
  }

  private enableRawInput(): void {
    const input = this.dependencies.input;
    if (!('setRawMode' in input) || typeof input.setRawMode !== 'function') return;
    try {
      input.setRawMode(true);
      this.rawInputEnabled = true;
    } catch {
      // The input stream is a TTY but raw mode is unavailable (e.g. the pane
      // is not in the foreground process group). Stay line-buffered so the
      // placeholder pane still drives transfers; the gateway owns recovery.
      this.dependencies.renderer.message(
        'Running in detached input mode; press Enter to request transfer, q then Enter to detach.',
      );
    }
  }

  private disableRawInput(): void {
    if (!this.rawInputEnabled) return;
    const input = this.dependencies.input;
    if ('setRawMode' in input && typeof input.setRawMode === 'function') {
      try {
        input.setRawMode(false);
      } catch {
        // Best-effort restore; the process is shutting down either way.
      }
    }
    this.rawInputEnabled = false;
  }

  private nextSequence(): number {
    this.sequence += 1;
    return this.sequence;
  }

  private fail(message: string): void {
    this.finish({ reason: 'failed', message });
  }

  private finish(result: StandbyResult): void {
    if (!this.resolveRun) return;
    this.stopping = true;
    this.authenticated = false;
    this.clearTimers();
    this.restoreInput();
    this.socket?.destroy();
    this.socket = undefined;
    this.dependencies.renderer.render(this.view, 'detached');
    const resolve = this.resolveRun;
    this.resolveRun = undefined;
    resolve(result);
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.heartbeatWatchdog) clearTimeout(this.heartbeatWatchdog);
    this.heartbeatTimer = undefined;
    this.heartbeatWatchdog = undefined;
    this.pendingHeartbeatSequences.clear();
  }

  private clearTimers(): void {
    this.clearHeartbeat();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.releaseTimer) clearTimeout(this.releaseTimer);
    this.reconnectTimer = undefined;
    this.releaseTimer = undefined;
  }
}
