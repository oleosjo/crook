import type { PaneAgentState } from '@crook/shared';
import type { AgentSession, ProviderResumeCursor } from '../types.ts';
import type { HerdrTransferClient } from './herdr-clients.ts';
import {
  type CaptureFenceInput,
  captureNativeProcessFence,
  detectUnexpectedNativeProcess,
  type HandoffDiagnostic,
  inspectNativeExit,
  type LeaseAuthorizer,
  localProcfs,
  type NativeProcessFence,
  type ProcfsReader,
  revalidateNativeProcessFence,
  type SafetyResult,
  type ShellFence,
  type TransferAuthorization,
} from './process-fence.ts';
import {
  type AgentBinding,
  type BeginTransferInput,
  type OwnershipBindingRecord,
  type OwnershipLease,
  type OwnershipRecord,
  type OwnershipTransitionResult,
  paneBoundLease,
  type StartupReconciliationRecord,
} from './store.ts';

export interface RecoveryRecorder {
  enterRecovery(authorization: OwnershipLease, diagnostic: HandoffDiagnostic): Promise<void>;
}

/**
 * The lease check the coordinator itself performs, which is about the lease and not about a pane.
 *
 * Deliberately wider than {@link LeaseAuthorizer}: that one belongs to the process fence, which
 * cannot inspect a pane that is not bound. Whether the epoch and nonce Crook holds are still
 * current is answerable either way, and making a missing pane fail it would put the pane back in
 * the lease by the back door.
 */
export interface OwnershipAuthorizer {
  isAuthorized(lease: OwnershipLease): Promise<boolean>;
}

export interface StopOptions {
  pollIntervalMs?: number | undefined;
  pollsPerAttempt?: number | undefined;
  /** Polls spent waiting for Herdr to put the expected shell back in the foreground after the
   * provider is gone. Separate from `pollsPerAttempt` because it waits on Herdr's refresh, not on
   * the provider. */
  shellSettlePolls?: number | undefined;
  sleep?: ((milliseconds: number) => Promise<void>) | undefined;
}

export interface StandbyLaunch {
  executable: string;
  argv: string[];
}

export interface ManagedOwnershipSource {
  activateSession(session: AgentSession): Promise<void>;
  deactivateSession(reason?: 'handoff'): Promise<void>;
}

export interface TransferReadiness {
  status: 'idle' | 'working' | 'blocked' | 'done' | 'unknown';
  pendingInteractions?: number | undefined;
}

export type OwnershipPresence =
  | 'native'
  | 'standby'
  | 'crook_runtime'
  | 'native_and_crook'
  | 'missing'
  | 'ambiguous';

export interface ConfirmedNativeBinding {
  paneId: string;
  terminalId: string;
  nativeSessionId: string;
  runtimeFence?: unknown;
}

/**
 * Where the native CLI was just relaunched, and with which session on its command line.
 *
 * The return handoff always launches into a *fresh* pane, so the pane the binding is about to move
 * to is not knowable from the authorization — that still names the standby pane being closed. It
 * has to come back from the relaunch itself, and it has to reach {@link
 * OwnershipCoordinatorDependencies.waitForNative}, which verifies exactly this claim.
 */
export interface NativeRelaunch {
  paneId: string;
  terminalId: string;
  nativeSessionId: string;
}

export interface CapturedProviderState {
  nativeSessionId: string;
  cursor: ProviderResumeCursor;
  runtimeFence?: unknown;
}

export interface OwnershipCoordinatorStore extends OwnershipAuthorizer, RecoveryRecorder {
  snapshot(conversationId: string): OwnershipBindingRecord | null;
  get(conversationId: string): OwnershipRecord | null;
  beginTransfer(input: BeginTransferInput): OwnershipLease | null;
  transition(
    authorization: OwnershipLease,
    nextState: OwnershipRecord['state'],
    owner?: OwnershipRecord['owner'],
  ): OwnershipTransitionResult;
  updateTransferBinding(
    authorization: OwnershipLease,
    update: {
      nativeSessionId?: string;
      canonicalCwd?: string;
      providerHome?: string;
      bypassPermissions?: boolean;
      herdrSession?: string | null;
      standbyId?: string | null;
      standbyCapability?: string | null;
      paneId?: string | null;
      terminalId?: string | null;
    },
  ): OwnershipTransitionResult;
  setRuntimeFence(
    authorization: OwnershipLease,
    runtimeFence: unknown | null,
  ): OwnershipTransitionResult;
  providerCursor(
    conversationId: string,
  ): { provider: NativeProcessFence['provider']; version: number; cursor: unknown } | null;
  setProviderCursor(
    conversationId: string,
    provider: NativeProcessFence['provider'],
    version: number,
    cursor: unknown,
  ): void;
  listForStartupReconciliation(): StartupReconciliationRecord[];
  enterFailure(
    authorization: OwnershipLease,
    state: 'RECOVERY_REQUIRED' | 'ORPHANED_PANE' | 'SPLIT_BRAIN_DETECTED',
    diagnostic: HandoffDiagnostic,
  ): boolean;
  markFailure(
    expected: OwnershipRecord,
    state: 'RECOVERY_REQUIRED' | 'ORPHANED_PANE' | 'SPLIT_BRAIN_DETECTED',
    diagnostic: HandoffDiagnostic,
  ): boolean;
}

export interface OwnershipCoordinatorDependencies {
  store: OwnershipCoordinatorStore;
  source(conversationId: string): ManagedOwnershipSource;
  readiness(conversationId: string): Promise<TransferReadiness>;
  resumeProvider(
    binding: AgentBinding,
    cursor: ProviderResumeCursor | null,
    authorization: OwnershipLease,
  ): Promise<AgentSession>;
  captureProviderState(
    conversationId: string,
    authorization: OwnershipLease,
  ): Promise<CapturedProviderState>;
  standbyLaunch(
    binding: AgentBinding,
    authorization: OwnershipLease,
  ): Promise<StandbyLaunch> | StandbyLaunch;
  waitForStandby(
    binding: AgentBinding,
    authorization: OwnershipLease,
  ): Promise<{ standbyId: string; runtimeFence?: unknown }>;
  resumeNative(binding: AgentBinding, authorization: OwnershipLease): Promise<NativeRelaunch>;
  waitForNative(
    binding: AgentBinding,
    authorization: OwnershipLease,
    relaunch: NativeRelaunch,
  ): Promise<ConfirmedNativeBinding>;
  inspectOwnership(record: OwnershipBindingRecord): Promise<OwnershipPresence>;
  runtimeFence?(session: AgentSession): unknown;
  /** Timing for the native stop during acquisition. Defaults are in {@link stopNativeCli}. */
  stopOptions?: StopOptions | undefined;
}

export interface ReconciliationResult {
  conversationId: string;
  action: StartupReconciliationRecord['action'];
  state: OwnershipRecord['state'];
}

interface StopStep {
  keys: string[];
  /**
   * Polls to spend watching for an exit after this step, when the step is not the one expected to
   * cause it. Left unset the step gets the caller's full per-attempt budget.
   */
  polls?: number;
}

/**
 * Both CLIs quit on a *rapid* second Ctrl+C and treat a slow one as a fresh interrupt. Sending the
 * presses as separate attempts put the exit-confirmation poll between them, so the CLI reset its
 * window every time and no transfer to Crook could ever stop the native process. Each attempt now
 * sends the pair in one keystroke burst.
 *
 * The burst only reaches the CLI's exit path from its idle input box. An open prompt — a permission
 * dialog, a question — owns the keyboard and swallows Ctrl+C without dismissing itself, so a
 * takeover requested against a blocked agent spent every attempt on a CLI that was never going to
 * quit. Escape is what closes the prompt, and it leads: it costs a short poll against an idle agent
 * and is the difference between working and not against a blocked one.
 */
const STOP_SEQUENCES: Record<NativeProcessFence['provider'], StopStep[]> = {
  claude: [
    { keys: ['escape'], polls: 3 },
    { keys: ['ctrl+c', 'ctrl+c'] },
    { keys: ['ctrl+c', 'ctrl+c'] },
  ],
  opencode: [
    { keys: ['escape'], polls: 3 },
    { keys: ['ctrl+c', 'ctrl+c'] },
    { keys: ['ctrl+c', 'ctrl+c'] },
  ],
};

export class OwnershipCoordinator {
  private readonly procfs: ProcfsReader;

  constructor(
    private readonly client: HerdrTransferClient,
    private readonly authorizer: OwnershipAuthorizer,
    private readonly recovery: RecoveryRecorder,
    procfs: ProcfsReader = localProcfs,
    private readonly dependencies?: OwnershipCoordinatorDependencies,
  ) {
    this.procfs = procfs;
  }

  async transferToCrook(conversationId: string): Promise<SafetyResult<OwnershipRecord>> {
    const dependencies = this.requireDependencies();
    const snapshot = dependencies.store.snapshot(conversationId);
    if (!snapshot) return rejected('conflict', 'The ownership binding does not exist');
    if (snapshot.ownership.owner !== 'herdr' || snapshot.ownership.state !== 'HERDR_OWNED') {
      return rejected('conflict', 'The conversation is already owned or transferring');
    }
    const readiness = await this.readiness(conversationId);
    if (!readiness.ok) return readiness;
    const authorization = dependencies.store.beginTransfer({
      conversationId,
      expectedOwner: snapshot.ownership.owner,
      expectedState: snapshot.ownership.state,
      expectedEpoch: snapshot.ownership.ownershipEpoch,
      expectedLeaseNonce: snapshot.ownership.leaseNonce,
      nextState: 'ACQUIRING',
      targetOwner: 'crook',
    });
    if (!authorization) return rejected('conflict', 'The ownership lease changed');

    let current = authorization;
    let session: AgentSession | null = null;
    try {
      const captured = await this.captureNativeProcess({
        authorization: this.requirePane(current),
        provider: snapshot.binding.provider,
        nativeSessionId: snapshot.binding.nativeSessionId,
        cwd: snapshot.binding.canonicalCwd,
      });
      if (!captured.ok) {
        if (captured.disposition === 'rejected') {
          this.applyTransition(current, 'HERDR_OWNED', 'herdr');
        }
        return captured;
      }
      current = this.requireAuthorization(
        dependencies.store.setRuntimeFence(current, captured.value),
        'persist native process fence',
      );
      // The argv Crook just fenced is the last chance to learn how the native CLI was started. It
      // is recorded on the binding rather than the fence because the fence is cleared on the way
      // back to Herdr, and the return is exactly when the flag has to be reproduced.
      current = this.requireAuthorization(
        dependencies.store.updateTransferBinding(current, {
          bypassPermissions: captured.value.bypassPermissions,
        }),
        'persist native permission posture',
      );
      current = this.requireAuthorization(
        dependencies.store.transition(current, 'HERDR_DRAINING'),
        'enter native drain',
      );
      const shell = await this.stopNativeCli(
        { ...captured.value, authorization: this.requirePane(current) },
        dependencies.stopOptions ?? {},
      );
      if (!shell.ok) {
        // A rejected stop is a native CLI that is still running and still Herdr's, so the drain
        // has to be undone rather than escalated. Nothing was relaunched because nothing died:
        // the rollback here is two rows, not the `rollbackToHerdr` path, which resumes the
        // provider into a fresh pane and would put a second CLI on the session.
        if (shell.disposition === 'rejected' && !this.restoreHerdrOwnership(current)) {
          return this.recover(current, {
            code: 'mutation_failed',
            message: 'The native CLI would not stop and Herdr ownership could not be restored',
            details: { cause: shell.diagnostic.message },
          });
        }
        return shell;
      }

      current = this.requireAuthorization(
        dependencies.store.transition(current, 'STANDBY_STARTING'),
        'enter standby startup',
      );
      const launch = await dependencies.standbyLaunch(snapshot.binding, current);
      const launched = await this.launchStandby(this.requirePane(current), shell.value, launch);
      if (!launched.ok) return launched;
      await this.requireCurrentLease(current);
      const standby = await dependencies.waitForStandby(snapshot.binding, current);
      current = this.requireAuthorization(
        dependencies.store.updateTransferBinding(current, { standbyId: standby.standbyId }),
        'persist standby identity',
      );
      if (standby.runtimeFence !== undefined) {
        current = this.requireAuthorization(
          dependencies.store.setRuntimeFence(current, standby.runtimeFence),
          'persist standby fence',
        );
      }

      current = this.requireAuthorization(
        dependencies.store.transition(current, 'CROOK_STARTING'),
        'enter Crook runtime startup',
      );
      const clear = await this.checkForSplitBrain(current, snapshot.binding.provider);
      if (!clear.ok) return clear;
      await this.requireCurrentLease(current);
      const cursor = dependencies.store.providerCursor(conversationId);
      session = await dependencies.resumeProvider(
        snapshot.binding,
        cursor && cursor.provider === snapshot.binding.provider
          ? { version: cursor.version, value: cursor.cursor }
          : null,
        current,
      );
      await this.requireCurrentLease(current);
      await dependencies.source(conversationId).activateSession(session);
      await this.requireCurrentLease(current);
      const resumeCursor = session.resumeCursor();
      dependencies.store.setProviderCursor(
        conversationId,
        snapshot.binding.provider,
        resumeCursor.version,
        resumeCursor.value,
      );
      current = this.requireAuthorization(
        dependencies.store.setRuntimeFence(
          current,
          dependencies.runtimeFence?.(session) ?? standby.runtimeFence ?? null,
        ),
        'persist Crook runtime fence',
      );
      const committed = dependencies.store.transition(current, 'CROOK_OWNED', 'crook');
      if (!committed.applied) throw new LeaseChangedError('commit Crook ownership');
      const record = dependencies.store.get(conversationId);
      if (!record) throw new Error('Ownership disappeared after commit');
      return { ok: true, value: record };
    } catch (error) {
      if (session) await session.stop('error').catch(() => {});
      return this.rollbackToHerdr(current, snapshot.binding, error);
    }
  }

  async transferToHerdr(conversationId: string): Promise<SafetyResult<OwnershipRecord>> {
    const dependencies = this.requireDependencies();
    const snapshot = dependencies.store.snapshot(conversationId);
    if (!snapshot) return rejected('conflict', 'The ownership binding does not exist');
    if (snapshot.ownership.owner !== 'crook' || snapshot.ownership.state !== 'CROOK_OWNED') {
      return rejected('conflict', 'The conversation is already owned or transferring');
    }
    // No readiness gate in this direction. Handing the agent back to its own TUI is the escape
    // hatch for everything Crook cannot show or fix, so the states most in need of it — a
    // conversation that errored mid-turn, one wedged in `working` with no stream behind it, one
    // holding a prompt Crook failed to render — were exactly the states the shared gate refused,
    // with "The agent must not be mid-turn to transfer" against an agent that had stopped being
    // anything. Nothing is lost by leaving: the cursor is captured first, the provider session is
    // stopped the way the interrupt button stops it, and the native CLI resumes the same session.
    const authorization = dependencies.store.beginTransfer({
      conversationId,
      expectedOwner: snapshot.ownership.owner,
      expectedState: snapshot.ownership.state,
      expectedEpoch: snapshot.ownership.ownershipEpoch,
      expectedLeaseNonce: snapshot.ownership.leaseNonce,
      nextState: 'RETURN_REQUESTED',
      targetOwner: 'herdr',
    });
    if (!authorization) return rejected('conflict', 'The ownership lease changed');

    let current = authorization;
    let providerStopped = false;
    try {
      await this.requireCurrentLease(current);
      // Capturing where the provider got to is an improvement on what is already recorded, not a
      // precondition for leaving. A source whose session died has nothing to report and throws
      // instead — which used to abort the return and strand the conversation in Crook, the one
      // place it could no longer be driven from. The binding's session id and the cursor last
      // written by the projector are then the best account of the session, and the native CLI
      // resumes from those.
      let provider: CapturedProviderState | null = null;
      try {
        provider = await dependencies.captureProviderState(conversationId, current);
      } catch (error) {
        console.warn(
          `[gateway] ${conversationId}: returning to Herdr without a provider capture: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      if (provider) {
        current = this.requireAuthorization(
          dependencies.store.updateTransferBinding(current, {
            nativeSessionId: provider.nativeSessionId,
          }),
          'persist provider session',
        );
        dependencies.store.setProviderCursor(
          conversationId,
          snapshot.binding.provider,
          provider.cursor.version,
          provider.cursor.value,
        );
        if (provider.runtimeFence !== undefined) {
          current = this.requireAuthorization(
            dependencies.store.setRuntimeFence(current, provider.runtimeFence),
            'persist provider runtime fence',
          );
        }
      }
      current = this.requireAuthorization(
        dependencies.store.transition(current, 'CROOK_DRAINING'),
        'enter Crook runtime drain',
      );
      await this.requireCurrentLease(current);
      await dependencies.source(conversationId).deactivateSession('handoff');
      providerStopped = true;
      await this.requireCurrentLease(current);
      current = this.requireAuthorization(
        dependencies.store.setRuntimeFence(current, null),
        'clear Crook runtime fence',
      );
      current = this.requireAuthorization(
        dependencies.store.transition(current, 'NATIVE_STARTING'),
        'enter native startup',
      );
      await this.requireCurrentLease(current);
      const relaunch = await dependencies.resumeNative(snapshot.binding, current);
      await this.requireCurrentLease(current);
      const native = await dependencies.waitForNative(snapshot.binding, current, relaunch);
      current = this.requireAuthorization(
        dependencies.store.updateTransferBinding(current, {
          nativeSessionId: native.nativeSessionId,
          paneId: native.paneId,
          terminalId: native.terminalId,
        }),
        'persist resumed native binding',
      );
      if (native.runtimeFence !== undefined) {
        current = this.requireAuthorization(
          dependencies.store.setRuntimeFence(current, native.runtimeFence),
          'persist native runtime fence',
        );
      }
      const committed = dependencies.store.transition(current, 'HERDR_OWNED', 'herdr');
      if (!committed.applied) throw new LeaseChangedError('commit Herdr ownership');
      const record = dependencies.store.get(conversationId);
      if (!record) throw new Error('Ownership disappeared after commit');
      return { ok: true, value: record };
    } catch (error) {
      if (!providerStopped) {
        const rolledBack = this.tryTransition(current, 'CROOK_OWNED', 'crook');
        if (rolledBack) return failureResult(error, 'Crook return was rolled back before shutdown');
      }
      return this.recover(current, mutationFailure('Return to Herdr became ambiguous', error));
    }
  }

  async reconcile(conversationId?: string): Promise<ReconciliationResult[]> {
    const dependencies = this.requireDependencies();
    const records = dependencies.store
      .listForStartupReconciliation()
      .filter(
        record => conversationId === undefined || record.binding.conversationId === conversationId,
      );
    const results: ReconciliationResult[] = [];
    for (const record of records) {
      await this.reconcileRecord(record);
      const current = dependencies.store.get(record.binding.conversationId);
      if (current) {
        results.push({
          conversationId: record.binding.conversationId,
          action: record.action,
          state: current.state,
        });
      }
    }
    return results;
  }

  async captureNativeProcess(
    input: Omit<CaptureFenceInput, 'client' | 'authorizer' | 'procfs'>,
  ): Promise<SafetyResult<NativeProcessFence>> {
    const result = await captureNativeProcessFence({
      ...input,
      client: this.client,
      authorizer: this.authorizer,
      procfs: this.procfs,
    });
    if (!result.ok) return this.recordFailure(input.authorization, result);
    return result;
  }

  async stopNativeCli(
    fence: NativeProcessFence,
    options: StopOptions = {},
  ): Promise<SafetyResult<ShellFence>> {
    const sleep =
      options.sleep ?? (milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)));
    const pollsPerAttempt = options.pollsPerAttempt ?? 20;
    const pollIntervalMs = options.pollIntervalMs ?? 100;
    const shellSettlePolls = options.shellSettlePolls ?? 50;
    for (const step of STOP_SEQUENCES[fence.provider]) {
      const stepPolls = step.polls ?? pollsPerAttempt;
      const valid = await revalidateNativeProcessFence({
        client: this.client,
        authorizer: this.authorizer,
        fence,
        procfs: this.procfs,
      });
      if (!valid.ok) return this.recordFailure(fence.authorization, valid);
      try {
        await this.client.request('pane.send_keys', {
          pane_id: fence.authorization.paneId,
          keys: step.keys,
        });
      } catch (error) {
        return this.recover(
          fence.authorization,
          mutationFailure('Native stop input failed', error),
        );
      }
      let exited = false;
      for (let poll = 0; poll < stepPolls && !exited; poll += 1) {
        const status = await inspectNativeExit({
          client: this.client,
          authorizer: this.authorizer,
          fence,
          procfs: this.procfs,
        });
        if (!status.ok) return this.recordFailure(fence.authorization, status);
        if (status.value.shell) return { ok: true, value: status.value.shell };
        exited = status.value.exited;
        if (!exited && poll + 1 < stepPolls) await sleep(pollIntervalMs);
      }
      // Waiting for the shell gets its own budget rather than whatever is left of the attempt.
      // Once the provider is gone the stop has already succeeded; all that remains is Herdr
      // noticing, and spending the same two seconds on both halves meant a slow refresh was
      // reported as a failed transfer against an agent that had in fact been stopped.
      if (exited) {
        for (let poll = 0; poll < shellSettlePolls; poll += 1) {
          await sleep(pollIntervalMs);
          const status = await inspectNativeExit({
            client: this.client,
            authorizer: this.authorizer,
            fence,
            procfs: this.procfs,
          });
          if (!status.ok) return this.recordFailure(fence.authorization, status);
          if (status.value.shell) return { ok: true, value: status.value.shell };
        }
        return this.recover(fence.authorization, {
          code: 'shell_ambiguous',
          message: 'The provider exited but the expected shell did not return to the foreground',
        });
      }
    }
    // Rejected, not recovered. Every step revalidates the fence before pressing anything, so a
    // sequence that runs out has proved the opposite of a lost agent: the same process Crook
    // fenced is still running, still in the foreground of its own pane, still exactly as
    // driveable from Herdr as it was before the takeover was asked for. Calling that recovery put
    // conversations nothing had touched into RECOVERY_REQUIRED for the crime of being busy.
    return rejected(
      'process_changed',
      "The terminal agent didn't respond — check for an open prompt",
      {
        pid: fence.pid,
        attempts: STOP_SEQUENCES[fence.provider].length,
      },
    );
  }

  async launchStandby(
    authorization: TransferAuthorization,
    shell: ShellFence,
    launch: StandbyLaunch,
  ): Promise<SafetyResult<{ launched: true }>> {
    const valid = await this.revalidateShell(authorization, shell);
    if (!valid.ok) return this.recordFailure(authorization, valid);
    const command = [launch.executable, ...launch.argv].map(shellQuote).join(' ');
    try {
      await this.client.request('pane.send_input', {
        pane_id: authorization.paneId,
        text: command,
        keys: ['Enter'],
      });
    } catch (error) {
      return this.recover(authorization, mutationFailure('Standby launch input failed', error));
    }
    return { ok: true, value: { launched: true } };
  }

  async reportStandby(input: {
    authorization: TransferAuthorization;
    source: string;
    agent: string;
    state: PaneAgentState;
    sessionId: string;
    message?: string | null | undefined;
    seq: number;
  }): Promise<SafetyResult<{ reported: true }>> {
    if (!(await this.authorizer.isAuthorized(input.authorization))) {
      return this.recover(input.authorization, {
        code: 'lease_stale',
        message: 'The standby report capability is stale',
      });
    }
    try {
      await this.client.request('pane.report_agent', {
        pane_id: input.authorization.paneId,
        source: input.source,
        agent: input.agent,
        state: input.state,
        agent_session_id: input.sessionId,
        message: input.message ?? null,
        seq: input.seq,
      });
    } catch (error) {
      // Reporting only paints the agent's state into the Herdr pane. Failing to paint it says
      // nothing about whether Crook still owns the agent — the provider runs under Crook's own
      // query, not in the pane — so this is rejected rather than recovered. Escalating it tore
      // down healthy Crook-owned conversations whenever the pane went away underneath standby:
      // the chat went to `error` mid-turn and could not be resumed except from Herdr.
      const diagnostic = mutationFailure('Standby status report failed', error);
      console.warn(
        `[gateway] ${input.authorization.conversationId}: ${diagnostic.message}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return { ok: false, disposition: 'rejected', diagnostic };
    }
    return { ok: true, value: { reported: true } };
  }

  async releaseStandby(input: {
    authorization: TransferAuthorization;
    source: string;
    agent: string;
    seq: number;
  }): Promise<SafetyResult<{ released: true }>> {
    if (!(await this.authorizer.isAuthorized(input.authorization))) {
      return this.recover(input.authorization, {
        code: 'lease_stale',
        message: 'The standby release capability is stale',
      });
    }
    try {
      await this.client.request('pane.release_agent', {
        pane_id: input.authorization.paneId,
        source: input.source,
        agent: input.agent,
        seq: input.seq,
      });
    } catch (error) {
      return this.recover(input.authorization, mutationFailure('Standby release failed', error));
    }
    return { ok: true, value: { released: true } };
  }

  async checkForSplitBrain(
    lease: OwnershipLease,
    provider: NativeProcessFence['provider'],
  ): Promise<SafetyResult<{ clear: true }>> {
    // A split brain is two processes on one session, and the only one Crook can see from here is a
    // native CLI in the bound pane. With no pane bound there is nothing to look at — not a clear
    // answer dressed up as a check, just nothing this particular instrument can observe.
    const authorization = paneBoundLease(lease);
    if (!authorization) return { ok: true, value: { clear: true } };
    const result = await detectUnexpectedNativeProcess({
      client: this.client,
      authorizer: this.authorizer,
      authorization,
      provider,
    });
    if (!result.ok) return this.recordFailure(authorization, result);
    return result;
  }

  /**
   * Whether the native agent can be taken over right now.
   *
   * Only acquisition asks. Taking control interrupts a session someone else is driving, so it
   * waits for a turn boundary; giving it back interrupts nothing that is not already Crook's to
   * end, and refusing it would leave the agent unreachable from either side.
   */
  private async readiness(conversationId: string): Promise<SafetyResult<{ ready: true }>> {
    let readiness: TransferReadiness;
    try {
      readiness = await this.requireDependencies().readiness(conversationId);
    } catch (error) {
      return rejected('observation_failed', 'Transfer readiness could not be established', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if ((readiness.pendingInteractions ?? 0) > 0) {
      return rejected('pending_interaction', 'Resolve pending interactions before transferring');
    }
    // No status gate. Taking control of a working agent stops it first — that is what the stop
    // sequence does — so being mid-turn is a cost the reader is asked to accept on the phone, not
    // a reason for the gateway to refuse. Refusing here also made the offer disagree with the
    // fence often enough to matter: three separate readings of "busy", any of which could be
    // stale, deciding whether a button existed.
    return { ok: true, value: { ready: true } };
  }

  private async rollbackToHerdr(
    authorization: OwnershipLease,
    binding: AgentBinding,
    cause: unknown,
  ): Promise<SafetyResult<never>> {
    const dependencies = this.requireDependencies();
    let current = authorization;
    try {
      if (!(await this.authorizer.isAuthorized(current))) {
        return failureResult(cause, 'Transfer lease changed during rollback', 'recovery_required');
      }
      if (current.expectedState === 'ACQUIRING') {
        const rollback = dependencies.store.transition(current, 'HERDR_OWNED', 'herdr');
        if (!rollback.applied) throw new LeaseChangedError('roll back acquisition');
        return failureResult(cause, 'Transfer was rejected before native shutdown');
      }
      if (current.expectedState !== 'ROLLBACK_TO_HERDR') {
        current = this.requireAuthorization(
          dependencies.store.transition(current, 'ROLLBACK_TO_HERDR'),
          'enter rollback',
        );
      }
      current = this.requireAuthorization(
        dependencies.store.transition(current, 'NATIVE_STARTING'),
        'enter rollback native startup',
      );
      await this.requireCurrentLease(current);
      const relaunch = await dependencies.resumeNative(binding, current);
      await this.requireCurrentLease(current);
      const native = await dependencies.waitForNative(binding, current, relaunch);
      current = this.requireAuthorization(
        dependencies.store.updateTransferBinding(current, {
          nativeSessionId: native.nativeSessionId,
          paneId: native.paneId,
          terminalId: native.terminalId,
        }),
        'persist rollback native binding',
      );
      const committed = dependencies.store.transition(current, 'HERDR_OWNED', 'herdr');
      if (!committed.applied) throw new LeaseChangedError('commit rollback');
      return failureResult(cause, 'Transfer failed and native ownership was restored');
    } catch (rollbackError) {
      return this.recover(current, {
        code: 'mutation_failed',
        message: 'Transfer failed and rollback could not be confirmed',
        details: {
          cause: errorMessage(cause),
          rollback: errorMessage(rollbackError),
        },
      });
    }
  }

  /**
   * Hands a draining conversation back to Herdr without touching the terminal.
   *
   * For the one failure that leaves the native CLI provably untouched: the state machine has no
   * edge from HERDR_DRAINING straight home, so this takes the same two hops startup reconciliation
   * takes when it finds a native process where a drain was recorded. A lease that moved underneath
   * is reported as a failure to restore rather than thrown, because the caller is already holding
   * one failure and recovery is the honest answer to two.
   */
  private restoreHerdrOwnership(current: OwnershipLease): boolean {
    const store = this.requireDependencies().store;
    try {
      const rollback = this.requireAuthorization(
        store.transition(current, 'ROLLBACK_TO_HERDR'),
        'classify an unstopped native CLI',
      );
      return store.transition(rollback, 'HERDR_OWNED', 'herdr').applied;
    } catch {
      return false;
    }
  }

  private async reconcileRecord(record: StartupReconciliationRecord): Promise<void> {
    const dependencies = this.requireDependencies();
    if (record.action === 'manual_recovery') return;
    let presence: OwnershipPresence;
    try {
      presence = await dependencies.inspectOwnership(record);
    } catch (error) {
      await this.reconcileFailure(record, {
        code: 'observation_failed',
        message: 'Startup ownership inspection failed',
        details: { error: errorMessage(error) },
      });
      return;
    }
    if (presence === 'ambiguous') {
      await this.reconcileFailure(record, {
        code: 'observation_failed',
        message: 'Startup ownership inspection was ambiguous',
      });
      return;
    }
    if (presence === 'missing') {
      await this.reconcileFailure(
        record,
        { code: 'orphaned_pane', message: 'The bound Herdr pane is missing' },
        'ORPHANED_PANE',
      );
      return;
    }
    if (presence === 'native_and_crook') {
      await this.reconcileFailure(
        record,
        {
          code: 'split_brain_detected',
          message: 'Native and Crook provider runtimes are both present',
        },
        'SPLIT_BRAIN_DETECTED',
      );
      return;
    }

    const authorization = record.authorization;
    switch (record.ownership.state) {
      case 'HERDR_OWNED':
        if (presence !== 'native') {
          dependencies.store.markFailure(record.ownership, 'RECOVERY_REQUIRED', {
            code: 'process_missing',
            message: 'Herdr ownership has no confirmed native provider process',
          });
        }
        return;
      case 'ACQUIRING':
        if (!authorization) return;
        this.applyTransition(authorization, 'HERDR_OWNED', 'herdr');
        return;
      case 'RETURN_REQUESTED':
        if (!authorization) return;
        this.applyTransition(authorization, 'CROOK_OWNED', 'crook');
        return;
      case 'HERDR_DRAINING':
        if (!authorization) return;
        if (presence === 'native') {
          const rollback = this.requireAuthorization(
            dependencies.store.transition(authorization, 'ROLLBACK_TO_HERDR'),
            'classify native drain rollback',
          );
          this.applyTransition(rollback, 'HERDR_OWNED', 'herdr');
          return;
        }
        await this.rollbackToHerdr(authorization, record.binding, new Error('Gateway restarted'));
        return;
      case 'STANDBY_STARTING':
        if (!authorization) return;
        if (presence === 'native') {
          const rollback = this.requireAuthorization(
            dependencies.store.transition(authorization, 'ROLLBACK_TO_HERDR'),
            'classify standby startup rollback',
          );
          this.applyTransition(rollback, 'HERDR_OWNED', 'herdr');
          return;
        }
        if (presence === 'standby') {
          await this.restoreCrookRuntime(record, authorization);
          return;
        }
        break;
      case 'CROOK_STARTING':
        if (authorization && presence === 'standby') {
          await this.restoreCrookRuntime(record, authorization);
          return;
        }
        break;
      case 'CROOK_OWNED':
        if (!authorization) return;
        if (presence === 'native') {
          await this.reconcileFailure(
            record,
            {
              code: 'split_brain_detected',
              message: 'A native provider process exists while Crook owns the conversation',
            },
            'SPLIT_BRAIN_DETECTED',
          );
          return;
        }
        if (presence === 'standby') {
          await this.restoreCrookRuntime(record, authorization);
          return;
        }
        if (presence === 'crook_runtime') return;
        break;
      case 'CROOK_DRAINING':
        if (authorization && presence === 'standby') {
          const starting = this.requireAuthorization(
            dependencies.store.transition(authorization, 'NATIVE_STARTING'),
            'resume return after restart',
          );
          await this.completeNativeStart(record.binding, starting, true);
          return;
        }
        break;
      case 'NATIVE_STARTING':
        if (authorization && presence === 'native') {
          await this.completeNativeStart(record.binding, authorization, false);
          return;
        }
        break;
      case 'ROLLBACK_TO_HERDR':
        if (authorization && presence === 'native') {
          this.applyTransition(authorization, 'HERDR_OWNED', 'herdr');
          return;
        }
        if (authorization && presence === 'standby') {
          const starting = this.requireAuthorization(
            dependencies.store.transition(authorization, 'NATIVE_STARTING'),
            'resume rollback after restart',
          );
          await this.completeNativeStart(record.binding, starting, true);
          return;
        }
        break;
    }
    await this.reconcileFailure(record, {
      code: 'observation_failed',
      message: `Persisted ${record.ownership.state} does not match observed ${presence}`,
    });
  }

  private async restoreCrookRuntime(
    record: StartupReconciliationRecord,
    authorization: OwnershipLease,
  ): Promise<void> {
    const dependencies = this.requireDependencies();
    let current = authorization;
    let session: AgentSession | null = null;
    try {
      if (current.expectedState !== 'CROOK_STARTING' && current.expectedState !== 'CROOK_OWNED') {
        current = this.requireAuthorization(
          dependencies.store.transition(current, 'CROOK_STARTING'),
          'resume Crook startup after restart',
        );
      }
      const clear = await this.checkForSplitBrain(current, record.binding.provider);
      if (!clear.ok) return;
      const cursor = dependencies.store.providerCursor(record.binding.conversationId);
      await this.requireCurrentLease(current);
      session = await dependencies.resumeProvider(
        record.binding,
        cursor && cursor.provider === record.binding.provider
          ? { version: cursor.version, value: cursor.cursor }
          : null,
        current,
      );
      await this.requireCurrentLease(current);
      await dependencies.source(record.binding.conversationId).activateSession(session);
      const sessionCursor = session.resumeCursor();
      dependencies.store.setProviderCursor(
        record.binding.conversationId,
        record.binding.provider,
        sessionCursor.version,
        sessionCursor.value,
      );
      current = this.requireAuthorization(
        dependencies.store.setRuntimeFence(current, dependencies.runtimeFence?.(session) ?? null),
        'persist restored runtime fence',
      );
      if (current.expectedState === 'CROOK_STARTING') {
        this.applyTransition(current, 'CROOK_OWNED', 'crook');
      }
    } catch (error) {
      if (session) await session.stop('error').catch(() => {});
      await this.recover(current, mutationFailure('Crook runtime reconciliation failed', error));
    }
  }

  private async completeNativeStart(
    binding: AgentBinding,
    authorization: OwnershipLease,
    shouldResume: boolean,
  ): Promise<void> {
    const dependencies = this.requireDependencies();
    let current = authorization;
    try {
      await this.requireCurrentLease(current);
      // Without a relaunch there is no fresh pane to point at: the CLI reconciliation found is the
      // one already in the bound pane, running whatever the binding last recorded — so that pane is
      // the subject, and this branch is only ever reached because reconciliation just saw a native
      // process in it.
      const relaunch = shouldResume
        ? await dependencies.resumeNative(binding, current)
        : { ...this.requirePane(current), nativeSessionId: binding.nativeSessionId };
      await this.requireCurrentLease(current);
      const native = await dependencies.waitForNative(binding, current, relaunch);
      current = this.requireAuthorization(
        dependencies.store.updateTransferBinding(current, {
          nativeSessionId: native.nativeSessionId,
          paneId: native.paneId,
          terminalId: native.terminalId,
        }),
        'persist reconciled native binding',
      );
      this.applyTransition(current, 'HERDR_OWNED', 'herdr');
    } catch (error) {
      await this.recover(current, mutationFailure('Native startup reconciliation failed', error));
    }
  }

  private async reconcileFailure(
    record: StartupReconciliationRecord,
    diagnostic: HandoffDiagnostic,
    state: 'RECOVERY_REQUIRED' | 'ORPHANED_PANE' | 'SPLIT_BRAIN_DETECTED' = 'RECOVERY_REQUIRED',
  ): Promise<void> {
    if (record.authorization) {
      this.requireDependencies().store.enterFailure(record.authorization, state, diagnostic);
      return;
    }
    this.requireDependencies().store.markFailure(record.ownership, state, diagnostic);
  }

  private requireDependencies(): OwnershipCoordinatorDependencies {
    if (!this.dependencies)
      throw new Error('Ownership coordinator dependencies are not configured');
    return this.dependencies;
  }

  /**
   * Narrows a lease to the pane it is about to act on, for the steps that cannot be done without
   * one: stopping a CLI with keystrokes, and launching standby into the shell it leaves behind.
   *
   * Taking control is pane work from end to end, so a conversation with no pane is not a takeover
   * Crook can perform. Throwing rolls the acquisition back to Herdr the same way any other
   * pre-shutdown failure does, which is the honest answer — not a claim that it worked.
   */
  private requirePane(lease: OwnershipLease): TransferAuthorization {
    const bound = paneBoundLease(lease);
    if (!bound) throw new PaneRequiredError();
    return bound;
  }

  private requireAuthorization(
    transition: OwnershipTransitionResult,
    operation: string,
  ): OwnershipLease {
    if (!transition.applied || !transition.authorization) throw new LeaseChangedError(operation);
    return transition.authorization;
  }

  private applyTransition(
    authorization: OwnershipLease,
    state: OwnershipRecord['state'],
    owner?: 'herdr' | 'crook',
  ): void {
    if (!this.requireDependencies().store.transition(authorization, state, owner).applied) {
      throw new LeaseChangedError(`transition to ${state}`);
    }
  }

  private tryTransition(
    authorization: OwnershipLease,
    state: OwnershipRecord['state'],
    owner?: 'herdr' | 'crook',
  ): boolean {
    try {
      return this.requireDependencies().store.transition(authorization, state, owner).applied;
    } catch {
      return false;
    }
  }

  private async requireCurrentLease(authorization: OwnershipLease): Promise<void> {
    if (!(await this.authorizer.isAuthorized(authorization))) {
      throw new LeaseChangedError('perform external ownership step');
    }
  }

  private async revalidateShell(
    authorization: TransferAuthorization,
    shell: ShellFence,
  ): Promise<SafetyResult<ShellFence>> {
    if (!(await this.authorizer.isAuthorized(authorization))) {
      return failed('lease_stale', 'The transfer lease is no longer current');
    }
    if (shell.paneId !== authorization.paneId || shell.terminalId !== authorization.terminalId) {
      return failed('terminal_replaced', 'The standby shell fence does not match the transfer');
    }
    try {
      const [pane, processResult] = await Promise.all([
        this.client.request('pane.get', { pane_id: authorization.paneId }),
        this.client.request('pane.process_info', { pane_id: authorization.paneId }),
      ]);
      const processInfo = processResult.process_info;
      if (
        pane.pane.pane_id !== authorization.paneId ||
        processInfo.pane_id !== authorization.paneId
      ) {
        return failed('pane_moved', 'The Herdr pane identity changed before standby launch');
      }
      if (pane.pane.terminal_id !== authorization.terminalId) {
        return failed('terminal_replaced', 'The Herdr terminal changed before standby launch');
      }
      const shellAtForeground =
        processInfo.shell_pid === shell.shellPid &&
        processInfo.foreground_process_group_id === shell.shellPid &&
        (processInfo.foreground_processes ?? []).some(process => process.pid === shell.shellPid);
      if (!shellAtForeground || (processInfo.tty ?? null) !== shell.tty) {
        return failed('shell_ambiguous', 'The expected shell is no longer in the foreground');
      }
      const startTime = await this.procfs.processStartTime(shell.shellPid);
      if (!startTime) {
        return failed('process_identity_unavailable', 'The shell process identity is unavailable');
      }
      if (startTime !== shell.shellStartTime) {
        return failed('pid_reused', 'The shell PID was reused before standby launch');
      }
      if (!(await this.authorizer.isAuthorized(authorization))) {
        return failed('lease_stale', 'The transfer lease changed during shell inspection');
      }
      return { ok: true, value: shell };
    } catch (error) {
      return failed('observation_failed', 'Herdr shell inspection failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async recordFailure<T>(
    authorization: OwnershipLease,
    result: SafetyResult<T>,
  ): Promise<SafetyResult<never>> {
    if (result.ok) throw new Error('Cannot record a successful safety result');
    if (result.disposition === 'recovery_required') {
      await this.recovery.enterRecovery(authorization, result.diagnostic);
    }
    return result;
  }

  private async recover(
    authorization: OwnershipLease,
    diagnostic: HandoffDiagnostic,
  ): Promise<SafetyResult<never>> {
    await this.recovery.enterRecovery(authorization, diagnostic);
    return { ok: false, disposition: 'recovery_required', diagnostic };
  }
}

export function shellQuote(value: string): string {
  if (value.length === 0) return "''";
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function failed(
  code: HandoffDiagnostic['code'],
  message: string,
  details?: Record<string, unknown>,
): SafetyResult<never> {
  return {
    ok: false,
    disposition: 'recovery_required',
    diagnostic: { code, message, ...(details ? { details } : {}) },
  };
}

function mutationFailure(message: string, error: unknown): HandoffDiagnostic {
  return {
    code: 'mutation_failed',
    message,
    details: { error: error instanceof Error ? error.message : String(error) },
  };
}

function rejected(
  code: HandoffDiagnostic['code'],
  message: string,
  details?: Record<string, unknown>,
): SafetyResult<never> {
  return {
    ok: false,
    disposition: 'rejected',
    diagnostic: { code, message, ...(details ? { details } : {}) },
  };
}

function failureResult(
  error: unknown,
  message: string,
  disposition: 'rejected' | 'recovery_required' = 'rejected',
): SafetyResult<never> {
  return {
    ok: false,
    disposition,
    diagnostic: {
      code: error instanceof LeaseChangedError ? 'lease_stale' : 'mutation_failed',
      message,
      details: { error: errorMessage(error) },
    },
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

class PaneRequiredError extends Error {
  constructor() {
    super('No Herdr pane is bound to this conversation');
    this.name = 'PaneRequiredError';
  }
}

class LeaseChangedError extends Error {
  constructor(operation: string) {
    super(`Ownership lease changed while attempting to ${operation}`);
    this.name = 'LeaseChangedError';
  }
}
