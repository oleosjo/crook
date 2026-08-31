import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CrookDatabase } from '../../storage/database';
import { type OwnershipLease, SqliteOwnershipStore } from './store';

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

describe('SqliteOwnershipStore', () => {
  it('persists leases, compare-and-swap transitions, cursors, and recovery', async () => {
    const path = await databaseFile();
    const database = new CrookDatabase(path, { epoch: 'first' });
    let nonce = 0;
    const store = new SqliteOwnershipStore(
      database,
      () => 100,
      () => `nonce-${++nonce}`,
    );
    store.createBinding(binding());

    const acquiring = store.beginTransfer({
      conversationId: 'conversation',
      ...expected(store),
      expectedState: 'HERDR_OWNED',
      nextState: 'ACQUIRING',
      targetOwner: 'crook',
    });
    if (!acquiring) throw new Error('expected acquiring authorization');
    await expect(store.isAuthorized(acquiring)).resolves.toBe(true);

    const draining = store.transition(acquiring, 'HERDR_DRAINING');
    expect(draining.applied).toBe(true);
    if (!draining.authorization) throw new Error('expected draining authorization');
    await expect(store.isAuthorized(acquiring)).resolves.toBe(false);
    await expect(store.isAuthorized(draining.authorization)).resolves.toBe(true);

    store.setProviderCursor('conversation', 'claude', 1, { offset: 12 });
    expect(store.providerCursor('conversation')).toEqual({
      provider: 'claude',
      version: 1,
      cursor: { offset: 12 },
    });
    await store.enterRecovery(draining.authorization, {
      code: 'process_changed',
      message: 'Provider identity changed',
      details: { pid: 42 },
    });
    expect(store.get('conversation')).toMatchObject({
      state: 'RECOVERY_REQUIRED',
      ownershipEpoch: 1,
      lastError: { code: 'process_changed', details: { pid: 42 } },
    });
    await expect(store.isAuthorized(draining.authorization)).resolves.toBe(false);
    expect(store.handoffLog('conversation').at(-1)).toMatchObject({
      diagnosticCode: 'process_changed',
      applied: true,
      details: { pid: 42 },
    });
    database.close();

    const restartedDatabase = new CrookDatabase(path, { epoch: 'second' });
    const restarted = new SqliteOwnershipStore(restartedDatabase);
    expect(restarted.get('conversation')?.state).toBe('RECOVERY_REQUIRED');
    expect(restarted.providerCursor('conversation')?.cursor).toEqual({ offset: 12 });
    restartedDatabase.close();
  });

  it('logs stale recovery attempts without clobbering the current lease', async () => {
    const path = await databaseFile();
    const database = new CrookDatabase(path, { epoch: 'epoch' });
    let nonce = 0;
    const store = new SqliteOwnershipStore(
      database,
      () => 100,
      () => `nonce-${++nonce}`,
    );
    store.createBinding(binding());
    const acquiring = store.beginTransfer({
      conversationId: 'conversation',
      ...expected(store),
      expectedState: 'HERDR_OWNED',
      nextState: 'ACQUIRING',
      targetOwner: 'crook',
    });
    if (!acquiring) throw new Error('expected acquiring authorization');
    const draining = store.transition(acquiring, 'HERDR_DRAINING');
    if (!draining.authorization) throw new Error('expected draining authorization');

    await store.enterRecovery(acquiring, {
      code: 'lease_stale',
      message: 'Old callback',
    });

    expect(store.get('conversation')?.state).toBe('HERDR_DRAINING');
    await expect(store.isAuthorized(draining.authorization)).resolves.toBe(true);
    expect(store.handoffLog('conversation').at(-1)).toMatchObject({
      diagnosticCode: 'lease_stale',
      applied: false,
    });
    database.close();
  });

  it('returns a failed conversation to Herdr ownership and refuses stale or healthy records', async () => {
    const database = new CrookDatabase(await databaseFile(), { epoch: 'epoch' });
    const store = new SqliteOwnershipStore(
      database,
      () => 100,
      () => crypto.randomUUID(),
    );
    store.createBinding(binding());
    const acquiring = store.beginTransfer({
      conversationId: 'conversation',
      ...expected(store),
      expectedState: 'HERDR_OWNED',
      nextState: 'ACQUIRING',
      targetOwner: 'crook',
    });
    if (!acquiring) throw new Error('expected acquiring authorization');
    await store.enterRecovery(acquiring, { code: 'mutation_failed', message: 'Transfer broke' });
    const failed = store.get('conversation');
    if (!failed) throw new Error('missing ownership');
    expect(failed.state).toBe('RECOVERY_REQUIRED');

    expect(store.restoreHerdrOwnership(failed, 'Native provider observed')).toBe(true);
    expect(store.get('conversation')).toMatchObject({
      owner: 'herdr',
      state: 'HERDR_OWNED',
      targetOwner: null,
      lastError: null,
    });
    // The stale record and an already-healthy record are both refused rather than reapplied.
    expect(store.restoreHerdrOwnership(failed, 'Native provider observed')).toBe(false);
    const healthy = store.get('conversation');
    if (!healthy) throw new Error('missing ownership');
    expect(store.restoreHerdrOwnership(healthy, 'Native provider observed')).toBe(false);
    database.close();
  });

  it('rejects duplicate and stale transfer requests across every CAS field', async () => {
    const database = new CrookDatabase(await databaseFile(), { epoch: 'epoch' });
    const store = new SqliteOwnershipStore(
      database,
      () => 100,
      () => crypto.randomUUID(),
    );
    store.createBinding(binding());
    const initial = store.get('conversation');
    if (!initial) throw new Error('missing ownership');
    const input = {
      conversationId: 'conversation',
      expectedOwner: initial.owner,
      expectedState: initial.state,
      expectedEpoch: initial.ownershipEpoch,
      expectedLeaseNonce: initial.leaseNonce,
      nextState: 'ACQUIRING' as const,
      targetOwner: 'crook' as const,
    };

    expect(store.beginTransfer(input)).not.toBeNull();
    expect(store.beginTransfer(input)).toBeNull();
    expect(store.beginTransfer({ ...input, expectedOwner: 'crook', expectedEpoch: 1 })).toBeNull();
    expect(store.get('conversation')).toMatchObject({ state: 'ACQUIRING', ownershipEpoch: 1 });
    database.close();
  });

  it('enforces the explicit graph and leases CROOK_STARTING, rollback, and owned states', async () => {
    const database = new CrookDatabase(await databaseFile(), { epoch: 'epoch' });
    const store = new SqliteOwnershipStore(
      database,
      () => 100,
      () => crypto.randomUUID(),
    );
    store.createBinding(binding());
    const initialAuthorization = store.beginTransfer({
      conversationId: 'conversation',
      ...expected(store),
      expectedState: 'HERDR_OWNED',
      nextState: 'ACQUIRING',
      targetOwner: 'crook',
    });
    if (!initialAuthorization) throw new Error('missing authorization');
    let authorization: OwnershipLease = initialAuthorization;
    expect(() => store.transition(authorization, 'CROOK_OWNED')).toThrow(
      'Invalid ownership transition',
    );
    for (const state of ['HERDR_DRAINING', 'STANDBY_STARTING', 'CROOK_STARTING'] as const) {
      const transitioned = store.transition(authorization, state);
      if (!transitioned.authorization) throw new Error(`missing ${state} authorization`);
      authorization = transitioned.authorization;
      await expect(store.isAuthorized(authorization)).resolves.toBe(true);
    }
    const owned = store.transition(authorization, 'CROOK_OWNED', 'crook');
    expect(owned.authorization?.expectedState).toBe('CROOK_OWNED');
    expect(store.get('conversation')).toMatchObject({ owner: 'crook', targetOwner: null });
    database.close();
  });

  it('persists binding, pane, standby, native session, and runtime fence updates', async () => {
    const path = await databaseFile();
    const database = new CrookDatabase(path, { epoch: 'epoch' });
    const store = new SqliteOwnershipStore(
      database,
      () => 100,
      () => crypto.randomUUID(),
    );
    store.createBinding(binding());
    let authorization = store.beginTransfer({
      conversationId: 'conversation',
      ...expected(store),
      expectedState: 'HERDR_OWNED',
      nextState: 'ACQUIRING',
      targetOwner: 'crook',
    });
    if (!authorization) throw new Error('missing authorization');
    const updated = store.updateTransferBinding(authorization, {
      nativeSessionId: 'session-2',
      standbyId: 'standby-1',
      herdrSession: 'herdr-1',
      paneId: 'pane-2',
      terminalId: 'terminal-2',
    });
    if (!updated.authorization) throw new Error('missing updated authorization');
    authorization = updated.authorization;
    const fenced = store.setRuntimeFence(authorization, { pid: 42, start: '100' });
    expect(fenced.applied).toBe(true);
    expect(store.snapshot('conversation')).toMatchObject({
      binding: {
        nativeSessionId: 'session-2',
        standbyId: 'standby-1',
        herdrSession: 'herdr-1',
      },
      ownership: {
        paneId: 'pane-2',
        terminalId: 'terminal-2',
        runtimeFence: { pid: 42, start: '100' },
      },
    });
    database.close();

    const restartedDatabase = new CrookDatabase(path, { epoch: 'restart' });
    const restarted = new SqliteOwnershipStore(restartedDatabase);
    expect(restarted.listBindings()).toHaveLength(1);
    expect(restarted.listForStartupReconciliation()[0]).toMatchObject({
      action: 'rollback_without_mutation',
      authorization: { expectedState: 'ACQUIRING', paneId: 'pane-2' },
    });
    restartedDatabase.close();
  });

  // The lease is the `ownership` row, not the pane. Herdr moves, closes, and respawns panes on its
  // own schedule, and none of that touches the session Crook's runtime is driving — so none of it
  // may invalidate the lease. This is the case that used to strand a conversation in recovery with
  // no process anywhere contending for it.
  it('keeps a lease across a pane respawn, a rebind, and a pane that goes away entirely', async () => {
    const database = new CrookDatabase(await databaseFile(), { epoch: 'epoch' });
    const store = new SqliteOwnershipStore(
      database,
      () => 100,
      () => crypto.randomUUID(),
    );
    store.createBinding(binding());
    expect(store.get('conversation')).toMatchObject({ paneId: 'pane', paneAttached: true });

    const acquiring = store.beginTransfer({
      conversationId: 'conversation',
      ...expected(store),
      expectedState: 'HERDR_OWNED',
      nextState: 'ACQUIRING',
      targetOwner: 'crook',
    });
    if (!acquiring) throw new Error('missing authorization');
    const draining = store.transition(acquiring, 'HERDR_DRAINING');
    if (!draining.authorization) throw new Error('missing draining authorization');

    // A Herdr restart replaces the pane and terminal underneath the lease, without Crook writing
    // anything: the epoch and nonce are untouched, so the lease is untouched.
    rewritePane(database, 'pane-respawned', 'terminal-respawned');
    await expect(store.isAuthorized(draining.authorization)).resolves.toBe(true);
    const standby = store.transition(draining.authorization, 'STANDBY_STARTING');
    expect(standby.applied).toBe(true);
    if (!standby.authorization) throw new Error('missing standby authorization');

    const rebound = store.updateTransferBinding(standby.authorization, {
      paneId: 'pane-3',
      terminalId: 'terminal-3',
    });
    expect(rebound.applied).toBe(true);
    if (!rebound.authorization) throw new Error('missing rebound authorization');
    expect(store.get('conversation')).toMatchObject({ paneId: 'pane-3', paneAttached: true });

    const starting = store.transition(rebound.authorization, 'CROOK_STARTING');
    if (!starting.authorization) throw new Error('missing starting authorization');
    const owned = store.transition(starting.authorization, 'CROOK_OWNED', 'crook');
    expect(owned.applied).toBe(true);
    if (!owned.authorization) throw new Error('missing owned authorization');

    // The pane closes while Crook owns the conversation. Recording that is an ordinary lease-held
    // update, and what is left is a Crook-owned conversation with no pane — still driveable.
    const detached = store.updateTransferBinding(owned.authorization, {
      paneId: null,
      terminalId: null,
    });
    expect(detached.applied).toBe(true);
    expect(store.get('conversation')).toMatchObject({
      owner: 'crook',
      state: 'CROOK_OWNED',
      paneId: null,
      terminalId: null,
      paneAttached: false,
    });

    const paneless = store.authorization('conversation');
    expect(paneless).toMatchObject({
      expectedState: 'CROOK_OWNED',
      paneId: null,
      terminalId: null,
    });
    if (!paneless) throw new Error('missing paneless lease');
    await expect(store.isAuthorized(paneless)).resolves.toBe(true);

    // And the return handoff still starts, because it launches a fresh pane rather than reusing
    // the one that is gone.
    const returning = store.beginTransfer({
      conversationId: 'conversation',
      ...expected(store),
      expectedState: 'CROOK_OWNED',
      nextState: 'RETURN_REQUESTED',
      targetOwner: 'herdr',
    });
    expect(returning).toMatchObject({ expectedState: 'RETURN_REQUESTED', paneId: null });
    database.close();
  });

  // The guarantee the pane columns were never providing, and which must survive their removal.
  it('rejects a superseded, stale-epoch, or stale-nonce lease whatever the pane says', async () => {
    const database = new CrookDatabase(await databaseFile(), { epoch: 'epoch' });
    const store = new SqliteOwnershipStore(
      database,
      () => 100,
      () => crypto.randomUUID(),
    );
    store.createBinding(binding());
    const acquiring = store.beginTransfer({
      conversationId: 'conversation',
      ...expected(store),
      expectedState: 'HERDR_OWNED',
      nextState: 'ACQUIRING',
      targetOwner: 'crook',
    });
    if (!acquiring) throw new Error('missing authorization');
    const draining = store.transition(acquiring, 'HERDR_DRAINING');
    if (!draining.authorization) throw new Error('missing draining authorization');
    const current = draining.authorization;

    // Superseded by the transition that produced `current`.
    expect(store.transition(acquiring, 'HERDR_DRAINING').applied).toBe(false);
    await expect(store.isAuthorized(acquiring)).resolves.toBe(false);

    const staleEpoch = { ...current, ownershipEpoch: current.ownershipEpoch + 1 };
    await expect(store.isAuthorized(staleEpoch)).resolves.toBe(false);
    expect(store.transition(staleEpoch, 'STANDBY_STARTING').applied).toBe(false);

    const staleNonce = { ...current, leaseNonce: 'another-holders-nonce' };
    await expect(store.isAuthorized(staleNonce)).resolves.toBe(false);
    expect(store.transition(staleNonce, 'STANDBY_STARTING').applied).toBe(false);
    expect(store.setRuntimeFence(staleNonce, { pid: 42 }).applied).toBe(false);
    expect(
      store.enterFailure(staleNonce, 'RECOVERY_REQUIRED', {
        code: 'lease_stale',
        message: 'Old callback',
      }),
    ).toBe(false);
    expect(store.get('conversation')?.state).toBe('HERDR_DRAINING');

    // A disagreeing pane, by contrast, is no longer a reason to refuse anything.
    expect(
      store.transition(
        { ...current, paneId: 'some-other-pane', terminalId: 'some-other-terminal' },
        'STANDBY_STARTING',
      ).applied,
    ).toBe(true);
    expect(store.get('conversation')?.state).toBe('STANDBY_STARTING');
    database.close();
  });
});

/** Moves the pane out from under a live lease the way a Herdr restart does — no epoch, no nonce. */
function rewritePane(database: CrookDatabase, paneId: string, terminalId: string): void {
  database.handle
    .prepare(
      'UPDATE ownership SET current_pane_id = ?, observed_terminal_id = ? WHERE conversation_id = ?',
    )
    .run(paneId, terminalId, 'conversation');
}

async function databaseFile(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'crook-ownership-'));
  directories.push(directory);
  return join(directory, 'gateway.sqlite');
}

function binding() {
  return {
    conversationId: 'conversation',
    provider: 'claude' as const,
    providerInstanceId: 'default',
    continuationKey: 'claude-session',
    nativeSessionId: 'session',
    canonicalCwd: '/workspace',
    providerHome: '/home/test/.claude',
    owner: 'herdr' as const,
    state: 'HERDR_OWNED' as const,
    paneId: 'pane',
    terminalId: 'terminal',
  };
}

function expected(store: SqliteOwnershipStore) {
  const record = store.get('conversation');
  if (!record) throw new Error('missing ownership');
  return {
    expectedOwner: record.owner,
    expectedEpoch: record.ownershipEpoch,
    expectedLeaseNonce: record.leaseNonce,
  };
}
