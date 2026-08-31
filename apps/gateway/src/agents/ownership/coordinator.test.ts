import { describe, expect, it } from 'vitest';
import { CrookDatabase } from '../../storage/database';
import { HerdrPaneCreationService } from '../pane-creation';
import type { AgentSession, ProviderResumeCursor } from '../types';
import {
  OwnershipCoordinator,
  type OwnershipCoordinatorDependencies,
  type RecoveryRecorder,
  shellQuote,
} from './coordinator';
import {
  FakeHerdrPaneClient,
  FakeHerdrTransferClient,
  FakeLeaseAuthorizer,
  FakeProcfs,
  fakeAuthorization,
  providerProcessInfo,
  putShellInForeground,
  shellOnlyProcessInfo,
} from './fake-herdr';
import type { HandoffDiagnostic } from './process-fence';
import { captureNativeProcessFence } from './process-fence';
import { type OwnershipLease, SqliteOwnershipStore } from './store';

class FakeRecoveryRecorder implements RecoveryRecorder {
  readonly entries: Array<{ authorization: OwnershipLease; diagnostic: HandoffDiagnostic }> = [];

  async enterRecovery(authorization: OwnershipLease, diagnostic: HandoffDiagnostic): Promise<void> {
    this.entries.push({ authorization, diagnostic });
  }
}

async function setup() {
  const client = new FakeHerdrTransferClient();
  const authorizer = new FakeLeaseAuthorizer();
  const procfs = new FakeProcfs();
  procfs.starts.set(200, 'provider-start');
  procfs.starts.set(100, 'shell-start');
  const recovery = new FakeRecoveryRecorder();
  const authorization = fakeAuthorization();
  const captured = await captureNativeProcessFence({
    client,
    authorizer,
    authorization,
    provider: 'claude',
    nativeSessionId: 'session-1',
    cwd: '/workspace',
    procfs,
  });
  if (!captured.ok) throw new Error('fixture capture failed');
  return {
    client,
    authorizer,
    procfs,
    recovery,
    authorization,
    fence: captured.value,
    coordinator: new OwnershipCoordinator(client, authorizer, recovery, procfs),
  };
}

describe('ownership coordinator safety primitives', () => {
  it('stops the exact native process before returning a shell fence', async () => {
    const state = await setup();
    state.client.beforeRequest = method => {
      if (method === 'pane.send_keys') putShellInForeground(state.client);
    };

    const result = await state.coordinator.stopNativeCli(state.fence, {
      pollsPerAttempt: 1,
      sleep: async () => {},
    });

    expect(result).toMatchObject({
      ok: true,
      value: { shellPid: 100, shellStartTime: 'shell-start', terminalId: 'terminal-1' },
    });
    expect(state.client.count('pane.send_keys')).toBe(1);
    expect(state.recovery.entries).toEqual([]);
  });

  it('waits for the shell after the provider process exits', async () => {
    const state = await setup();
    let processChecksAfterStop = 0;
    state.client.beforeRequest = method => {
      if (method === 'pane.send_keys') {
        state.client.processInfo.foreground_process_group_id = null;
        state.client.processInfo.foreground_processes = [];
      }
      if (method === 'pane.process_info' && state.client.count('pane.send_keys') > 0) {
        processChecksAfterStop += 1;
        if (processChecksAfterStop === 2) putShellInForeground(state.client);
      }
    };

    const result = await state.coordinator.stopNativeCli(state.fence, {
      pollsPerAttempt: 2,
      sleep: async () => {},
    });

    expect(result).toMatchObject({ ok: true, value: { shellPid: 100 } });
    expect(state.client.count('pane.send_keys')).toBe(1);
  });

  it('treats a pid Herdr still lists but procfs has lost as the exit it is', async () => {
    // Herdr refreshes its process table on its own schedule, so it goes on reporting the provider
    // for a moment after the stop actually worked. Reading that lag as an identity failure turned a
    // successful stop into a failed transfer, and left the user with the agent killed, the pane at
    // a bare shell, and the conversation in recovery.
    const state = await setup();
    let processChecksAfterStop = 0;
    state.client.beforeRequest = method => {
      if (method === 'pane.send_keys') state.procfs.starts.delete(200);
      if (method === 'pane.process_info' && state.client.count('pane.send_keys') > 0) {
        processChecksAfterStop += 1;
        // Herdr keeps listing the dead pid for three polls, then catches up.
        if (processChecksAfterStop === 4) putShellInForeground(state.client);
      }
    };

    const result = await state.coordinator.stopNativeCli(state.fence, {
      pollsPerAttempt: 1,
      shellSettlePolls: 10,
      sleep: async () => {},
    });

    expect(result).toMatchObject({ ok: true, value: { shellPid: 100 } });
    expect(state.client.count('pane.send_keys')).toBe(1);
    expect(state.recovery.entries).toEqual([]);
  });

  it('gives the shell its own settle budget instead of the remains of the stop attempt', async () => {
    const state = await setup();
    let processChecksAfterStop = 0;
    state.client.beforeRequest = method => {
      if (method === 'pane.send_keys') {
        state.client.processInfo.foreground_process_group_id = null;
        state.client.processInfo.foreground_processes = [];
      }
      if (method === 'pane.process_info' && state.client.count('pane.send_keys') > 0) {
        processChecksAfterStop += 1;
        // Later than any single stop attempt would have waited.
        if (processChecksAfterStop === 6) putShellInForeground(state.client);
      }
    };

    const result = await state.coordinator.stopNativeCli(state.fence, {
      pollsPerAttempt: 1,
      shellSettlePolls: 10,
      sleep: async () => {},
    });

    expect(result).toMatchObject({ ok: true, value: { shellPid: 100 } });
  });

  it('still gives up as shell_ambiguous when the shell never comes back', async () => {
    const state = await setup();
    state.client.beforeRequest = method => {
      if (method === 'pane.send_keys') {
        state.client.processInfo.foreground_process_group_id = null;
        state.client.processInfo.foreground_processes = [];
      }
    };

    const result = await state.coordinator.stopNativeCli(state.fence, {
      pollsPerAttempt: 1,
      shellSettlePolls: 3,
      sleep: async () => {},
    });

    expect(result).toMatchObject({ ok: false, diagnostic: { code: 'shell_ambiguous' } });
  });

  it('revalidates immediately and sends no keys after pane movement or PID reuse', async () => {
    const moved = await setup();
    moved.client.pane.terminal_id = 'terminal-after-restore';
    const movedResult = await moved.coordinator.stopNativeCli(moved.fence, { pollsPerAttempt: 1 });
    const reused = await setup();
    reused.procfs.starts.set(200, 'reused-pid');
    const reusedResult = await reused.coordinator.stopNativeCli(reused.fence, {
      pollsPerAttempt: 1,
    });

    expect(movedResult).toMatchObject({ ok: false, diagnostic: { code: 'terminal_replaced' } });
    expect(reusedResult).toMatchObject({ ok: false, diagnostic: { code: 'pid_reused' } });
    expect(moved.client.count('pane.send_keys')).toBe(0);
    expect(reused.client.count('pane.send_keys')).toBe(0);
    expect(moved.recovery.entries).toHaveLength(1);
    expect(reused.recovery.entries).toHaveLength(1);
  });

  it('records a lease change during capture before any mutation', async () => {
    const state = await setup();
    state.authorizer.results.push(true, false);

    const result = await state.coordinator.captureNativeProcess({
      authorization: state.authorization,
      provider: 'claude',
      nativeSessionId: 'session-1',
      cwd: '/workspace',
    });

    expect(result).toMatchObject({ ok: false, diagnostic: { code: 'lease_stale' } });
    expect(state.client.count('pane.send_keys')).toBe(0);
    expect(state.recovery.entries).toHaveLength(1);
  });

  it('dismisses an open prompt before pressing the CLI exit sequence', async () => {
    // A permission dialog or question owns the CLI's keyboard and swallows Ctrl+C, so the exit
    // burst never reaches the input box it needs. Escape closes the prompt first.
    const state = await setup();
    state.client.beforeRequest = method => {
      // The dismissal is not what makes the CLI quit, so the shell only appears after the burst
      // that follows it.
      if (method === 'pane.send_keys' && state.client.count('pane.send_keys') >= 1) {
        putShellInForeground(state.client);
      }
    };

    const result = await state.coordinator.stopNativeCli(state.fence, {
      pollsPerAttempt: 2,
      sleep: async () => {},
    });

    expect(result).toMatchObject({ ok: true, value: { shellPid: 100 } });
    expect(
      state.client.calls
        .filter(call => call.method === 'pane.send_keys')
        .map(call => (call.params as { keys: string[] }).keys),
    ).toEqual([['escape'], ['ctrl+c', 'ctrl+c']]);
  });

  it('rejects a bounded stop sequence that never lands, without demanding recovery', async () => {
    // The fence is revalidated before every burst, so a CLI that outlasts the sequence is a CLI
    // still running under Herdr — refused, not lost.
    const state = await setup();
    const result = await state.coordinator.stopNativeCli(state.fence, {
      pollsPerAttempt: 2,
      sleep: async () => {},
    });

    expect(result).toMatchObject({
      ok: false,
      disposition: 'rejected',
      diagnostic: { code: 'process_changed' },
    });
    expect(state.client.count('pane.send_keys')).toBe(3);
    expect(state.recovery.entries).toEqual([]);
  });

  it('records terminal mutation failure without retrying blindly', async () => {
    const state = await setup();
    state.client.beforeRequest = method => {
      if (method === 'pane.send_keys') throw new Error('Herdr disconnected');
    };

    const result = await state.coordinator.stopNativeCli(state.fence, { pollsPerAttempt: 1 });

    expect(result).toMatchObject({ ok: false, diagnostic: { code: 'mutation_failed' } });
    expect(state.recovery.entries).toHaveLength(1);
  });

  it('freezes on a restore race after stop keys', async () => {
    const state = await setup();
    state.client.beforeRequest = method => {
      if (method !== 'pane.send_keys') return;
      const process = state.client.processInfo.foreground_processes?.[0];
      if (process) state.client.processInfo.foreground_processes = [{ ...process, pid: 300 }];
    };

    const result = await state.coordinator.stopNativeCli(state.fence, { pollsPerAttempt: 1 });

    expect(result).toMatchObject({ ok: false, diagnostic: { code: 'split_brain_detected' } });
    expect(state.recovery.entries).toHaveLength(1);
    expect(state.client.count('pane.send_keys')).toBe(1);
  });

  it('records split-brain recovery while Crook owns the conversation', async () => {
    const state = await setup();
    const result = await state.coordinator.checkForSplitBrain(
      fakeAuthorization('CROOK_OWNED'),
      'claude',
    );

    expect(result).toMatchObject({ ok: false, diagnostic: { code: 'split_brain_detected' } });
    expect(state.recovery.entries).toHaveLength(1);
  });

  it('launches standby with strict shell escaping only after shell revalidation', async () => {
    const state = await setup();
    putShellInForeground(state.client);
    const shell = {
      paneId: 'pane-1',
      terminalId: 'terminal-1',
      shellPid: 100,
      shellStartTime: 'shell-start',
      tty: '/dev/pts/1',
    };
    const result = await state.coordinator.launchStandby(
      { ...state.authorization, expectedState: 'STANDBY_STARTING' },
      shell,
      { executable: '/opt/crook standby', argv: ['--capability', "one'use"] },
    );

    expect(result).toMatchObject({ ok: true });
    expect(state.client.calls.find(call => call.method === 'pane.send_input')?.params).toEqual({
      pane_id: 'pane-1',
      text: "'/opt/crook standby' '--capability' 'one'\"'\"'use'",
      keys: ['Enter'],
    });
    expect(shellQuote('')).toBe("''");
  });

  it('rejects a reused shell PID before standby input', async () => {
    const state = await setup();
    putShellInForeground(state.client);
    state.procfs.starts.set(100, 'reused-shell');
    const result = await state.coordinator.launchStandby(
      { ...state.authorization, expectedState: 'STANDBY_STARTING' },
      {
        paneId: 'pane-1',
        terminalId: 'terminal-1',
        shellPid: 100,
        shellStartTime: 'shell-start',
        tty: '/dev/pts/1',
      },
      { executable: 'crook-standby', argv: [] },
    );

    expect(result).toMatchObject({ ok: false, diagnostic: { code: 'pid_reused' } });
    expect(state.client.count('pane.send_input')).toBe(0);
  });

  it('guards standby report and release with the exact lease capability', async () => {
    const state = await setup();
    const authorization = { ...state.authorization, expectedState: 'STANDBY_STARTING' as const };
    const reported = await state.coordinator.reportStandby({
      authorization,
      source: 'crook:standby',
      agent: 'claude',
      state: 'working',
      sessionId: 'session-1',
      message: 'Controlled by Crook',
      seq: 5,
    });
    const released = await state.coordinator.releaseStandby({
      authorization,
      source: 'crook:standby',
      agent: 'claude',
      seq: 6,
    });
    state.authorizer.authorized = false;
    const stale = await state.coordinator.releaseStandby({
      authorization,
      source: 'crook:standby',
      agent: 'claude',
      seq: 7,
    });

    expect(reported).toMatchObject({ ok: true });
    expect(released).toMatchObject({ ok: true });
    expect(stale).toMatchObject({ ok: false, diagnostic: { code: 'lease_stale' } });
    expect(state.client.count('pane.report_agent')).toBe(1);
    expect(state.client.count('pane.release_agent')).toBe(1);
  });

  it('keeps ownership when the pane a standby report targets is gone', async () => {
    const state = await setup();
    state.client.beforeRequest = method => {
      if (method === 'pane.report_agent') throw new Error('pane w1:p49 not found');
    };

    const reported = await state.coordinator.reportStandby({
      authorization: state.authorization,
      source: 'crook:standby',
      agent: 'claude',
      state: 'working',
      sessionId: 'session-1',
      message: 'Controlled by Crook',
      seq: 5,
    });

    // The report only paints Herdr's view of the pane. Crook runs the provider itself, so a pane
    // that disappeared underneath standby must not take a working conversation down with it.
    expect(reported).toMatchObject({ ok: false, disposition: 'rejected' });
    expect(state.recovery.entries).toEqual([]);
  });
});

/**
 * A Crook-owned conversation on the point of being handed back, wired to the real pane-creation
 * service so the return is exercised the way the runtime composes it: create a pane, type the
 * command into it, close the standby pane, and confirm the CLI from the pane's own argv.
 */
function returnSetup(input: {
  /** How many polls the created pane answers with only its shell before the CLI appears. */
  afterPolls?: number;
  /** When true the CLI never appears at all and the pane stays at its shell. */
  neverStarts?: boolean;
}) {
  const database = new CrookDatabase(':memory:', { epoch: 'test' });
  const store = new SqliteOwnershipStore(database, () => 100);
  store.createBinding({
    conversationId: 'conversation-1',
    provider: 'claude',
    providerInstanceId: 'default',
    continuationKey: 'claude-session',
    nativeSessionId: 'session-1',
    canonicalCwd: '/workspace',
    providerHome: '/home/test/.claude',
    owner: 'crook',
    state: 'CROOK_OWNED',
    paneId: 'pane-1',
    terminalId: 'terminal-1',
    standbyId: 'standby-1',
    standbyCapability: 'capability-1',
  });
  const client = new FakeHerdrTransferClient();
  const panes = new FakeHerdrPaneClient(client);
  const paneCreation = new HerdrPaneCreationService(panes);
  const createdPaneId = 'pane-created-1';
  client.setProcessInfo(
    createdPaneId,
    input.neverStarts
      ? shellOnlyProcessInfo(createdPaneId)
      : providerProcessInfo(createdPaneId, 'claude', 'session-1'),
    input.neverStarts ? 0 : (input.afterPolls ?? 0),
  );

  const dependencies: OwnershipCoordinatorDependencies = {
    store,
    source: () => ({
      activateSession: async () => {},
      deactivateSession: async () => {},
    }),
    readiness: async () => ({ status: 'idle', pendingInteractions: 0 }),
    resumeProvider: async () => ({}) as AgentSession,
    captureProviderState: async () => ({
      nativeSessionId: 'session-1',
      cursor: { version: 1, value: { offset: 9 } } satisfies ProviderResumeCursor,
    }),
    standbyLaunch: () => ({ executable: 'crook-standby', argv: [] }),
    waitForStandby: async () => ({ standbyId: 'standby-1' }),
    resumeNative: async (binding, authorization) => {
      const pane = await paneCreation.create({ cwd: binding.canonicalCwd, title: 'Claude' });
      await paneCreation.launch(pane.paneId, `claude --resume ${binding.nativeSessionId}`);
      if (authorization.paneId) await paneCreation.close(authorization.paneId);
      return {
        paneId: pane.paneId,
        terminalId: pane.terminalId,
        nativeSessionId: binding.nativeSessionId,
      };
    },
    waitForNative: async (binding, _authorization, relaunch) => {
      await paneCreation.confirmLaunched({
        paneId: relaunch.paneId,
        provider: binding.provider,
        sessionId: relaunch.nativeSessionId,
        attempts: 5,
        sleep: async () => {},
      });
      return {
        paneId: relaunch.paneId,
        terminalId: relaunch.terminalId,
        nativeSessionId: relaunch.nativeSessionId,
      };
    },
    inspectOwnership: async () => 'crook_runtime',
  };
  const coordinator = new OwnershipCoordinator(
    client,
    store,
    store,
    new FakeProcfs(),
    dependencies,
  );
  return { database, store, panes, coordinator, createdPaneId };
}

describe('returning to Herdr through a fresh pane', () => {
  it('launches the resumed session in a new pane, closes the old one, and confirms it from argv', async () => {
    // The CLI is not there the instant the command is sent: the shell still has to exec, which is
    // the only thing the confirmation is waiting for.
    const test = returnSetup({ afterPolls: 2 });

    const result = await test.coordinator.transferToHerdr('conversation-1');

    expect(result).toMatchObject({ ok: true, value: { owner: 'herdr', state: 'HERDR_OWNED' } });
    expect(test.panes.created).toHaveLength(1);
    expect(test.panes.launched).toEqual([
      { paneId: test.createdPaneId, command: 'claude --resume session-1' },
    ]);
    expect(test.panes.closed).toEqual(['pane-1']);
    // The binding follows the new pane, which is the whole point: the old one is gone.
    expect(test.store.snapshot('conversation-1')).toMatchObject({
      binding: { nativeSessionId: 'session-1' },
      ownership: {
        paneId: test.createdPaneId,
        terminalId: `terminal-${test.createdPaneId}`,
        paneAttached: true,
      },
    });
    test.database.close();
  });

  it('enters recovery when the provider never appears in the new pane’s argv', async () => {
    const test = returnSetup({ neverStarts: true });

    const result = await test.coordinator.transferToHerdr('conversation-1');

    expect(result).toMatchObject({
      ok: false,
      disposition: 'recovery_required',
      diagnostic: { code: 'mutation_failed' },
    });
    expect(test.store.get('conversation-1')?.state).toBe('RECOVERY_REQUIRED');
    // Still created and still closed: the handoff is not undone by the confirmation failing, and
    // saying so is more use than pretending the old pane is still there.
    expect(test.panes.created).toHaveLength(1);
    expect(test.panes.closed).toEqual(['pane-1']);
    test.database.close();
  });
});
