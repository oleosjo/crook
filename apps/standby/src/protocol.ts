export const STANDBY_PROTOCOL_VERSION = 1;
export const MAX_FRAME_BYTES = 1024 * 1024;

export type Provider = 'claude' | 'opencode';
export type AgentStatus = 'idle' | 'working' | 'blocked' | 'done' | 'unknown';
export type ConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'detached';

export interface StandbyView {
  provider: Provider;
  status: AgentStatus;
  activity: string | null;
  updated_at: string;
  /**
   * What the conversation is and where it runs, so the placeholder can name the agent whose pane
   * this used to be. Both are nullable and both tolerate absence on the wire: a standby built
   * against this field can still read a status frame from a gateway that predates it.
   */
  title: string | null;
  cwd: string | null;
}

interface StandbyIdentity {
  standby_id: string;
  epoch: string;
}

export interface StandbyHello extends StandbyIdentity {
  type: 'standby.hello';
  protocol: typeof STANDBY_PROTOCOL_VERSION;
  capability: string;
}

export interface StandbyHeartbeat extends StandbyIdentity {
  type: 'standby.heartbeat';
  sequence: number;
  sent_at: string;
}

export type LifecycleEvent = 'attached' | 'status' | 'transfer_requested' | 'detaching';

export interface StandbyLifecycle extends StandbyIdentity {
  type: 'standby.lifecycle';
  sequence: number;
  event: LifecycleEvent;
  provider: Provider;
  status: AgentStatus;
  activity: string | null;
  occurred_at: string;
}

export interface StandbyTransferRequest extends StandbyIdentity {
  type: 'standby.transfer_request';
  request_id: string;
}

export interface StandbyRelease extends StandbyIdentity {
  type: 'standby.release';
  sequence: number;
  reason: 'detach' | 'signal';
}

export type StandbyMessage =
  | StandbyHello
  | StandbyHeartbeat
  | StandbyLifecycle
  | StandbyTransferRequest
  | StandbyRelease;

export interface GatewayWelcome extends StandbyIdentity {
  type: 'gateway.welcome';
  protocol: typeof STANDBY_PROTOCOL_VERSION;
  heartbeat_interval_ms: number;
  view: StandbyView;
}

export interface GatewayStatus extends StandbyIdentity {
  type: 'gateway.status';
  view: StandbyView;
}

export interface GatewayHeartbeat extends StandbyIdentity {
  type: 'gateway.heartbeat';
  sequence: number;
}

export interface GatewayReleased extends StandbyIdentity {
  type: 'gateway.released';
  reason: 'detach' | 'signal';
}

export interface GatewayReject {
  type: 'gateway.reject';
  code: 'authentication_failed' | 'stale_epoch' | 'standby_replaced' | 'protocol_error';
  message: string;
  standby_id?: string | undefined;
  epoch?: string | undefined;
}

export type GatewayMessage =
  | GatewayWelcome
  | GatewayStatus
  | GatewayHeartbeat
  | GatewayReleased
  | GatewayReject;

export class ProtocolError extends Error {}

export class FrameDecoder {
  private buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);

  push(chunk: Buffer): unknown[] {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const messages: unknown[] = [];
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32BE(0);
      if (length === 0 || length > MAX_FRAME_BYTES) {
        throw new ProtocolError(`Invalid frame length: ${length}`);
      }
      if (this.buffer.length < length + 4) break;
      const payload = this.buffer.subarray(4, length + 4);
      this.buffer = this.buffer.subarray(length + 4);
      try {
        messages.push(JSON.parse(payload.toString('utf8')));
      } catch {
        throw new ProtocolError('Frame payload is not valid JSON');
      }
    }
    return messages;
  }
}

export function encodeFrame(message: StandbyMessage | GatewayMessage): Buffer {
  const payload = Buffer.from(JSON.stringify(message), 'utf8');
  if (payload.length === 0 || payload.length > MAX_FRAME_BYTES) {
    throw new ProtocolError(`Invalid frame length: ${payload.length}`);
  }
  const frame = Buffer.allocUnsafe(payload.length + 4);
  frame.writeUInt32BE(payload.length, 0);
  payload.copy(frame, 4);
  return frame;
}

export function parseGatewayMessage(input: unknown): GatewayMessage {
  const value = object(input);
  const type = string(value, 'type');
  if (type === 'gateway.reject') {
    const code = string(value, 'code');
    if (
      !['authentication_failed', 'stale_epoch', 'standby_replaced', 'protocol_error'].includes(code)
    ) {
      throw new ProtocolError(`Unknown gateway rejection code: ${code}`);
    }
    return {
      type,
      code: code as GatewayReject['code'],
      message: string(value, 'message'),
      ...optionalIdentity(value),
    };
  }

  const identity = requiredIdentity(value);
  switch (type) {
    case 'gateway.welcome': {
      const protocol = integer(value, 'protocol');
      if (protocol !== STANDBY_PROTOCOL_VERSION) {
        throw new ProtocolError(`Unsupported standby protocol: ${protocol}`);
      }
      const heartbeatInterval = integer(value, 'heartbeat_interval_ms');
      if (heartbeatInterval < 10 || heartbeatInterval > 300_000) {
        throw new ProtocolError('heartbeat_interval_ms is out of range');
      }
      return {
        type,
        ...identity,
        protocol,
        heartbeat_interval_ms: heartbeatInterval,
        view: parseView(value.view),
      };
    }
    case 'gateway.status':
      return { type, ...identity, view: parseView(value.view) };
    case 'gateway.heartbeat':
      return { type, ...identity, sequence: nonNegativeInteger(value, 'sequence') };
    case 'gateway.released': {
      const reason = string(value, 'reason');
      if (!['detach', 'signal'].includes(reason)) {
        throw new ProtocolError(`Unknown release reason: ${reason}`);
      }
      return { type, ...identity, reason: reason as GatewayReleased['reason'] };
    }
    default:
      throw new ProtocolError(`Unknown gateway message type: ${type}`);
  }
}

function parseView(input: unknown): StandbyView {
  const value = object(input);
  const provider = string(value, 'provider');
  const status = string(value, 'status');
  if (!['claude', 'opencode'].includes(provider)) {
    throw new ProtocolError(`Unknown provider: ${provider}`);
  }
  if (!['idle', 'working', 'blocked', 'done', 'unknown'].includes(status)) {
    throw new ProtocolError(`Unknown agent status: ${status}`);
  }
  const activityValue = value.activity;
  if (activityValue !== null && typeof activityValue !== 'string') {
    throw new ProtocolError('activity must be a string or null');
  }
  return {
    provider: provider as Provider,
    status: status as AgentStatus,
    activity: activityValue,
    updated_at: nonEmptyString(value, 'updated_at'),
    title: nullableString(value, 'title'),
    cwd: nullableString(value, 'cwd'),
  };
}

function requiredIdentity(value: Record<string, unknown>): StandbyIdentity {
  return {
    standby_id: nonEmptyString(value, 'standby_id'),
    epoch: nonEmptyString(value, 'epoch'),
  };
}

function optionalIdentity(value: Record<string, unknown>): Partial<StandbyIdentity> {
  const standbyId = optionalString(value, 'standby_id');
  const epoch = optionalString(value, 'epoch');
  return {
    ...(standbyId === undefined ? {} : { standby_id: standbyId }),
    ...(epoch === undefined ? {} : { epoch }),
  };
}

function object(input: unknown): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new ProtocolError('Protocol message must be an object');
  }
  return input as Record<string, unknown>;
}

function string(value: Record<string, unknown> | readonly unknown[], key: string | number): string {
  const result = value[key as never];
  if (typeof result !== 'string') throw new ProtocolError(`${String(key)} must be a string`);
  return result;
}

function nonEmptyString(
  value: Record<string, unknown> | readonly unknown[],
  key: string | number,
): string {
  const result = string(value, key);
  if (result.length === 0) throw new ProtocolError(`${String(key)} must not be empty`);
  return result;
}

/** Absent and explicitly null both mean "not known", so neither is worth failing a frame over. */
function nullableString(value: Record<string, unknown>, key: string): string | null {
  const result = value[key];
  if (result === undefined || result === null) return null;
  if (typeof result !== 'string') throw new ProtocolError(`${key} must be a string or null`);
  return result;
}

function optionalString(value: Record<string, unknown>, key: string): string | undefined {
  const result = value[key];
  if (result === undefined) return undefined;
  if (typeof result !== 'string') throw new ProtocolError(`${key} must be a string`);
  return result;
}

function integer(value: Record<string, unknown>, key: string): number {
  const result = value[key];
  if (!Number.isSafeInteger(result)) throw new ProtocolError(`${key} must be a safe integer`);
  return result as number;
}

function nonNegativeInteger(value: Record<string, unknown>, key: string): number {
  const result = integer(value, key);
  if (result < 0) throw new ProtocolError(`${key} must not be negative`);
  return result;
}
