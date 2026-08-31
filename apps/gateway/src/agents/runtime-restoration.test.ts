import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SessionSnapshot } from '@crook/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatRegistry } from '../chat/registry.ts';
import { ChatStore } from '../chat/store.ts';
import { unresumableSessionId } from '../herdr.ts';
import { CrookDatabase } from '../storage/database.ts';
import { ManagedAgentSource } from './managed-agent.ts';
import { shellOnlyProcessInfo } from './ownership/fake-herdr.ts';
import type { FullHerdrClient } from './ownership/herdr-clients.ts';
import { SqliteOwnershipStore } from './ownership/store.ts';
import {
  interruptKeyFor,
  ManagedGatewayRuntime,
  nativeLaunchCommand,
  panesClaimedByBindings,
  pruneUnboundProjections,
  unclaimablePanes,
} from './runtime.ts';

const directories: string[] = [];
afterEach(async () =>
  Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))),
);

describe('managed runtime restoration', () => {
  it('removes restored roots that have no durable ownership binding', () => {
    const store = new ChatStore({ now: () => 10 });
    store.upsertConversation(conversation());
    store.upsertConversation({
      ...conversation(),
      id: 'stale-root',
      root_id: 'stale-root',
      title: 'Stale hybrid projection',
      status: 'working',
    });

    expect(pruneUnboundProjections(store, ['stable-public-id'])).toEqual(['stale-root']);
    expect(store.list(true).map(value => value.id)).toEqual(['stable-public-id']);
  });

  it('restores the durable projection and registers the same stable source/public ID after restart', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'crook-runtime-restore-'));
    directories.push(directory);
    const path = join(directory, 'gateway.sqlite');
    const firstDatabase = new CrookDatabase(path, { epoch: 'first' });
    const firstStore = new ChatStore({ database: firstDatabase, now: () => 10 });
    firstStore.upsertConversation(conversation());
    new SqliteOwnershipStore(
      firstDatabase,
      () => 10,
      () => 'lease',
    ).createBinding({
      conversationId: 'stable-public-id',
      provider: 'claude',
      providerInstanceId: 'default',
      continuationKey: 'claude-session-id',
      nativeSessionId: 'native-1',
      canonicalCwd: '/workspace',
      providerHome: '/home/test/.claude',
      owner: 'herdr',
      state: 'HERDR_OWNED',
      paneId: 'pane-1',
      terminalId: 'terminal-1',
    });
    firstDatabase.close();

    const secondDatabase = new CrookDatabase(path, { epoch: 'second' });
    const restored = new ChatStore({ database: secondDatabase, now: () => 20 });
    const registry = new ChatRegistry(restored);
    const sourceId = 'managed:stable-public-id';
    const restoredConversation = restored.get('stable-public-id');
    if (!restoredConversation) throw new Error('durable projection was not restored');
    const source = new ManagedAgentSource({
      sourceId,
      provider: 'claude',
      conversation: restoredConversation,
      emit: registry.emitterFor(sourceId),
    });
    await registry.registerSource(source);

    expect(registry.list(true)).toEqual([
      expect.objectContaining({ id: 'stable-public-id', title: 'Retained transcript' }),
    ]);
    expect(registry.diagnostics('stable-public-id')).toMatchObject({
      source_id: 'managed:stable-public-id',
      source: 'herdr-observed',
    });
    await registry.closeAll();
    secondDatabase.close();
  });
});

describe('control projection', () => {
  it('reports a bound conversation whose source is not restored instead of throwing', () => {
    // Resolving control happens on every read of a conversation, and inside store transactions.
    // A binding whose managed source has not been restored yet — between a restart and the first
    // reconciliation pass, or after a source failed to register — must still answer.
    const database = new CrookDatabase(':memory:', { epoch: 'gateway' });
    const runtime = new ManagedGatewayRuntime({
      database,
      herdr: stubHerdrClient(),
      standbySocketPath: '/tmp/crook-control-projection.sock',
      now: () => 10,
    });
    runtime.ownershipStore.createBinding({
      conversationId: 'unsourced',
      provider: 'claude',
      providerInstanceId: 'default',
      continuationKey: 'claude-session-id',
      nativeSessionId: 'native-1',
      canonicalCwd: '/workspace',
      providerHome: '/home/test/.claude',
      owner: 'herdr',
      state: 'HERDR_OWNED',
      paneId: 'pane-1',
      terminalId: 'terminal-1',
    });

    expect(runtime.control('unsourced')).toEqual({
      owner: 'herdr',
      state: 'active',
      target: null,
      available_targets: [],
      pane_attached: true,
    });
    expect(runtime.control('never-bound')).toBeNull();
    database.close();
  });

  it('says why a conversation needs recovery instead of only that it does', () => {
    const database = new CrookDatabase(':memory:', { epoch: 'gateway' });
    const runtime = new ManagedGatewayRuntime({
      database,
      herdr: stubHerdrClient(),
      standbySocketPath: '/tmp/crook-recovery-reason.sock',
      now: () => 10,
    });
    runtime.ownershipStore.createBinding({
      conversationId: 'failed',
      provider: 'opencode',
      providerInstanceId: 'default',
      continuationKey: 'opencode-session',
      nativeSessionId: 'ses_native',
      canonicalCwd: '/workspace',
      providerHome: '/home/test/.config/opencode',
      owner: 'herdr',
      state: 'HERDR_OWNED',
      paneId: 'pane-1',
      terminalId: 'terminal-1',
    });
    const record = runtime.ownershipStore.snapshot('failed');
    if (!record) throw new Error('binding was not created');
    runtime.ownershipStore.markFailure(record.ownership, 'SESSION_MISSING', {
      code: 'session_missing',
      message: 'The bound native session is no longer resumable in Herdr',
    });

    expect(runtime.control('failed')).toMatchObject({
      state: 'recovery_required',
      available_targets: [],
      reason: 'The bound native session is no longer resumable in Herdr',
    });
    database.close();
  });
});

describe('a pane that is no longer there', () => {
  // The case the whole ownership redesign exists to remove. A conversation Crook is driving loses
  // its pane — the user closed it, Herdr respawned it across a restart, it moved — and the runtime
  // never stopped owning the session. It used to be dropped off the phone anyway.
  it('keeps a Crook-owned conversation active and driveable, and offers a fresh pane', async () => {
    const database = new CrookDatabase(':memory:', { epoch: 'gateway' });
    const runtime = new ManagedGatewayRuntime({
      database,
      herdr: stubHerdrClient(),
      standbySocketPath: '/tmp/crook-pane-loss.sock',
      now: () => 10,
    });
    crookOwnedBinding(runtime, 'owned');

    await runtime.reconcileSnapshot(emptySnapshot());

    expect(runtime.control('owned')).toMatchObject({
      owner: 'crook',
      state: 'active',
      available_targets: ['herdr'],
      pane_attached: false,
    });
    // The pane binding is cleared rather than the conversation, which is what `paneAttached` is
    // derived from and what puts the Attach pane button in front of the user.
    expect(runtime.ownershipStore.get('owned')).toMatchObject({
      state: 'CROOK_OWNED',
      paneId: null,
      paneAttached: false,
    });
    expect(runtime.chatStore.get('owned')?.features).toContain('control.attach_pane');
    await runtime.close();
    database.close();
  });

  it('reports the pane coming back, so the offer withdraws itself', async () => {
    const database = new CrookDatabase(':memory:', { epoch: 'gateway' });
    const runtime = new ManagedGatewayRuntime({
      database,
      herdr: stubHerdrClient(),
      standbySocketPath: '/tmp/crook-pane-return.sock',
      now: () => 10,
    });
    crookOwnedBinding(runtime, 'owned');
    await runtime.reconcileSnapshot(emptySnapshot());
    const authorization = runtime.ownershipStore.authorization('owned');
    if (!authorization) throw new Error('the lease did not survive losing the pane');
    runtime.ownershipStore.updateTransferBinding(authorization, {
      paneId: 'pane-1',
      terminalId: 'terminal-1',
    });

    await runtime.reconcileSnapshot(snapshotWithPane('pane-1'));

    expect(runtime.control('owned')).toMatchObject({ state: 'active', pane_attached: true });
    expect(runtime.chatStore.get('owned')?.features).not.toContain('control.attach_pane');
    await runtime.close();
    database.close();
  });

  it('still lets go of a Herdr-owned conversation, because there the pane was the agent', async () => {
    // Not a symmetric case. Under Herdr nothing else is holding the session, so a pane that is gone
    // really has taken the agent with it — and the list is meant to be faithful to what Herdr is
    // running.
    const database = new CrookDatabase(':memory:', { epoch: 'gateway' });
    const runtime = new ManagedGatewayRuntime({
      database,
      herdr: stubHerdrClient(),
      standbySocketPath: '/tmp/crook-pane-loss-herdr.sock',
      now: () => 10,
    });
    runtime.ownershipStore.createBinding({
      conversationId: 'observed',
      provider: 'claude',
      providerInstanceId: 'default',
      continuationKey: 'claude-session-id',
      nativeSessionId: 'native-1',
      canonicalCwd: '/workspace',
      providerHome: '/home/test/.claude',
      owner: 'herdr',
      state: 'HERDR_OWNED',
      paneId: 'pane-1',
      terminalId: 'terminal-1',
    });

    await runtime.reconcileSnapshot(emptySnapshot());

    expect(runtime.ownershipStore.get('observed')).toBeNull();
    expect(runtime.control('observed')).toBeNull();
    await runtime.close();
    database.close();
  });
});

describe('a provider that rotates its session id', () => {
  // `/clear` does exactly this, and the pane it happens in never changes. What made it fatal was
  // the *other* pane: Herdr remembers the last session reported for a pane indefinitely, so a
  // stale report elsewhere kept the old id in the snapshot, the rotation went unfollowed, and
  // reconciliation then moved the binding onto the pane holding the ghost — a pane with no agent
  // in it, which fails observation until the conversation is dropped.
  it('follows the rotation in its own pane, past a stale report of the old session elsewhere', async () => {
    const database = new CrookDatabase(':memory:', { epoch: 'gateway' });
    const runtime = new ManagedGatewayRuntime({
      database,
      herdr: stubHerdrClient(),
      standbySocketPath: '/tmp/crook-session-rotation.sock',
      now: () => 10,
    });
    observedBinding(runtime, 'observed');

    await runtime.reconcileSnapshot(
      mergeSnapshots(
        snapshotWithAgent('pane-1', 'native-2'),
        snapshotWithAgent('ghost', 'native-1'),
      ),
    );

    expect(runtime.ownershipStore.get('observed')).toMatchObject({
      state: 'HERDR_OWNED',
      paneId: 'pane-1',
    });
    expect(runtime.ownershipStore.getBinding('observed')).toMatchObject({
      nativeSessionId: 'native-2',
    });
    await runtime.close();
    database.close();
  });
});

describe('a Herdr session that stops being discovered', () => {
  // Discovery is a screen scrape on a debounce, so "the session is gone" is a claim one snapshot
  // is in no position to make. Acting on the first miss is what minted the rows this covers: bound
  // off one sighting during a transfer, failed on the next, and left in the list as an idle-looking
  // agent with no transfer button and no recovery that was ever going to arrive.
  it('waits out the grace before believing a single snapshot that missed it', async () => {
    const database = new CrookDatabase(':memory:', { epoch: 'gateway' });
    let now = 10;
    const runtime = new ManagedGatewayRuntime({
      database,
      herdr: stubHerdrClient(),
      standbySocketPath: '/tmp/crook-session-flap.sock',
      now: () => now,
    });
    observedBinding(runtime, 'observed');

    // The pane is still there; only the agent on it has gone missing from the snapshot.
    await runtime.reconcileSnapshot(snapshotWithPane('pane-1'));

    expect(runtime.ownershipStore.get('observed')).toMatchObject({ state: 'HERDR_OWNED' });
    expect(runtime.control('observed')).toMatchObject({ state: 'active' });

    now += 1_000;
    await runtime.reconcileSnapshot(snapshotWithAgent('pane-1', 'native-1'));
    now += 60_000;
    await runtime.reconcileSnapshot(snapshotWithAgent('pane-1', 'native-1'));

    // Seeing it again restarts the clock, so a flap costs the conversation nothing.
    expect(runtime.ownershipStore.get('observed')).toMatchObject({ state: 'HERDR_OWNED' });
    await runtime.close();
    database.close();
  });

  it('drops the conversation once the session has really stayed gone', async () => {
    const database = new CrookDatabase(':memory:', { epoch: 'gateway' });
    let now = 10;
    const runtime = new ManagedGatewayRuntime({
      database,
      herdr: stubHerdrClient(),
      standbySocketPath: '/tmp/crook-session-gone.sock',
      now: () => now,
    });
    observedBinding(runtime, 'observed');

    await runtime.reconcileSnapshot(snapshotWithPane('pane-1'));
    now += 60_000;
    await runtime.reconcileSnapshot(snapshotWithPane('pane-1'));

    // Dropped, not failed. Nothing about this conversation was ever Crook's to recover: the agent
    // it was watching has left the pane, and the list is meant to be faithful to what Herdr runs.
    expect(runtime.ownershipStore.get('observed')).toBeNull();
    expect(runtime.control('observed')).toBeNull();
    await runtime.close();
    database.close();
  });

  it('also clears out the ones an earlier build already froze into recovery', async () => {
    const database = new CrookDatabase(':memory:', { epoch: 'gateway' });
    let now = 10;
    const runtime = new ManagedGatewayRuntime({
      database,
      herdr: stubHerdrClient(),
      standbySocketPath: '/tmp/crook-session-frozen.sock',
      now: () => now,
    });
    observedBinding(runtime, 'observed');
    const record = runtime.ownershipStore.snapshot('observed');
    if (!record) throw new Error('binding was not created');
    runtime.ownershipStore.markFailure(record.ownership, 'SESSION_MISSING', {
      code: 'session_missing',
      message: 'The bound native session is no longer resumable in Herdr',
    });

    await runtime.reconcileSnapshot(snapshotWithPane('pane-1'));
    now += 60_000;
    await runtime.reconcileSnapshot(snapshotWithPane('pane-1'));

    expect(runtime.ownershipStore.get('observed')).toBeNull();
    await runtime.close();
    database.close();
  });
});

describe('a Herdr pane that stops answering', () => {
  // The failure this whole path exists to report was, for a while, the one thing it could not do.
  // Every write underneath is a compare-and-swap on the lease nonce, the observer holds the record
  // it was attached with, and a reconciliation pass rotates that nonce on every Herdr-owned row. So
  // the observer's diagnosis lost the swap against a record it had itself gone stale on, once a
  // second, forever: thirty-seven unapplied transitions in the handoff log and a conversation that
  // read as perfectly healthy while its pane no longer existed.
  it('reports the pane as unobservable even after the row has moved on beneath it', async () => {
    vi.useFakeTimers();
    try {
      const listeners: Array<(envelope: { event: string; data: unknown }) => void> = [];
      const database = new CrookDatabase(':memory:', { epoch: 'gateway' });
      const runtime = new ManagedGatewayRuntime({
        database,
        herdr: silentAgentHerdrClient(listeners),
        standbySocketPath: '/tmp/crook-observer-recovery.sock',
        now: () => 10,
      });
      observedBinding(runtime, 'observed');

      // Attaches the observer, which captures the record as it stands right now.
      await runtime.reconcileSnapshot(snapshotWithAgent('pane-1', 'native-1'));
      // And this is all it takes to make that capture stale: one more pass over the same pane.
      await runtime.reconcileSnapshot(snapshotWithAgent('pane-1', 'native-1'));

      for (let index = 0; index < 3; index += 1) {
        for (const listener of listeners) listener({ event: 'pane.updated', data: {} });
        await vi.advanceTimersByTimeAsync(500);
      }

      expect(runtime.ownershipStore.get('observed')).toMatchObject({
        state: 'RECOVERY_REQUIRED',
      });
      expect(runtime.control('observed')).toMatchObject({
        state: 'recovery_required',
        reason: 'Herdr observer failed for the bound pane',
      });
      await runtime.close();
      database.close();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('stopping an observed pane', () => {
  // OpenCode binds ctrl+c to app_exit, so the key that stops a turn is not shared across
  // providers. Sending Claude's key to OpenCode quit the CLI and lost the session.
  it('answers Stop in each provider’s own vocabulary', () => {
    expect(interruptKeyFor('claude')).toBe('ctrl+c');
    expect(interruptKeyFor('opencode')).toBe('escape');
  });
});

describe('relaunching a provider for Herdr', () => {
  it('puts the session on the command line, in each provider’s own flag', () => {
    // The command line is the whole confirmation mechanism now: Crook writes the session id here
    // and reads it back out of the pane's argv, rather than waiting on a Herdr report OpenCode
    // never produces.
    expect(nativeLaunchCommand('claude', 'session-1')).toBe("'claude' '--resume' 'session-1'");
    expect(nativeLaunchCommand('opencode', 'session-1')).toBe("'opencode' '--session' 'session-1'");
  });

  it('reproduces the permission posture the agent was started with', () => {
    expect(nativeLaunchCommand('claude', 'session-1', true)).toBe(
      "'claude' '--resume' 'session-1' '--dangerously-skip-permissions'",
    );
  });

  it('starts a bare CLI when there is no session to resume', () => {
    // A pane-keyed binding names no session a CLI could reopen, and a working agent in the pane
    // beats an error about a session that never existed.
    expect(nativeLaunchCommand('opencode', unresumableSessionId('w1:p4F'))).toBe("'opencode'");
    expect(nativeLaunchCommand('claude', unresumableSessionId('w1:p4F'))).toBe("'claude'");
  });
});

describe('discovery pane claims', () => {
  it('holds a pane for the binding mid-take-control, so the standby window mints no twin', () => {
    // The state a take-control passes through, and the exact instant discovery sees the pane as a
    // provider pane with no resolved session yet.
    const transferring = { ownership: { paneId: 'w1:p4F', state: 'CROOK_STARTING' } };
    const placeholder = {
      paneId: 'w1:p4F',
      nativeSessionId: unresumableSessionId('w1:p4F'),
      provider: 'claude' as const,
    };

    const claimed = panesClaimedByBindings([transferring]);

    expect(claimed.has(placeholder.paneId)).toBe(true);
  });

  it('claims panes regardless of ownership state, so failed bindings keep their pane too', () => {
    expect(
      panesClaimedByBindings([
        { ownership: { paneId: 'w1:p4F' } },
        { ownership: { paneId: 'w1:p1F' } },
        { ownership: { paneId: null } },
      ]),
    ).toEqual(new Set(['w1:p4F', 'w1:p1F']));
  });

  it('leaves an unbound pane free to mint', () => {
    expect(panesClaimedByBindings([{ ownership: { paneId: 'w1:p4F' } }]).has('w1:p9Z')).toBe(false);
  });

  // The return handoff opens the pane, launches the CLI, confirms it by argv and lets Herdr settle
  // before the binding names it. Discovery fires on the tab being created, lands inside that gap,
  // and used to mint a second conversation for the agent being handed back — which is what put two
  // of every returned Claude on the phone.
  it('holds the pane Crook has opened but not yet bound, so a return mints no twin', () => {
    const claimed = unclaimablePanes([{ ownership: { paneId: null } }], [['w1:p9Z', 60_000]], 10);

    expect(claimed.has('w1:p9Z')).toBe(true);
  });

  it('lets the claim expire, so a handoff that died does not hide its pane forever', () => {
    expect(unclaimablePanes([], [['w1:p9Z', 60_000]], 60_001).has('w1:p9Z')).toBe(false);
  });

  it('still claims panes a binding holds', () => {
    expect(unclaimablePanes([{ ownership: { paneId: 'w1:p4F' } }], [], 10)).toEqual(
      new Set(['w1:p4F']),
    );
  });
});

/** A conversation Crook is driving, with a pane bound to it. */
function crookOwnedBinding(runtime: ManagedGatewayRuntime, conversationId: string): void {
  runtime.ownershipStore.createBinding({
    conversationId,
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
}

function observedBinding(runtime: ManagedGatewayRuntime, conversationId: string): void {
  runtime.ownershipStore.createBinding({
    conversationId,
    provider: 'claude',
    providerInstanceId: 'default',
    continuationKey: 'claude-session-id',
    nativeSessionId: 'native-1',
    canonicalCwd: '/workspace',
    providerHome: '/home/test/.claude',
    owner: 'herdr',
    state: 'HERDR_OWNED',
    paneId: 'pane-1',
    terminalId: 'terminal-1',
  });
}

/** The same pane, with Herdr reporting the bound Claude session running in it. */
function snapshotWithAgent(paneId: string, nativeSessionId: string): SessionSnapshot {
  const session = {
    agent: 'claude',
    kind: 'id' as const,
    source: 'claude',
    value: nativeSessionId,
  };
  const base = snapshotWithPane(paneId);
  const pane = base.panes[0];
  if (!pane) throw new Error('snapshotWithPane stopped returning a pane');
  return {
    ...base,
    panes: [{ ...pane, agent: 'claude', agent_session: session }],
    agents: [
      {
        agent: 'claude',
        agent_session: session,
        agent_status: 'idle' as const,
        cwd: '/workspace',
        display_agent: 'Claude',
        focused: true,
        foreground_cwd: '/workspace',
        interactive_ready: true,
        launch_pending: false,
        name: null,
        pane_id: paneId,
        revision: 1,
        state_change_seq: 0,
        state_labels: {},
        tab_id: 'tab-1',
        terminal_id: 'terminal-1',
        terminal_title: 'Claude',
        terminal_title_stripped: 'Claude',
        workspace_id: 'workspace-1',
      },
    ],
  };
}

/** One snapshot describing both panes, for the cases that need a second agent somewhere else. */
function mergeSnapshots(first: SessionSnapshot, second: SessionSnapshot): SessionSnapshot {
  return {
    ...first,
    panes: [...first.panes, ...second.panes],
    agents: [...first.agents, ...second.agents],
  };
}

function emptySnapshot(): SessionSnapshot {
  return {
    version: '0.8.0',
    protocol: 17,
    workspaces: [],
    tabs: [],
    panes: [],
    layouts: [],
    agents: [],
    focused_workspace_id: null,
    focused_tab_id: null,
    focused_pane_id: null,
  };
}

/** A snapshot with one pane and no agent in it — standby, as far as Herdr can tell. */
function snapshotWithPane(paneId: string): SessionSnapshot {
  return {
    ...emptySnapshot(),
    panes: [
      {
        agent: null,
        agent_session: null,
        agent_status: 'idle' as const,
        cwd: '/workspace',
        focused: true,
        foreground_cwd: '/workspace',
        pane_id: paneId,
        revision: 1,
        scroll: null,
        tab_id: 'tab-1',
        terminal_id: 'terminal-1',
        terminal_title: 'Claude',
        terminal_title_stripped: 'Claude',
        workspace_id: 'workspace-1',
      },
    ],
    focused_workspace_id: 'workspace-1',
    focused_tab_id: 'tab-1',
    focused_pane_id: paneId,
  };
}

/**
 * Enough of a Herdr client to construct a runtime and reconcile against it.
 *
 * Only the two reads the split-brain check makes are answered, because they are the only calls
 * reconciliation makes on its own, and only for a Crook-owned conversation that still holds a pane.
 * Both describe a pane with a bare shell in it — standby, as far as Herdr can tell.
 */
/**
 * A Herdr that still describes the pane but has no agent to report on it — which is what a pane
 * that has gone away looks like from `agent.get`, and what the observer cannot see past.
 */
function silentAgentHerdrClient(
  listeners: Array<(envelope: { event: string; data: unknown }) => void>,
): FullHerdrClient {
  return {
    ...stubHerdrClient(),
    onEvent: (listener: (envelope: { event: string; data: unknown }) => void) => {
      listeners.push(listener);
      return () => {
        listeners.splice(listeners.indexOf(listener), 1);
      };
    },
  } as unknown as FullHerdrClient;
}

function stubHerdrClient(): FullHerdrClient {
  return {
    request: async (method: string, params: { pane_id?: string }) => {
      const paneId = params.pane_id ?? 'pane-1';
      if (method === 'pane.process_info') {
        return { type: 'pane_process_info', process_info: shellOnlyProcessInfo(paneId) };
      }
      if (method === 'pane.get') {
        return { type: 'pane_info', pane: snapshotWithPane(paneId).panes[0] };
      }
      throw new Error('Herdr is not reachable in this test');
    },
    subscribe: async () => {},
    onEvent: () => () => {},
  } as unknown as FullHerdrClient;
}

function conversation() {
  return {
    id: 'stable-public-id',
    parent_id: null,
    root_id: 'stable-public-id',
    depth: 0,
    presentation: { label: 'Claude', icon: null },
    title: 'Retained transcript',
    subtitle: null,
    agent: 'claude',
    cwd: '/workspace',
    status: 'idle' as const,
    attention: null,
    model: null,
    tokens: null,
    features: [],
    control: {
      owner: 'herdr' as const,
      state: 'active' as const,
      target: null,
      available_targets: [],
    },
  };
}
