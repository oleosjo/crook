import { randomUUID } from 'node:crypto';
import type { CrookDatabase } from '../../storage/database.ts';
import type {
  HandoffDiagnostic,
  LeaseAuthorizer,
  ProviderKind,
  TransferAuthorization,
} from './process-fence.ts';
import {
  type ControlOwner,
  canTransition,
  type FailureState,
  isFailureState,
  isLeaseState,
  type LeaseState,
  type OwnershipState,
  type StartupReconciliationAction,
  startupReconciliationAction,
} from './state-machine.ts';

export type {
  ControlOwner,
  FailureState,
  LeaseState,
  OwnershipState,
  StartupReconciliationAction,
} from './state-machine.ts';

export interface AgentBinding {
  conversationId: string;
  provider: ProviderKind;
  providerInstanceId: string;
  continuationKey: string;
  nativeSessionId: string;
  canonicalCwd: string;
  providerHome: string;
  /**
   * Whether this agent runs with permission checks bypassed. Read off the native CLI's argv when
   * Crook takes control, and put back on the command line when the pane is handed to Herdr.
   */
  bypassPermissions: boolean;
  herdrSession: string | null;
  standbyId: string | null;
  standbyCapability: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface AgentBindingInput {
  conversationId: string;
  provider: ProviderKind;
  providerInstanceId: string;
  continuationKey: string;
  nativeSessionId: string;
  canonicalCwd: string;
  providerHome: string;
  bypassPermissions?: boolean | undefined;
  owner: ControlOwner;
  state: OwnershipState;
  paneId: string | null;
  terminalId: string | null;
  herdrSession?: string | null | undefined;
  standbyId?: string | null | undefined;
  standbyCapability?: string | null | undefined;
  runtimeFence?: unknown;
}

export interface AgentBindingUpdate {
  nativeSessionId?: string | undefined;
  canonicalCwd?: string | undefined;
  providerHome?: string | undefined;
  bypassPermissions?: boolean | undefined;
  herdrSession?: string | null | undefined;
  standbyId?: string | null | undefined;
  standbyCapability?: string | null | undefined;
}

export interface OwnershipRecord {
  conversationId: string;
  owner: ControlOwner;
  state: OwnershipState;
  targetOwner: ControlOwner | null;
  ownershipEpoch: number;
  leaseNonce: string;
  paneId: string | null;
  terminalId: string | null;
  /**
   * Whether a Herdr pane is currently bound. Derived from `current_pane_id`, not stored: the pane
   * is an observation, so its absence is a presentation fact ("no pane to show, offer to attach
   * one") rather than a state the conversation has to be recovered from.
   */
  paneAttached: boolean;
  runtimeFence: unknown | null;
  lastError: HandoffDiagnostic | null;
  updatedAt: number;
}

/**
 * A lease on the `ownership` row.
 *
 * Ownership is the row — owner, `ownership_epoch`, `lease_nonce` — and nothing else. The pane and
 * terminal ride along because most callers want them, but they are not lease terms: a pane that
 * moves, closes, or is respawned by a Herdr restart must not invalidate a lease over a session
 * Crook's runtime never stopped driving. Every compare-and-swap in this file is guarded by epoch +
 * nonce, which is what actually serialises concurrent transfers.
 *
 * `TransferAuthorization` is the narrower, pane-bound form the Herdr-facing process fence needs,
 * because it cannot inspect a pane that is not there. Narrow with `paneBoundLease`.
 */
export interface OwnershipLease {
  conversationId: string;
  expectedState: LeaseState;
  ownershipEpoch: number;
  leaseNonce: string;
  paneId: string | null;
  terminalId: string | null;
}

/** Narrows a lease to the pane-bound form Herdr observation requires, or null if no pane is bound. */
export function paneBoundLease(lease: OwnershipLease): TransferAuthorization | null {
  const { paneId, terminalId } = lease;
  if (!paneId || !terminalId) return null;
  return { ...lease, paneId, terminalId };
}

export interface OwnershipBindingRecord {
  binding: AgentBinding;
  ownership: OwnershipRecord;
}

export interface StartupReconciliationRecord extends OwnershipBindingRecord {
  action: StartupReconciliationAction;
  authorization: OwnershipLease | null;
}

export interface BeginTransferInput {
  conversationId: string;
  expectedOwner: ControlOwner;
  expectedState: OwnershipState;
  expectedEpoch: number;
  expectedLeaseNonce: string;
  nextState: LeaseState;
  targetOwner: ControlOwner;
}

export interface OwnershipTransitionResult {
  applied: boolean;
  authorization: OwnershipLease | null;
}

interface OwnershipRow {
  conversation_id: string;
  owner: ControlOwner;
  handoff_state: OwnershipState;
  target_owner: ControlOwner | null;
  ownership_epoch: number;
  lease_nonce: string;
  current_pane_id: string | null;
  observed_terminal_id: string | null;
  runtime_fence: string | null;
  last_error: string | null;
  updated_at: number;
}

interface AgentBindingRow {
  conversation_id: string;
  provider: ProviderKind;
  provider_instance_id: string;
  continuation_key: string;
  native_session_id: string;
  canonical_cwd: string;
  provider_home: string;
  bypass_permissions: number;
  herdr_session: string | null;
  standby_id: string | null;
  standby_capability: string | null;
  created_at: number;
  updated_at: number;
}

interface HandoffLogRow {
  id: number;
  conversation_id: string;
  ownership_epoch: number;
  expected_state: string | null;
  from_state: string | null;
  to_state: string | null;
  diagnostic_code: string | null;
  message: string;
  details: string | null;
  applied: number;
  created_at: number;
}

export class SqliteOwnershipStore implements LeaseAuthorizer {
  constructor(
    private readonly database: CrookDatabase,
    private readonly now: () => number = Date.now,
    private readonly nonce: () => string = randomUUID,
  ) {}

  createBinding(input: AgentBindingInput): void {
    if (ownerForStableState(input.state) && ownerForStableState(input.state) !== input.owner) {
      throw new Error(
        `Ownership state ${input.state} requires owner ${ownerForStableState(input.state)}`,
      );
    }
    const timestamp = this.now();
    this.database.transaction(() => {
      this.database.handle
        .prepare(
          `INSERT INTO agent_bindings(
             conversation_id, provider, provider_instance_id, continuation_key,
             native_session_id, canonical_cwd, provider_home, bypass_permissions,
             herdr_session, standby_id, standby_capability, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.conversationId,
          input.provider,
          input.providerInstanceId,
          input.continuationKey,
          input.nativeSessionId,
          input.canonicalCwd,
          input.providerHome,
          input.bypassPermissions ? 1 : 0,
          input.herdrSession ?? null,
          input.standbyId ?? null,
          input.standbyCapability ?? null,
          timestamp,
          timestamp,
        );
      this.database.handle
        .prepare(
          `INSERT INTO ownership(
             conversation_id, owner, handoff_state, target_owner, ownership_epoch,
             lease_nonce, current_pane_id, observed_terminal_id, runtime_fence,
             last_error, updated_at
           ) VALUES (?, ?, ?, NULL, 0, ?, ?, ?, ?, NULL, ?)`,
        )
        .run(
          input.conversationId,
          input.owner,
          input.state,
          this.nonce(),
          input.paneId,
          input.terminalId,
          serialize(input.runtimeFence ?? null),
          timestamp,
        );
      this.log({
        conversationId: input.conversationId,
        epoch: 0,
        expectedState: null,
        fromState: null,
        toState: input.state,
        message: 'Agent binding created',
        applied: true,
      });
    });
  }

  beginTransfer(input: BeginTransferInput): OwnershipLease | null {
    if (!canTransition(input.expectedState, input.nextState)) {
      throw new Error(`Invalid ownership transition: ${input.expectedState} -> ${input.nextState}`);
    }
    if (input.expectedOwner === input.targetOwner) return null;
    return this.database.transaction(() => {
      const current = this.row(input.conversationId);
      const nextEpoch = input.expectedEpoch + 1;
      const leaseNonce = this.nonce();
      // The pane travels with the lease as an observation. A transfer is not refused for the want
      // of one: the return path launches a fresh pane, and a conversation Crook owns is driveable
      // with no pane at all. Only the epoch and nonce below decide whether this transfer wins.
      const paneId = current?.current_pane_id ?? null;
      const terminalId = current?.observed_terminal_id ?? null;
      const result = this.database.handle
        .prepare(
          `UPDATE ownership
           SET handoff_state = ?, target_owner = ?, ownership_epoch = ?, lease_nonce = ?,
               runtime_fence = NULL, last_error = NULL, updated_at = ?
           WHERE conversation_id = ? AND owner = ? AND handoff_state = ?
             AND ownership_epoch = ? AND lease_nonce = ?`,
        )
        .run(
          input.nextState,
          input.targetOwner,
          nextEpoch,
          leaseNonce,
          this.now(),
          input.conversationId,
          input.expectedOwner,
          input.expectedState,
          input.expectedEpoch,
          input.expectedLeaseNonce,
        );
      const applied = result.changes === 1;
      this.log({
        conversationId: input.conversationId,
        epoch: nextEpoch,
        expectedState: input.expectedState,
        fromState: current?.handoff_state ?? null,
        toState: input.nextState,
        message: applied ? 'Transfer epoch started' : 'Transfer epoch compare-and-swap failed',
        applied,
      });
      return applied
        ? {
            conversationId: input.conversationId,
            expectedState: input.nextState,
            ownershipEpoch: nextEpoch,
            leaseNonce,
            paneId,
            terminalId,
          }
        : null;
    });
  }

  transition(
    authorization: OwnershipLease,
    nextState: OwnershipState,
    owner?: ControlOwner,
  ): OwnershipTransitionResult {
    if (!canTransition(authorization.expectedState, nextState)) {
      throw new Error(
        `Invalid ownership transition: ${authorization.expectedState} -> ${nextState}`,
      );
    }
    const requiredOwner = ownerForStableState(nextState);
    if (owner && !requiredOwner) {
      throw new Error('Owner may change only when stable ownership is committed');
    }
    if (requiredOwner && owner && owner !== requiredOwner) {
      throw new Error(`Ownership state ${nextState} requires owner ${requiredOwner}`);
    }
    const nextOwner = requiredOwner ?? owner ?? null;
    return this.database.transaction(() => {
      const leaseNonce = this.nonce();
      const result = this.database.handle
        .prepare(
          `UPDATE ownership
           SET owner = COALESCE(?, owner), handoff_state = ?, lease_nonce = ?,
               target_owner = CASE WHEN ? IN ('HERDR_OWNED', 'CROOK_OWNED') THEN NULL ELSE target_owner END,
               runtime_fence = CASE WHEN ? = 'HERDR_OWNED' THEN NULL ELSE runtime_fence END,
               last_error = NULL, updated_at = ?
           WHERE conversation_id = ? AND handoff_state = ? AND ownership_epoch = ?
             AND lease_nonce = ?`,
        )
        .run(
          nextOwner,
          nextState,
          leaseNonce,
          nextState,
          nextState,
          this.now(),
          authorization.conversationId,
          authorization.expectedState,
          authorization.ownershipEpoch,
          authorization.leaseNonce,
        );
      const applied = result.changes === 1;
      this.log({
        conversationId: authorization.conversationId,
        epoch: authorization.ownershipEpoch,
        expectedState: authorization.expectedState,
        fromState: authorization.expectedState,
        toState: nextState,
        message: applied
          ? 'Ownership state transitioned'
          : 'Ownership transition compare-and-swap failed',
        applied,
      });
      return {
        applied,
        authorization:
          applied && isLeaseState(nextState)
            ? { ...authorization, expectedState: nextState, leaseNonce }
            : null,
      };
    });
  }

  setRuntimeFence(
    authorization: OwnershipLease,
    runtimeFence: unknown | null,
  ): OwnershipTransitionResult {
    return this.updateAuthorizedOwnership(authorization, {
      runtimeFence: serialize(runtimeFence),
      message: runtimeFence === null ? 'Runtime fence cleared' : 'Runtime fence persisted',
    });
  }

  updateTransferBinding(
    authorization: OwnershipLease,
    update: AgentBindingUpdate & { paneId?: string | null; terminalId?: string | null },
  ): OwnershipTransitionResult {
    return this.database.transaction(() => {
      const ownership = this.updateAuthorizedOwnership(authorization, {
        ...(update.paneId !== undefined ? { paneId: update.paneId } : {}),
        ...(update.terminalId !== undefined ? { terminalId: update.terminalId } : {}),
        message: 'Transfer binding updated',
      });
      if (!ownership.applied || !ownership.authorization) return ownership;
      this.updateBindingRow(authorization.conversationId, update);
      return ownership;
    });
  }

  async isAuthorized(authorization: OwnershipLease): Promise<boolean> {
    if (!isLeaseState(authorization.expectedState)) return false;
    const row = this.database.handle
      .prepare(
        `SELECT 1 FROM ownership
         WHERE conversation_id = ? AND handoff_state = ? AND ownership_epoch = ?
           AND lease_nonce = ?`,
      )
      .get(
        authorization.conversationId,
        authorization.expectedState,
        authorization.ownershipEpoch,
        authorization.leaseNonce,
      );
    return row !== undefined;
  }

  authorization(conversationId: string): OwnershipLease | null {
    const row = this.row(conversationId);
    if (!row || !isLeaseState(row.handoff_state)) return null;
    return authorizationFromRow(row);
  }

  async enterRecovery(authorization: OwnershipLease, diagnostic: HandoffDiagnostic): Promise<void> {
    this.enterFailure(authorization, failureStateFor(diagnostic), diagnostic);
  }

  enterFailure(
    authorization: OwnershipLease,
    state: FailureState,
    diagnostic: HandoffDiagnostic,
  ): boolean {
    if (!canTransition(authorization.expectedState, state)) {
      throw new Error(`Invalid ownership transition: ${authorization.expectedState} -> ${state}`);
    }
    return this.database.transaction(() => {
      const current = this.row(authorization.conversationId);
      const result = this.database.handle
        .prepare(
          `UPDATE ownership
           SET handoff_state = ?, lease_nonce = ?, last_error = ?, updated_at = ?
           WHERE conversation_id = ? AND handoff_state = ? AND ownership_epoch = ?
             AND lease_nonce = ?`,
        )
        .run(
          state,
          this.nonce(),
          JSON.stringify(diagnostic),
          this.now(),
          authorization.conversationId,
          authorization.expectedState,
          authorization.ownershipEpoch,
          authorization.leaseNonce,
        );
      const applied = result.changes === 1;
      this.log({
        conversationId: authorization.conversationId,
        epoch: authorization.ownershipEpoch,
        expectedState: authorization.expectedState,
        fromState: current?.handoff_state ?? null,
        toState: applied ? state : (current?.handoff_state ?? null),
        diagnostic,
        message: diagnostic.message,
        applied,
      });
      return applied;
    });
  }

  markFailure(
    expected: OwnershipRecord,
    state: FailureState,
    diagnostic: HandoffDiagnostic,
  ): boolean {
    if (!canTransition(expected.state, state)) {
      throw new Error(`Invalid ownership transition: ${expected.state} -> ${state}`);
    }
    return this.database.transaction(() => {
      const result = this.database.handle
        .prepare(
          `UPDATE ownership
           SET handoff_state = ?, lease_nonce = ?, last_error = ?, updated_at = ?
           WHERE conversation_id = ? AND owner = ? AND handoff_state = ?
             AND ownership_epoch = ? AND lease_nonce = ?`,
        )
        .run(
          state,
          this.nonce(),
          JSON.stringify(diagnostic),
          this.now(),
          expected.conversationId,
          expected.owner,
          expected.state,
          expected.ownershipEpoch,
          expected.leaseNonce,
        );
      const applied = result.changes === 1;
      this.log({
        conversationId: expected.conversationId,
        epoch: expected.ownershipEpoch,
        expectedState: expected.state,
        fromState: expected.state,
        toState: applied ? state : expected.state,
        diagnostic,
        message: diagnostic.message,
        applied,
      });
      return applied;
    });
  }

  /**
   * Returns a failed conversation to plain read-only Herdr observation.
   *
   * Recovery states are deliberately terminal for automatic transfer, but they must not be
   * terminal for the conversation itself: the caller has positively observed the native provider
   * running alone in the bound pane, which is the same evidence discovery uses to bind a new
   * conversation. Without this the pane's agent reappears as a duplicate and the failed
   * conversation lingers forever with no action that can clear it.
   */
  restoreHerdrOwnership(expected: OwnershipRecord, message: string): boolean {
    if (!isFailureState(expected.state)) return false;
    if (!canTransition(expected.state, 'HERDR_OWNED')) return false;
    return this.database.transaction(() => {
      const result = this.database.handle
        .prepare(
          `UPDATE ownership
           SET owner = 'herdr', handoff_state = 'HERDR_OWNED', lease_nonce = ?,
               target_owner = NULL, runtime_fence = NULL, last_error = NULL, updated_at = ?
           WHERE conversation_id = ? AND handoff_state = ? AND ownership_epoch = ?
             AND lease_nonce = ?`,
        )
        .run(
          this.nonce(),
          this.now(),
          expected.conversationId,
          expected.state,
          expected.ownershipEpoch,
          expected.leaseNonce,
        );
      const applied = result.changes === 1;
      this.log({
        conversationId: expected.conversationId,
        epoch: expected.ownershipEpoch,
        expectedState: expected.state,
        fromState: expected.state,
        toState: applied ? 'HERDR_OWNED' : expected.state,
        message,
        applied,
      });
      return applied;
    });
  }

  get(conversationId: string): OwnershipRecord | null {
    const row = this.row(conversationId);
    return row ? ownershipRecord(row) : null;
  }

  list(): OwnershipRecord[] {
    return (
      this.database.handle
        .prepare('SELECT * FROM ownership ORDER BY conversation_id')
        .all() as OwnershipRow[]
    ).map(ownershipRecord);
  }

  getBinding(conversationId: string): AgentBinding | null {
    const row = this.database.handle
      .prepare('SELECT * FROM agent_bindings WHERE conversation_id = ?')
      .get(conversationId) as AgentBindingRow | undefined;
    return row ? bindingRecord(row) : null;
  }

  listBindings(): AgentBinding[] {
    return (
      this.database.handle
        .prepare('SELECT * FROM agent_bindings ORDER BY conversation_id')
        .all() as AgentBindingRow[]
    ).map(bindingRecord);
  }

  snapshot(conversationId: string): OwnershipBindingRecord | null {
    const binding = this.getBinding(conversationId);
    const ownership = this.get(conversationId);
    return binding && ownership ? { binding, ownership } : null;
  }

  deleteBinding(conversationId: string): void {
    this.database.transaction(() => {
      this.database.handle
        .prepare('DELETE FROM agent_bindings WHERE conversation_id = ?')
        .run(conversationId);
    });
  }

  snapshots(): OwnershipBindingRecord[] {
    return this.listBindings().flatMap(binding => {
      const ownership = this.get(binding.conversationId);
      return ownership ? [{ binding, ownership }] : [];
    });
  }

  listForStartupReconciliation(): StartupReconciliationRecord[] {
    return this.snapshots().map(record => ({
      ...record,
      action: startupReconciliationAction(record.ownership.state),
      authorization: this.authorization(record.binding.conversationId),
    }));
  }

  updateBinding(conversationId: string, update: AgentBindingUpdate): boolean {
    return this.database.transaction(() => {
      const ownership = this.row(conversationId);
      if (!ownership || isLeaseState(ownership.handoff_state)) return false;
      return this.updateBindingRow(conversationId, update);
    });
  }

  updateNativeSession(conversationId: string, nativeSessionId: string): boolean {
    return this.updateBinding(conversationId, { nativeSessionId });
  }

  updateStandby(
    conversationId: string,
    update: {
      herdrSession?: string | null;
      standbyId?: string | null;
      standbyCapability?: string | null;
    },
  ): boolean {
    return this.updateBinding(conversationId, update);
  }

  updatePane(conversationId: string, paneId: string | null, terminalId: string | null): boolean {
    const result = this.database.handle
      .prepare(
        `UPDATE ownership SET current_pane_id = ?, observed_terminal_id = ?, lease_nonce = ?, updated_at = ?
         WHERE conversation_id = ? AND handoff_state NOT IN (
           'ACQUIRING', 'HERDR_DRAINING', 'STANDBY_STARTING', 'CROOK_STARTING',
           'CROOK_OWNED', 'RETURN_REQUESTED', 'CROOK_DRAINING', 'NATIVE_STARTING',
           'ROLLBACK_TO_HERDR'
         )`,
      )
      .run(paneId, terminalId, this.nonce(), this.now(), conversationId);
    return result.changes === 1;
  }

  handoffLog(conversationId: string): Array<{
    id: number;
    epoch: number;
    fromState: string | null;
    toState: string | null;
    diagnosticCode: string | null;
    message: string;
    details: Record<string, unknown> | null;
    applied: boolean;
    createdAt: number;
  }> {
    const rows = this.database.handle
      .prepare('SELECT * FROM handoff_log WHERE conversation_id = ? ORDER BY id')
      .all(conversationId) as HandoffLogRow[];
    return rows.map(row => ({
      id: row.id,
      epoch: row.ownership_epoch,
      fromState: row.from_state,
      toState: row.to_state,
      diagnosticCode: row.diagnostic_code,
      message: row.message,
      details: row.details ? (parseJson(row.details) as Record<string, unknown>) : null,
      applied: row.applied === 1,
      createdAt: row.created_at,
    }));
  }

  setProviderCursor(
    conversationId: string,
    provider: ProviderKind,
    version: number,
    cursor: unknown,
  ): void {
    this.database.handle
      .prepare(
        `INSERT INTO provider_cursors(conversation_id, provider, version, cursor, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(conversation_id) DO UPDATE SET
           provider = excluded.provider, version = excluded.version,
           cursor = excluded.cursor, updated_at = excluded.updated_at`,
      )
      .run(conversationId, provider, version, JSON.stringify(cursor), this.now());
  }

  providerCursor(
    conversationId: string,
  ): { provider: ProviderKind; version: number; cursor: unknown } | null {
    const row = this.database.handle
      .prepare('SELECT provider, version, cursor FROM provider_cursors WHERE conversation_id = ?')
      .get(conversationId) as
      | { provider: ProviderKind; version: number; cursor: string }
      | undefined;
    return row ? { ...row, cursor: parseJson(row.cursor) } : null;
  }

  private updateAuthorizedOwnership(
    authorization: OwnershipLease,
    update: {
      runtimeFence?: string | null;
      paneId?: string | null;
      terminalId?: string | null;
      message: string;
    },
  ): OwnershipTransitionResult {
    const leaseNonce = this.nonce();
    // Rewriting the pane observation — including clearing it — is an ordinary lease-held update.
    // It used to be refused unless both columns ended up non-null, which made losing a pane
    // unrecordable and left the conversation stuck holding a lease it could no longer update.
    const paneId = update.paneId === undefined ? authorization.paneId : update.paneId;
    const terminalId =
      update.terminalId === undefined ? authorization.terminalId : update.terminalId;
    const result = this.database.handle
      .prepare(
        `UPDATE ownership
         SET runtime_fence = CASE WHEN ? THEN ? ELSE runtime_fence END,
             current_pane_id = ?, observed_terminal_id = ?, lease_nonce = ?, updated_at = ?
         WHERE conversation_id = ? AND handoff_state = ? AND ownership_epoch = ?
           AND lease_nonce = ?`,
      )
      .run(
        update.runtimeFence !== undefined ? 1 : 0,
        update.runtimeFence ?? null,
        paneId,
        terminalId,
        leaseNonce,
        this.now(),
        authorization.conversationId,
        authorization.expectedState,
        authorization.ownershipEpoch,
        authorization.leaseNonce,
      );
    const applied = result.changes === 1;
    this.log({
      conversationId: authorization.conversationId,
      epoch: authorization.ownershipEpoch,
      expectedState: authorization.expectedState,
      fromState: authorization.expectedState,
      toState: authorization.expectedState,
      message: applied ? update.message : `${update.message} compare-and-swap failed`,
      applied,
    });
    return {
      applied,
      authorization: applied ? { ...authorization, leaseNonce, paneId, terminalId } : null,
    };
  }

  private updateBindingRow(conversationId: string, update: AgentBindingUpdate): boolean {
    const current = this.getBinding(conversationId);
    if (!current) return false;
    const result = this.database.handle
      .prepare(
        `UPDATE agent_bindings
           SET native_session_id = ?, canonical_cwd = ?, provider_home = ?,
              bypass_permissions = ?, herdr_session = ?, standby_id = ?,
              standby_capability = ?, updated_at = ?
         WHERE conversation_id = ?`,
      )
      .run(
        update.nativeSessionId ?? current.nativeSessionId,
        update.canonicalCwd ?? current.canonicalCwd,
        update.providerHome ?? current.providerHome,
        (update.bypassPermissions ?? current.bypassPermissions) ? 1 : 0,
        update.herdrSession === undefined ? current.herdrSession : update.herdrSession,
        update.standbyId === undefined ? current.standbyId : update.standbyId,
        update.standbyCapability === undefined
          ? current.standbyCapability
          : update.standbyCapability,
        this.now(),
        conversationId,
      );
    return result.changes === 1;
  }

  private row(conversationId: string): OwnershipRow | null {
    return (
      (this.database.handle
        .prepare('SELECT * FROM ownership WHERE conversation_id = ?')
        .get(conversationId) as OwnershipRow | undefined) ?? null
    );
  }

  private log(input: {
    conversationId: string;
    epoch: number;
    expectedState: string | null;
    fromState: string | null;
    toState: string | null;
    diagnostic?: HandoffDiagnostic | undefined;
    message: string;
    applied: boolean;
  }): void {
    this.database.handle
      .prepare(
        `INSERT INTO handoff_log(
           conversation_id, ownership_epoch, expected_state, from_state, to_state,
           diagnostic_code, message, details, applied, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.conversationId,
        input.epoch,
        input.expectedState,
        input.fromState,
        input.toState,
        input.diagnostic?.code ?? null,
        input.message,
        input.diagnostic?.details ? JSON.stringify(input.diagnostic.details) : null,
        input.applied ? 1 : 0,
        this.now(),
      );
  }
}

function ownershipRecord(row: OwnershipRow): OwnershipRecord {
  return {
    conversationId: row.conversation_id,
    owner: row.owner,
    state: row.handoff_state,
    targetOwner: row.target_owner,
    ownershipEpoch: row.ownership_epoch,
    leaseNonce: row.lease_nonce,
    paneId: row.current_pane_id,
    terminalId: row.observed_terminal_id,
    paneAttached: row.current_pane_id !== null,
    runtimeFence: row.runtime_fence ? parseJson(row.runtime_fence) : null,
    lastError: row.last_error ? (parseJson(row.last_error) as HandoffDiagnostic) : null,
    updatedAt: row.updated_at,
  };
}

function bindingRecord(row: AgentBindingRow): AgentBinding {
  return {
    conversationId: row.conversation_id,
    provider: row.provider,
    providerInstanceId: row.provider_instance_id,
    continuationKey: row.continuation_key,
    nativeSessionId: row.native_session_id,
    canonicalCwd: row.canonical_cwd,
    providerHome: row.provider_home,
    bypassPermissions: row.bypass_permissions === 1,
    herdrSession: row.herdr_session,
    standbyId: row.standby_id,
    standbyCapability: row.standby_capability,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Builds the lease a row currently carries, if it is in a lease-holding state.
 *
 * The pane columns are reported, not required. Requiring them meant a pane that moved, closed, or
 * was respawned by a Herdr restart destroyed the lease over a session Crook's runtime was still
 * driving, and the conversation was stranded in recovery with no process anywhere contending for
 * it. Concurrency is guarded by the epoch and nonce, which are unaffected by anything Herdr does.
 */
function authorizationFromRow(row: OwnershipRow): OwnershipLease | null {
  if (!isLeaseState(row.handoff_state)) return null;
  return {
    conversationId: row.conversation_id,
    expectedState: row.handoff_state,
    ownershipEpoch: row.ownership_epoch,
    leaseNonce: row.lease_nonce,
    paneId: row.current_pane_id,
    terminalId: row.observed_terminal_id,
  };
}

function ownerForStableState(state: OwnershipState): ControlOwner | null {
  if (state === 'HERDR_OWNED') return 'herdr';
  if (state === 'CROOK_OWNED') return 'crook';
  return null;
}

function failureStateFor(diagnostic: HandoffDiagnostic): FailureState {
  if (diagnostic.code === 'session_missing') return 'SESSION_MISSING';
  if (diagnostic.code === 'orphaned_pane') return 'ORPHANED_PANE';
  if (diagnostic.code === 'split_brain_detected') return 'SPLIT_BRAIN_DETECTED';
  return 'RECOVERY_REQUIRED';
}

function serialize(value: unknown): string | null {
  return value === null ? null : JSON.stringify(value);
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}
