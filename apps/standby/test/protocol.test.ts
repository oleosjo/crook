import { describe, expect, it } from 'vitest';
import { parseArgs } from '../src/cli.js';
import { encodeFrame, FrameDecoder, ProtocolError, parseGatewayMessage } from '../src/protocol.js';

describe('standby protocol', () => {
  it('decodes fragmented and coalesced length-prefixed JSON frames', () => {
    const first = encodeFrame({
      type: 'gateway.heartbeat',
      standby_id: 'standby-1',
      epoch: 'epoch-1',
      sequence: 1,
    });
    const second = encodeFrame({
      type: 'gateway.heartbeat',
      standby_id: 'standby-1',
      epoch: 'epoch-1',
      sequence: 2,
    });
    const decoder = new FrameDecoder();

    expect(decoder.push(first.subarray(0, 3))).toEqual([]);
    expect(decoder.push(Buffer.concat([first.subarray(3), second]))).toEqual([
      expect.objectContaining({ sequence: 1 }),
      expect.objectContaining({ sequence: 2 }),
    ]);
  });

  it('rejects the retired transfer grant a stale gateway could still send', () => {
    expect(() =>
      parseGatewayMessage({
        type: 'gateway.transfer_grant',
        standby_id: 'standby-1',
        epoch: 'epoch-1',
        request_id: 'request-1',
        grant_id: 'grant-1',
        grant_capability: 'one-use',
        executable: '/usr/bin/provider',
        argv: [],
      }),
    ).toThrow(ProtocolError);
    expect(() =>
      parseGatewayMessage({
        type: 'gateway.released',
        standby_id: 'standby-1',
        epoch: 'epoch-1',
        reason: 'transfer',
      }),
    ).toThrow(ProtocolError);
  });

  it('reads a status view from a gateway that predates its identifying fields', () => {
    expect(
      parseGatewayMessage({
        type: 'gateway.status',
        standby_id: 'standby-1',
        epoch: 'epoch-1',
        view: {
          provider: 'claude',
          status: 'working',
          activity: 'Refactoring authentication',
          updated_at: new Date(0).toISOString(),
        },
      }),
    ).toMatchObject({ view: { title: null, cwd: null } });
  });

  it('has no browser-token argument surface', () => {
    expect(() =>
      parseArgs([
        '--socket',
        '/tmp/crook.sock',
        '--capability',
        'handoff',
        '--standby-id',
        'standby-1',
        '--epoch',
        'epoch-1',
        '--provider',
        'claude',
        '--browser-token',
        'must-not-be-accepted',
      ]),
    ).toThrow('Unknown argument: --browser-token');
  });
});
