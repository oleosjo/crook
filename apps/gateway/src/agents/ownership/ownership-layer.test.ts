import { describe, expect, it } from 'vitest';
import { CrookDatabase } from '../../storage/database';
import type { AgentSession, ProviderEvent, ProviderResumeCursor, StopReason } from '../types';
import {
  type ManagedOwnershipSource,
  OwnershipCoordinator,
  type OwnershipCoordinatorDependencies,
} from './coordinator';
import { FakeHerdrTransferClient, FakeProcfs, putShellInForeground } from './fake-herdr';
import { SqliteOwnershipStore } from './store';

class TestSession implements AgentSession {
  readonly id = 'session-1';
  readonly stops: StopReason[] = [];

  async start(_emit: (event: ProviderEvent) => void): Promise<void> {}
  async hydrate(): Promise<void> {}
  async sendPrompt(): Promise<void> {}
  async answerInteraction(): Promise<void> {}
  async interrupt(): Promise<void> {}
  async stop(reason: StopReason): Promise<void> {
    this.stops.push(reason);
  }
  resumeCursor(): ProviderResumeCursor {
    return { version: 1, value: { offset: 9 } };
  }
}

class TestSource implements ManagedOwnershipSource {
  active: AgentSession | null = null;
  activationCount = 0;
  deactivationCount = 0;

  async activateSession(session: AgentSession): Promise<void> {
    this.activationCount += 1;
    this.active = session;
  }

  async deactivateSession(): Promise<void> {
    this.deactivationCount += 1;
    this.active = null;
  }
}

function setup() {
  const database = new CrookDatabase(':memory:', { epoch: 'test' });
  let nonce = 0;
  const store = new SqliteOwnershipStore(
    database,
    () => 100,
    () => `nonce-${++nonce}`,
  );
  store.createBinding({
    conversationId: 'conversation-1',
    provider: 'claude',
    providerInstanceId: 'default',
    continuationKey: 'claude-session',
    nativeSessionId: 'session-1',
    canonicalCwd: '/workspace',
    providerHome: '/home/test/.claude',
    owner: 'herdr',
    state: 'HERDR_OWNED',
    paneId: 'pane-1',
    terminalId: 'terminal-1',
  });
  const client = new FakeHerdrTransferClient();
  const nativeProcess = structuredClone(client.processInfo);
  const procfs = new FakeProcfs();
  procfs.starts.set(200, 'provider-start');
  procfs.starts.set(100, 'shell-start');
  const source = new TestSource();
  const session = new TestSession();
  let presence: Awaited<ReturnType<OwnershipCoordinatorDependencies['inspectOwnership']>> =
    'native';
  let readiness: Awaited<ReturnType<OwnershipCoordinatorDependencies['readiness']>> = {
    status: 'idle',
    pendingInteractions: 0,
  };
  let captureError: Error | null = null;
  let resumeProviderError: Error | null = null;
  let resumeNativeError: Error | null = null;
  let waitForStandby: (() => Promise<{ standbyId: string }>) | null = null;
  const order: string[] = [];

  const dependencies: OwnershipCoordinatorDependencies = {
    store,
    source: () => source,
    readiness: async () => readiness,
    resumeProvider: async () => {
      order.push('provider.resume');
      if (resumeProviderError) throw resumeProviderError;
      return session;
    },
    captureProviderState: async () => {
      if (captureError) throw captureError;
      return {
        nativeSessionId: 'session-1',
        cursor: session.resumeCursor(),
        runtimeFence: { pid: 700 },
      };
    },
    standbyLaunch: () => {
      order.push('standby.launch');
      return { executable: 'crook-standby', argv: ['--epoch', '1'] };
    },
    waitForStandby: async () => {
      order.push('standby.heartbeat');
      return waitForStandby ? waitForStandby() : { standbyId: 'standby-1' };
    },
    // The return always lands in a fresh pane, so the double reports one — and the binding is
    // expected to follow it.
    resumeNative: async () => {
      order.push('native.resume');
      if (resumeNativeError) throw resumeNativeError;
      client.processInfo = structuredClone(nativeProcess);
      return { paneId: 'pane-2', terminalId: 'terminal-2', nativeSessionId: 'session-1' };
    },
    waitForNative: async (_binding, _authorization, relaunch) => ({
      paneId: relaunch.paneId,
      terminalId: relaunch.terminalId,
      nativeSessionId: relaunch.nativeSessionId,
      runtimeFence: { pid: 200, start: 'provider-start' },
    }),
    inspectOwnership: async () => presence,
    runtimeFence: () => ({ pid: 700, start: 'crook-start' }),
    stopOptions: { pollsPerAttempt: 1, shellSettlePolls: 1, sleep: async () => {} },
  };
  const coordinator = new OwnershipCoordinator(client, store, store, procfs, dependencies);
  client.beforeRequest = method => {
    if (method === 'pane.send_keys') putShellInForeground(client);
  };
  return {
    database,
    store,
    client,
    source,
    session,
    coordinator,
    order,
    setPresence(value: typeof presence) {
      presence = value;
    },
    setReadiness(value: typeof readiness) {
      readiness = value;
    },
    failCapture(error: Error) {
      captureError = error;
    },
    failProvider(error: Error) {
      resumeProviderError = error;
    },
    failNative(error: Error) {
      resumeNativeError = error;
    },
    blockStandby(callback: () => Promise<{ standbyId: string }>) {
      waitForStandby = callback;
    },
    /** A native CLI that outlasts the stop sequence: the shell never reaches the foreground. */
    refuseStop() {
      client.beforeRequest = null;
    },
  };
}

describe('durable ownership coordination', () => {
  it('transfers Herdr to Crook and back with one persisted state per external step', async () => {
    const test = setup();
    const toCrook = await test.coordinator.transferToCrook('conversation-1');
    expect(toCrook).toMatchObject({ ok: true, value: { owner: 'crook', state: 'CROOK_OWNED' } });
    expect(test.source.activationCount).toBe(1);
    expect(test.order.indexOf('standby.heartbeat')).toBeLessThan(
      test.order.indexOf('provider.resume'),
    );
    expect(test.store.snapshot('conversation-1')).toMatchObject({
      binding: { standbyId: 'standby-1', nativeSessionId: 'session-1' },
      ownership: { runtimeFence: { pid: 700, start: 'crook-start' } },
    });
    expect(test.store.handoffLog('conversation-1').map(entry => entry.toState)).toEqual(
      expect.arrayContaining([
        'ACQUIRING',
        'HERDR_DRAINING',
        'STANDBY_STARTING',
        'CROOK_STARTING',
        'CROOK_OWNED',
      ]),
    );

    const toHerdr = await test.coordinator.transferToHerdr('conversation-1');
    expect(toHerdr).toMatchObject({ ok: true, value: { owner: 'herdr', state: 'HERDR_OWNED' } });
    expect(test.source.deactivationCount).toBe(1);
    expect(test.order.at(-1)).toBe('native.resume');
    expect(test.store.get('conversation-1')).toMatchObject({
      runtimeFence: null,
      // The return lands in a fresh pane, and the binding is expected to follow it there rather
      // than keep pointing at the standby pane that has just been closed.
      paneId: 'pane-2',
      terminalId: 'terminal-2',
    });
    test.database.close();
  });

  it('rejects pending interactions without acquiring an epoch', async () => {
    const test = setup();
    test.setReadiness({ status: 'idle', pendingInteractions: 1 });
    await expect(test.coordinator.transferToCrook('conversation-1')).resolves.toMatchObject({
      ok: false,
      diagnostic: { code: 'pending_interaction' },
    });
    expect(test.store.get('conversation-1')).toMatchObject({
      state: 'HERDR_OWNED',
      ownershipEpoch: 0,
    });
    test.database.close();
  });

  // Reaching for the phone while the desktop grinds through a long turn is the case this exists
  // for, and it used to be the one case that was refused.
  it('acquires a working agent, which the handoff stops on its way through', async () => {
    const test = setup();
    test.setReadiness({ status: 'working', pendingInteractions: 0 });
    await expect(test.coordinator.transferToCrook('conversation-1')).resolves.toMatchObject({
      ok: true,
      value: { owner: 'crook', state: 'CROOK_OWNED' },
    });
    test.database.close();
  });

  it('returns a broken conversation to Herdr with no readiness gate and no provider capture', async () => {
    const test = setup();
    await expect(test.coordinator.transferToCrook('conversation-1')).resolves.toMatchObject({
      ok: true,
    });
    // What an errored, prompt-holding conversation looks like: nothing about it is transferable by
    // the rule that guards acquisition, and its dead session can no longer say where it got to.
    test.setReadiness({ status: 'unknown', pendingInteractions: 1 });
    test.failCapture(new Error('conversation is read-only without a Crook runtime'));
    await expect(test.coordinator.transferToHerdr('conversation-1')).resolves.toMatchObject({
      ok: true,
      value: { owner: 'herdr', state: 'HERDR_OWNED' },
    });
    expect(test.source.deactivationCount).toBe(1);
    expect(test.store.snapshot('conversation-1')).toMatchObject({
      binding: { nativeSessionId: 'session-1' },
    });
    test.database.close();
  });

  it('rejects a duplicate request while the first transfer is in progress', async () => {
    const test = setup();
    let release: (() => void) | undefined;
    test.blockStandby(
      () =>
        new Promise(resolve => {
          release = () => resolve({ standbyId: 'standby-1' });
        }),
    );
    const first = test.coordinator.transferToCrook('conversation-1');
    await expect.poll(() => test.store.get('conversation-1')?.state).toBe('STANDBY_STARTING');
    await expect(test.coordinator.transferToCrook('conversation-1')).resolves.toMatchObject({
      ok: false,
      diagnostic: { code: 'conflict' },
    });
    release?.();
    await expect(first).resolves.toMatchObject({ ok: true });
    test.database.close();
  });

  // A CLI that will not quit has not been lost. It is still in its pane, still running the process
  // Crook fenced, and still driveable from the rig — so the takeover is refused and the
  // conversation goes back where it was, rather than into a recovery it does not need.
  it('refuses a takeover the native CLI outlasts, leaving it under Herdr', async () => {
    const test = setup();
    test.refuseStop();
    const result = await test.coordinator.transferToCrook('conversation-1');
    expect(result).toMatchObject({
      ok: false,
      disposition: 'rejected',
      diagnostic: { code: 'process_changed' },
    });
    expect(test.store.get('conversation-1')).toMatchObject({
      owner: 'herdr',
      state: 'HERDR_OWNED',
    });
    // Nothing died, so nothing is relaunched: a second CLI on the session is the one outcome worse
    // than a refused transfer.
    expect(test.order).not.toContain('native.resume');
    test.database.close();
  });

  it('restores native ownership when Crook provider startup fails', async () => {
    const test = setup();
    test.failProvider(new Error('provider preflight failed'));
    const result = await test.coordinator.transferToCrook('conversation-1');
    expect(result).toMatchObject({ ok: false, disposition: 'rejected' });
    expect(test.store.get('conversation-1')).toMatchObject({
      owner: 'herdr',
      state: 'HERDR_OWNED',
    });
    test.database.close();
  });

  it('enters recovery when provider startup and native rollback are both ambiguous', async () => {
    const test = setup();
    test.failProvider(new Error('provider preflight failed'));
    test.failNative(new Error('standby disconnected'));
    const result = await test.coordinator.transferToCrook('conversation-1');
    expect(result).toMatchObject({ ok: false, disposition: 'recovery_required' });
    expect(test.store.get('conversation-1')).toMatchObject({ state: 'RECOVERY_REQUIRED' });
    test.database.close();
  });

  it('classifies restart rollback, orphan, and split brain conservatively', async () => {
    const rollback = setup();
    const initial = rollback.store.get('conversation-1');
    if (!initial) throw new Error('missing initial ownership');
    rollback.store.beginTransfer({
      conversationId: 'conversation-1',
      expectedOwner: initial.owner,
      expectedState: initial.state,
      expectedEpoch: initial.ownershipEpoch,
      expectedLeaseNonce: initial.leaseNonce,
      nextState: 'ACQUIRING',
      targetOwner: 'crook',
    });
    rollback.setPresence('native');
    await rollback.coordinator.reconcile('conversation-1');
    expect(rollback.store.get('conversation-1')?.state).toBe('HERDR_OWNED');
    rollback.database.close();

    const orphan = setup();
    orphan.setPresence('missing');
    await orphan.coordinator.reconcile('conversation-1');
    expect(orphan.store.get('conversation-1')?.state).toBe('ORPHANED_PANE');
    orphan.database.close();

    const split = setup();
    await split.coordinator.transferToCrook('conversation-1');
    split.setPresence('native_and_crook');
    await split.coordinator.reconcile('conversation-1');
    expect(split.store.get('conversation-1')?.state).toBe('SPLIT_BRAIN_DETECTED');
    split.database.close();
  });
});
