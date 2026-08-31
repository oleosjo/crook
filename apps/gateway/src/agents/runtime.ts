import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { Conversation, ConversationControl, SessionSnapshot } from '@crook/shared';
import type { StandbyView } from '@crook/standby/protocol';
import type { AdapterEmitter } from '../adapters/types.ts';
import {
  ChatRegistry,
  type ControlTransferResult,
  type ConversationControlService,
  type PaneAttachResult,
} from '../chat/registry.ts';
import { ChatStore } from '../chat/store.ts';
import {
  type DiscoveredNativeSession,
  HerdrDiscovery,
  isUnresumableSessionId,
  nativeSessions,
  unresumableSessionId,
} from '../herdr.ts';
import type { CrookDatabase } from '../storage/database.ts';
import { ManagedAgentSource } from './managed-agent.ts';
import {
  type ConfirmedNativeBinding,
  type NativeRelaunch,
  OwnershipCoordinator,
  shellQuote,
} from './ownership/coordinator.ts';
import {
  createHerdrObserverClient,
  createHerdrTransferClient,
  type FullHerdrClient,
  type HerdrObserverClient,
} from './ownership/herdr-clients.ts';
import { HerdrObserver } from './ownership/herdr-observer.ts';
import {
  type HandoffDiagnostic,
  isProviderProcess,
  localProcfs,
  type ProviderKind,
} from './ownership/process-fence.ts';
import {
  type AgentBinding,
  type OwnershipBindingRecord,
  type OwnershipLease,
  type OwnershipRecord,
  SqliteOwnershipStore,
} from './ownership/store.ts';
import { createPaneCreationClient, HerdrPaneCreationService } from './pane-creation.ts';
import { ClaudeAgentDriver } from './providers/claude/driver.ts';
import { OpenCodeDriver } from './providers/opencode/driver.ts';
import { createDefaultAgentRuntimeRegistry } from './registry.ts';
import { StandbySocketServer } from './standby-server.ts';
import type { AgentSession, ProviderResumeCursor } from './types.ts';

/** Consecutive failed pane observations before a conversation is declared unobservable. */
const OBSERVATION_FAILURES_BEFORE_RECOVERY = 3;

/**
 * Attempts a failure gets at winning the compare-and-swap that records it. See
 * {@link ManagedGatewayRuntime.markRecovery} — the loop is for a row rewritten between the read and
 * the write, which cannot lose twice for any reason worth spinning on.
 */
const RECOVERY_WRITE_ATTEMPTS = 3;

/**
 * How long Herdr is given to attribute an agent to a pane whose CLI has already been confirmed.
 *
 * Never fatal — the argv check has already proved the CLI is there. This only keeps the handoff
 * from committing into the gap between a process existing and Herdr's screen-scraped detection
 * noticing it, which a reconciliation pass landing in that gap would read as a missing session.
 */
const HERDR_AGENT_SETTLE_MS = 3_000;

/**
 * How long a pane Crook has opened is treated as spoken for before discovery may claim it.
 *
 * Comfortably longer than the launch confirmation and settle it has to outlast, because the cost
 * of it being too short is a duplicate conversation and the cost of it being too long is a pane
 * Crook abandoned staying undiscovered for a few more seconds.
 */
const PANE_BINDING_GRACE_MS = 60_000;

/**
 * How long a Herdr-owned session may be absent from discovery before its conversation is dropped.
 *
 * Discovery is a screen scrape on a debounce, and it flaps: a pane mid-transfer, a provider
 * rewriting its session file, or one snapshot that simply missed an agent all read here as a
 * session that is gone. Acting on the first miss is what minted the conversations this grace
 * exists to prevent — bound off one sighting, failed on the next, and left behind as a row nothing
 * could recover and nothing would ever heal.
 */
const SESSION_MISSING_GRACE_MS = 30_000;

export interface ManagedGatewayRuntimeOptions {
  database: CrookDatabase;
  herdr: FullHerdrClient;
  standbySocketPath: string;
  standbyExecutable?: string;
  standbyArgPrefix?: string[];
  now?: () => number;
}

export class ManagedGatewayRuntime {
  readonly ownershipStore: SqliteOwnershipStore;
  readonly chatStore: ChatStore;
  readonly chatRegistry: ChatRegistry;
  readonly sources = new Map<string, ManagedAgentSource>();
  readonly coordinator: OwnershipCoordinator;
  readonly standby: StandbySocketServer;

  private readonly observerClient: HerdrObserverClient;
  private readonly paneCreation: HerdrPaneCreationService;
  private readonly providers;
  private readonly controlService: RuntimeControlService;
  private readonly discovery: HerdrDiscovery;
  private readonly standbyExecutable: string;
  private readonly standbyArgPrefix: string[];
  private readonly now: () => number;
  private readonly interruptPane: (paneId: string, provider: ProviderKind) => Promise<void>;
  private lastSnapshot: SessionSnapshot | null = null;
  private openCodeModels: string[] | null = null;
  /**
   * Panes Crook has opened but not yet bound, against the moment discovery looks at them.
   *
   * Creating the pane and recording it are necessarily separate: the pane has to exist before the
   * CLI can be launched into it, and the binding should not follow until the launch is confirmed.
   * Discovery runs on a debounce off pane events, and opening a tab and starting a CLI in it are
   * exactly that — so it reads the new pane mid-handoff, finds no binding claiming it, and mints a
   * second conversation for the agent it is in the middle of handing back. That is what put two of
   * every returned Claude on the phone. Held by pane id with an expiry, because a handoff that dies
   * between the two must not suppress discovery of that pane forever.
   */
  private readonly pendingPanes = new Map<string, number>();

  /**
   * When each Herdr-owned binding's native session was first missing from discovery.
   *
   * In memory rather than durable: a gateway restart re-reads the world from Herdr, and a session
   * that is still gone starts its grace again from the first pass after the restart.
   */
  private readonly sessionMissingSince = new Map<string, number>();
  /** Consecutive failed observations per conversation, cleared by the next one that succeeds. */
  private readonly observationFailures = new Map<string, number>();

  constructor(private readonly options: ManagedGatewayRuntimeOptions) {
    this.now = options.now ?? Date.now;
    const resolved = resolveStandbyBin(options.standbyExecutable, options.standbyArgPrefix);
    this.standbyExecutable = resolved.executable;
    this.standbyArgPrefix = resolved.argPrefix;
    this.ownershipStore = new SqliteOwnershipStore(options.database, this.now);
    this.chatStore = new ChatStore({ database: options.database, now: this.now });
    this.controlService = new RuntimeControlService(this);
    this.chatRegistry = new ChatRegistry(this.chatStore, this.controlService);
    this.observerClient = createHerdrObserverClient(options.herdr);
    this.paneCreation = new HerdrPaneCreationService(createPaneCreationClient(options.herdr));
    this.providers = createDefaultAgentRuntimeRegistry({
      claude: {
        driver: new ClaudeAgentDriver(),
        config: {
          id: 'default',
          continuationKey: 'claude-session-id',
          ...(process.env.CLAUDE_BIN ? { pathToClaudeCodeExecutable: process.env.CLAUDE_BIN } : {}),
          ...(process.env.CLAUDE_CONFIG_DIR
            ? { claudeConfigDir: process.env.CLAUDE_CONFIG_DIR }
            : {}),
        },
      },
      opencode: {
        driver: new OpenCodeDriver(),
        config: {
          id: 'default',
          continuationKey: 'opencode-session',
          bin: process.env.OPENCODE_BIN,
        },
      },
    });
    const transferClient = createHerdrTransferClient(options.herdr);
    // Stopping a Herdr-owned agent is a keystroke, not a claim: what the person at the keyboard
    // would press, which leaves ownership exactly where it was. Which key that is belongs to the
    // provider. Claude Code interrupts the turn on ctrl+c, but OpenCode binds ctrl+c to app_exit
    // and interrupts on escape — sending ctrl+c to it quit the CLI outright, which took the native
    // session with it and dropped the conversation into recovery for the crime of pressing Stop.
    this.interruptPane = async (paneId, provider) => {
      await transferClient.request('pane.send_keys', {
        pane_id: paneId,
        keys: [interruptKeyFor(provider)],
      });
    };
    let coordinator: OwnershipCoordinator;
    this.standby = new StandbySocketServer({
      socketPath: options.standbySocketPath,
      store: this.ownershipStore,
      coordinator: () => coordinator,
      view: id => this.standbyView(id),
      transferToHerdr: async id => {
        await this.controlService.transfer(id, 'herdr');
      },
    });
    this.chatStore.subscribe(event => {
      if (event.type === 'conversation') this.standby.publish(event.conversation.id);
      else this.standby.publish(event.conversation_id);
      // A user-initiated close must also drop the durable ownership binding, otherwise the next
      // Herdr discovery pass restores the very conversation the user just dismissed.
      if (event.type === 'removed' && event.reason === 'closed') {
        this.forgetManaged(event.conversation_id);
      }
    });
    coordinator = new OwnershipCoordinator(
      transferClient,
      this.ownershipStore,
      this.ownershipStore,
      localProcfs,
      {
        store: this.ownershipStore,
        source: id => this.requireSource(id),
        readiness: async id => this.readiness(id),
        resumeProvider: (binding, cursor) => this.resumeProvider(binding, cursor),
        captureProviderState: async id => this.requireSource(id).providerState(),
        standbyLaunch: (binding, authorization) => ({
          executable: this.standbyExecutable,
          argv: [
            ...this.standbyArgPrefix,
            ...standbyArgv(this.standby.socketPath, binding, authorization.ownershipEpoch),
          ],
        }),
        waitForStandby: (binding, authorization) =>
          this.standby.waitForHeartbeat(binding, authorization),
        resumeNative: (binding, authorization) => this.resumeNative(binding, authorization),
        waitForNative: (binding, _authorization, relaunch) => this.waitForNative(binding, relaunch),
        inspectOwnership: record => this.inspectOwnership(record),
        runtimeFence: session => ({ nativeSessionId: session.id }),
      },
    );
    this.coordinator = coordinator;
    this.discovery = new HerdrDiscovery(this.observerClient, snapshot =>
      this.reconcileSnapshot(snapshot),
    );
  }

  async start(): Promise<void> {
    let records = this.ownershipStore.snapshots();
    pruneUnboundProjections(
      this.chatStore,
      records.map(record => record.binding.conversationId),
    );
    records = this.ownershipStore.snapshots();
    for (const record of records) {
      if (record.binding.standbyId && record.binding.standbyCapability) continue;
      if (record.ownership.state === 'HERDR_OWNED') {
        this.ownershipStore.updateStandby(record.binding.conversationId, {
          standbyId: record.binding.standbyId ?? randomBytes(18).toString('base64url'),
          standbyCapability:
            record.binding.standbyCapability ?? randomBytes(32).toString('base64url'),
        });
      } else {
        this.markRecovery(record, {
          code: 'observation_failed',
          message: 'The durable Crook ownership binding has no standby capability',
        });
      }
    }
    for (const record of records) await this.ensureSource(record);
    await this.standby.start();
    await Promise.all(
      this.ownershipStore
        .snapshots()
        .filter(record => record.ownership.owner === 'crook')
        .map(record => {
          const authorization = this.ownershipStore.authorization(record.binding.conversationId);
          return authorization
            ? this.standby.waitForHeartbeat(record.binding, authorization).catch(() => null)
            : Promise.resolve(null);
        }),
    );
    const initial = await this.observerClient.request('session.snapshot', {});
    this.lastSnapshot = initial.snapshot;
    await this.coordinator.reconcile();
    await this.reconcileSnapshot(initial.snapshot);
    this.registerLaunchProfiles();
    await this.discovery.start();
  }

  async close(): Promise<void> {
    this.discovery.close();
    await this.chatRegistry.closeAll();
    await this.standby.close();
  }

  /**
   * The pane a conversation is being watched in, for a terminal that wants to attach to it.
   *
   * The gateway answers this rather than the phone remembering it, because the answer expires: an
   * agent's pane changes when it is moved or re-observed, and a phone that slept through that would
   * hold an address that now belongs to someone else's terminal. Null is a normal answer — a
   * Crook-owned agent need never have had a pane — and the caller has to say so rather than
   * substituting one.
   */
  observedPane(conversationId: string): string | null {
    return this.sources.get(conversationId)?.observedPane ?? null;
  }

  control(conversationId: string): ConversationControl | null {
    const record = this.ownershipStore.snapshot(conversationId);
    if (!record) return null;
    const state = record.ownership.state;
    if (isFailure(state)) {
      return {
        owner: record.ownership.owner,
        state: 'recovery_required',
        target: null,
        available_targets: [],
        // Five distinct failures share this one state, so the state alone never says which. The
        // diagnostic that put the conversation here is the difference between a dead end and
        // something the reader can act on.
        reason: record.ownership.lastError?.message ?? failureReason(state),
      };
    }
    if (state !== 'HERDR_OWNED' && state !== 'CROOK_OWNED') {
      return {
        owner: record.ownership.owner,
        state: 'transferring',
        target: record.ownership.targetOwner,
        available_targets: [],
      };
    }
    // Deliberately reads the source rather than requiring one. Resolving control is not a mutation
    // — the chat registry does it while projecting conversations, inside store transactions, and
    // on every read of a conversation — so a missing source has to mean "no transfer is on offer",
    // not an exception thrown through the projection. A source is restored on the next
    // reconciliation pass, and until then the honest answer is that Herdr owns it and Crook cannot
    // yet say whether it could take it.
    const available =
      state === 'HERDR_OWNED'
        ? this.sources.get(conversationId)?.hasTransferableObservation
          ? (['crook'] as const)
          : []
        : (['herdr'] as const);
    return {
      owner: record.ownership.owner,
      state: 'active',
      target: null,
      available_targets: [...available],
      // Presentation, not health: ownership is the row, so a Crook-owned conversation with no pane
      // is still `active` and still driveable. This is only what lets the phone say so.
      pane_attached: record.ownership.paneAttached,
    };
  }

  async transfer(
    conversationId: string,
    target: 'herdr' | 'crook',
  ): Promise<ControlTransferResult> {
    // Read before the transfer, because the transfer is what destroys the evidence: the stop
    // sequence answers whatever prompt the agent was blocked on and the native CLI writes that
    // rejection into its own transcript, so nothing Crook resumes afterwards still knows a prompt
    // was ever pending.
    const wasBlocked =
      target === 'crook' && this.chatStore.get(conversationId)?.status === 'blocked';
    const result =
      target === 'crook'
        ? await this.coordinator.transferToCrook(conversationId)
        : await this.coordinator.transferToHerdr(conversationId);
    if (result.ok && wasBlocked) this.sources.get(conversationId)?.noteInterruptedTurn();
    await this.refreshSource(conversationId).catch(() => {});
    if (result.ok)
      return {
        ok: true,
        control: this.control(conversationId) ?? recoveryControl(result.value.owner),
      };
    const code =
      result.disposition === 'recovery_required'
        ? 'recovery_required'
        : result.diagnostic.code === 'busy' || result.diagnostic.code === 'pending_interaction'
          ? 'busy'
          : 'conflict';
    return {
      ok: false,
      code,
      message: result.diagnostic.message,
      control: this.control(conversationId) ?? undefined,
    };
  }

  /**
   * Gives a Crook-owned conversation a pane back, by opening a fresh one and putting standby in it.
   *
   * Not a transfer and not a repair: ownership does not move, no epoch is spent, and the provider
   * session is never touched — the runtime kept driving it throughout. All that was lost was the
   * window onto it, so all this restores is the window, on exactly the path the return handoff
   * already uses to open panes.
   *
   * Both guards exist for the same reason. A pane may only be opened for a session Crook owns,
   * because standby is Crook's process and putting one where Herdr is driving is the split brain
   * the process fence exists to prevent; and only when there is no pane already, because a second
   * pane means a second standby on one session, which is that same fence violation reached from
   * the other side. The absence of a pane is read from the store rather than from whatever the
   * caller last saw, so two phones racing the button cannot both win.
   */
  async attachPane(conversationId: string): Promise<PaneAttachResult> {
    const record = this.ownershipStore.snapshot(conversationId);
    if (!record) {
      return { ok: false, code: 'conflict', message: 'Crook is no longer tracking this agent' };
    }
    if (record.ownership.owner !== 'crook' || record.ownership.state !== 'CROOK_OWNED') {
      return {
        ok: false,
        code: 'conflict',
        message: 'A pane can only be opened for a conversation Crook owns',
      };
    }
    if (record.ownership.paneAttached) {
      return { ok: false, code: 'conflict', message: 'This conversation already has a pane' };
    }
    const authorization = this.ownershipStore.authorization(conversationId);
    if (!authorization) {
      return { ok: false, code: 'busy', message: 'Ownership of this conversation is in motion' };
    }
    const binding = record.binding;
    const title =
      this.chatStore.get(conversationId)?.title?.trim() ||
      (binding.provider === 'claude' ? 'Claude' : 'OpenCode');
    let pane: { paneId: string; terminalId: string; workspaceId: string };
    try {
      pane = await this.paneCreation.create({ cwd: binding.canonicalCwd, title });
      this.markPanePending(pane.paneId);
    } catch (error) {
      // Herdr refusing to open a tab is worth saying out loud rather than raising: nothing has
      // changed, the conversation is exactly as driveable as it was, and the user can try again.
      return {
        ok: false,
        code: 'conflict',
        message: `Could not open a Herdr pane: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }
    try {
      const command = [
        this.standbyExecutable,
        ...this.standbyArgPrefix,
        ...standbyArgv(this.standby.socketPath, binding, authorization.ownershipEpoch),
      ]
        .map(shellQuote)
        .join(' ');
      await this.paneCreation.launch(pane.paneId, command);
      await this.standby.waitForHeartbeat(binding, authorization);
    } catch (error) {
      // The pane is Crook's own and holds nothing but a standby that never arrived, so leaving it
      // open would only leave the user a dead terminal to close by hand.
      await this.paneCreation.close(pane.paneId).catch(() => {});
      this.releasePanePending(pane.paneId);
      return {
        ok: false,
        code: 'conflict',
        message: `Could not start standby in the new pane: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }
    const bound = this.ownershipStore.updateTransferBinding(authorization, {
      paneId: pane.paneId,
      terminalId: pane.terminalId,
      herdrSession: pane.workspaceId,
    });
    if (!bound.applied) {
      await this.paneCreation.close(pane.paneId).catch(() => {});
      this.releasePanePending(pane.paneId);
      return {
        ok: false,
        code: 'busy',
        message: 'Ownership of this conversation changed while the pane was opening',
      };
    }
    await this.refreshSource(conversationId).catch(() => {});
    this.chatRegistry.refreshConversationControl(conversationId);
    return { ok: true };
  }

  /** Claims a freshly created pane until the binding catches up. See {@link pendingPanes}. */
  private markPanePending(paneId: string): void {
    this.pendingPanes.set(paneId, this.now() + PANE_BINDING_GRACE_MS);
  }

  private releasePanePending(paneId: string): void {
    this.pendingPanes.delete(paneId);
  }

  /**
   * The panes no discovered session may mint a binding for. Expired and now-bound entries are
   * dropped as they are read, so the map cannot accumulate panes from handoffs that died.
   */
  private unclaimablePanes(records: Iterable<OwnershipBindingRecord>): Set<string> {
    const now = this.now();
    for (const [paneId, expiresAt] of this.pendingPanes) {
      if (expiresAt <= now) this.pendingPanes.delete(paneId);
    }
    return unclaimablePanes(records, this.pendingPanes, now);
  }

  private async ensureSource(record: OwnershipBindingRecord): Promise<ManagedAgentSource> {
    const existing = this.sources.get(record.binding.conversationId);
    if (existing) return existing;
    const stored = this.chatStore.get(record.binding.conversationId);
    const conversation =
      stored ?? baseConversation(record.binding, record.ownership.owner, this.now());
    const sourceId = `managed:${record.binding.conversationId}`;
    const source = new ManagedAgentSource({
      sourceId,
      provider: record.binding.provider,
      conversation,
      emit: this.chatRegistry.emitterFor(sourceId),
      retainedConversations: this.chatStore
        .treeSnapshot(record.binding.conversationId)
        ?.nodes.map(node => node.conversation),
      paneAttached: record.ownership.paneAttached,
      cursorWriter: this.ownershipStore,
      crookFeatures: providerFeatures(record.binding.provider),
      interruptPane: this.interruptPane,
    });
    this.sources.set(record.binding.conversationId, source);
    try {
      await this.chatRegistry.registerSource(source);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('source already registered:')) {
        await this.chatRegistry.discardSource(sourceId);
        await this.chatRegistry.registerSource(source);
      } else {
        this.sources.delete(record.binding.conversationId);
        throw error;
      }
    }
    source.setControlMode(record.ownership.owner);
    return source;
  }

  private async refreshSource(conversationId: string): Promise<void> {
    const record = this.ownershipStore.snapshot(conversationId);
    if (!record) return;
    const source = await this.ensureSource(record);
    // Re-reported on every pass, in both directions, because this is the only thing that observes
    // it: the store derives `paneAttached` from `current_pane_id`, which reconciliation clears when
    // a pane vanishes and `attachPane` fills back in. The source turns it into the
    // `control.attach_pane` offer, and nothing else on it reads the flag — a pane is display, so
    // losing one costs the conversation nothing but its place on screen.
    source.setPaneAttached(record.ownership.paneAttached);
    if (record.ownership.state === 'HERDR_OWNED') {
      source.setControlMode('herdr');
      await this.attachObserver(record, source);
    } else if (record.ownership.state === 'CROOK_OWNED') {
      source.setControlMode('crook');
    } else {
      source.detachObserver();
    }
  }

  private async attachObserver(
    record: OwnershipBindingRecord,
    source: ManagedAgentSource,
  ): Promise<void> {
    const paneId = record.ownership.paneId;
    if (!paneId) return;
    if (source.observesPane(paneId)) return;
    const conversationId = record.binding.conversationId;
    // One failed read is not a broken pane. The observer now polls while a chat is open, so a
    // single timeout or a pane caught mid-repaint would otherwise be enough to drop a healthy
    // conversation into recovery, which only a human can undo.
    //
    // Counted per conversation rather than per observer, because a pane that cannot be read fails
    // the attach itself, and every failed attach is retried with a fresh observer on the next
    // pass. Held in the observer, the tally reset each time and a pane that answered nothing at
    // all — the one case this is here to notice — was retried forever instead of being reported.
    const countFailure = () => {
      const failures = (this.observationFailures.get(conversationId) ?? 0) + 1;
      this.observationFailures.set(conversationId, failures);
      if (failures < OBSERVATION_FAILURES_BEFORE_RECOVERY) return;
      this.markRecovery(record, {
        code: 'observation_failed',
        message: 'Herdr observer failed for the bound pane',
      });
    };
    const observer = new HerdrObserver(this.observerClient, {
      paneId,
      provider: record.binding.provider,
      // The store, not the record this pass happens to hold: an observer outlives many passes, and
      // the binding it is measuring against can be repointed by any of them.
      boundSessionId: () =>
        this.ownershipStore.snapshot(record.binding.conversationId)?.binding.nativeSessionId,
      onObservation: observation => {
        this.observationFailures.delete(conversationId);
        source.projectHerdrObservation(observation);
      },
      onError: () => countFailure(),
    });
    // A failed start leaves the source claiming nothing, so the next pass attaches again. The
    // failure still has to be counted here: `start` rejects outside the observer's own error
    // reporting, and it is the whole of what a dead pane does.
    await source.attachObserver(observer).catch(error => {
      countFailure();
      throw error;
    });
  }

  /**
   * Brings the durable bindings back in line with what Herdr is showing.
   *
   * Public because it is an entry point rather than an internal step: discovery drives it off every
   * pane event, `start()` calls it once with the first snapshot, and it is the pass that decides
   * what a vanished pane means.
   */
  async reconcileSnapshot(snapshot: SessionSnapshot): Promise<void> {
    this.lastSnapshot = snapshot;
    const discovered = nativeSessions(snapshot);
    const byNative = new Map(
      discovered.map(value => [`${value.provider}\0${value.nativeSessionId}`, value]),
    );
    this.followRotatedSessions(discovered);
    this.healFailedBindings(discovered);
    // Indexed once rather than re-read per discovered session. Discovery runs on a debounce off
    // every pane event, and the only thing this loop changes about the lookup is the binding it
    // mints, which it adds below — so a scan per session was the whole table, per pane, per event.
    const existing = this.ownershipStore.snapshots();
    const claimedPanes = this.unclaimablePanes(existing);
    const bySession = new Map(
      existing.map(value => [`${value.binding.provider}\0${value.binding.nativeSessionId}`, value]),
    );
    for (const session of discovered) {
      const sessionKey = `${session.provider}\0${session.nativeSessionId}`;
      let record = bySession.get(sessionKey);
      if (!record) {
        if (claimedPanes.has(session.paneId)) continue;
        const conversationId = `c_${randomBytes(18).toString('base64url')}`;
        this.ownershipStore.createBinding({
          conversationId,
          provider: session.provider,
          providerInstanceId: 'default',
          continuationKey: this.requireProvider(session.provider).continuationKey,
          nativeSessionId: session.nativeSessionId,
          canonicalCwd: canonicalPath(session.cwd),
          providerHome: providerHome(session.provider),
          owner: 'herdr',
          state: 'HERDR_OWNED',
          paneId: session.paneId,
          terminalId: session.terminalId,
          standbyId: randomBytes(18).toString('base64url'),
          standbyCapability: randomBytes(32).toString('base64url'),
        });
        claimedPanes.add(session.paneId);
        record = this.ownershipStore.snapshot(conversationId) ?? undefined;
        if (record) bySession.set(sessionKey, record);
      } else if (record.ownership.state === 'HERDR_OWNED') {
        this.ownershipStore.updatePane(
          record.binding.conversationId,
          session.paneId,
          session.terminalId,
        );
        record = this.ownershipStore.snapshot(record.binding.conversationId) ?? record;
      }
      // One conversation that cannot be restored must not stop the pass: everything after it in
      // this loop — and the whole health sweep below — is how the other conversations stay
      // faithful. A source that fails here is retried on the next pass.
      const bound = record;
      if (bound) {
        await this.ensureSource(bound).catch(error => {
          console.warn(
            `[gateway] ${bound.binding.conversationId}: could not restore managed source: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        });
      }
    }

    for (const record of this.ownershipStore.snapshots()) {
      const expected = byNative.get(
        `${record.binding.provider}\0${record.binding.nativeSessionId}`,
      );
      const panePresent =
        record.ownership.paneId !== null &&
        snapshot.panes.some(pane => pane.pane_id === record.ownership.paneId);
      const failedLaunch =
        record.binding.nativeSessionId.startsWith('pending:') &&
        record.ownership.state !== 'CROOK_STARTING';
      if (failedLaunch) {
        await this.deleteManaged(record.binding.conversationId);
        continue;
      }
      if (!panePresent) {
        // A pane is an observation, not the agent. While Crook owns the session it is the runtime
        // that drives it — the pane only ever held standby, which is display — so a pane the user
        // closed, that Herdr respawned across a restart, or that moved, subtracts nothing. Dropping
        // the conversation here was the single loudest version of the failure this whole redesign
        // exists to remove: a working agent, still promptable, deleted off the phone because the
        // desktop lost its window on it. The pane binding is cleared instead, which is what turns
        // `paneAttached` false and offers a fresh one.
        //
        // Herdr-owned is genuinely different and keeps the old outcome. There Herdr is the only
        // thing driving the agent, so the pane is not a view of the session — it *is* where the
        // session lives, and losing it really does mean losing the agent. A conversation already in
        // a failure state keeps it too: Crook stopped driving that one when it failed, so the pane
        // was the last thing left of it.
        if (record.ownership.owner !== 'crook' || isFailure(record.ownership.state)) {
          await this.deleteManaged(record.binding.conversationId);
          continue;
        }
        // Mid-handoff the pane belongs to a lease this pass does not hold, and the coordinator is
        // legitimately between closing the old pane and recording the new one. Recording pane loss
        // over the top of that would fight it; the handoff's own failure paths cover a pane that
        // really is gone.
        if (record.ownership.state !== 'CROOK_OWNED') continue;
        this.recordPaneLoss(record);
      }
      if (
        record.binding.nativeSessionId.startsWith('pending:') &&
        record.ownership.state === 'CROOK_STARTING'
      ) {
        continue;
      }
      // Failed bindings are included, so long as Herdr is still the owner. `healFailedBindings` has
      // already run this pass and declined to heal this one, and a Herdr-owned failure with no
      // session left in Herdr is the dead end this whole branch is about — including the ones an
      // earlier build already froze. Crook-owned failures are excluded: there the session is
      // Crook's own and was never Herdr's to discover.
      const herdrObserved =
        record.ownership.state === 'HERDR_OWNED' ||
        (record.ownership.owner === 'herdr' && isFailure(record.ownership.state));
      if (herdrObserved && !expected) {
        // Dropped rather than failed, once the absence has outlasted the grace. A Herdr-owned
        // conversation is an observation and nothing else: Crook has never driven it, its
        // transcript is a scrape of a pane that is no longer running the agent, and no state
        // machine can hand it back. `RECOVERY_REQUIRED` promised a recovery there was none of —
        // the row sat in the list reading as a resting agent with no transfer on offer, and the
        // only thing the user could do to it was close it by hand. If the pane really does still
        // hold that provider, discovery mints it fresh on the very next pass.
        if (this.sessionMissingFor(record.binding.conversationId) < SESSION_MISSING_GRACE_MS) {
          continue;
        }
        await this.deleteManaged(record.binding.conversationId);
        continue;
      }
      this.sessionMissingSince.delete(record.binding.conversationId);
      if (record.ownership.state === 'CROOK_OWNED') {
        const authorization = this.ownershipStore.authorization(record.binding.conversationId);
        if (authorization) {
          const split = await this.coordinator.checkForSplitBrain(
            authorization,
            record.binding.provider,
          );
          if (!split.ok && split.diagnostic.code === 'split_brain_detected') {
            await this.requireSource(record.binding.conversationId)
              .deactivateSession('handoff')
              .catch(() => {});
          }
        }
      }
      await this.refreshSource(record.binding.conversationId).catch(() => {});
      // Ownership can move without any chat mutation (recovery, split brain, reconciliation), and
      // the projection is what the phone reads. Re-derive it here so the list never advertises
      // control or actions the gateway would refuse.
      this.chatRegistry.refreshConversationControl(record.binding.conversationId);
    }
  }

  /**
   * Keeps a binding pointed at its pane when the provider rotates its native session id.
   *
   * Providers reallocate session ids on their own — resuming a transcript-less session, clearing,
   * or compacting all do it — while the same agent keeps running in the same pane. Discovery then
   * sees an unrecognised session and binds a second conversation to that pane, and the original
   * binding is marked `session_missing` in the same pass. That leaves a duplicate chat plus an
   * orphan no later pass can repair, because healing refuses a session another binding already
   * claims. Reassigning the existing binding first, before discovery gets to it, keeps one
   * conversation per pane and is the same substitution the return path already performs.
   */
  private followRotatedSessions(discovered: DiscoveredNativeSession[]): void {
    const claimed = new Set(
      this.ownershipStore
        .snapshots()
        .map(record => `${record.binding.provider}\0${record.binding.nativeSessionId}`),
    );
    for (const record of this.ownershipStore.snapshots()) {
      if (record.ownership.state !== 'HERDR_OWNED') continue;
      const bound = `${record.binding.provider}\0${record.binding.nativeSessionId}`;
      // Only the bound pane's own report settles this. Herdr remembers the last session reported
      // for every pane it has ever seen one in, on the word of the agent's integration hook, and a
      // pane that has since moved on still answers with it — so "the session is still out there
      // somewhere" was enough to stop a real rotation from being followed, and the stale pane then
      // won the binding through reconciliation's own pane update. What matters is whether the pane
      // this conversation is being watched in still reports the session it is bound to.
      const boundHere = discovered.some(
        value =>
          `${value.provider}\0${value.nativeSessionId}` === bound &&
          value.paneId === record.ownership.paneId,
      );
      if (boundHere) continue;
      const candidates = discovered.filter(
        value =>
          value.paneId === record.ownership.paneId && value.provider === record.binding.provider,
      );
      // Only an unambiguous replacement is followed. Anything else is left to the failure states,
      // which is where a genuinely lost session belongs — including a pane that has genuinely gone,
      // whose binding has no candidates here and is decided by the sweep below.
      const session = candidates.length === 1 ? candidates[0] : undefined;
      if (!session) continue;
      if (session.nativeSessionId === record.binding.nativeSessionId) continue;
      const key = `${session.provider}\0${session.nativeSessionId}`;
      if (claimed.has(key)) continue;
      this.ownershipStore.updateNativeSession(
        record.binding.conversationId,
        session.nativeSessionId,
      );
      claimed.delete(bound);
      claimed.add(key);
    }
  }

  /**
   * Returns failed conversations to read-only Herdr observation once the native provider is back
   * alone in the bound pane.
   *
   * Every recovery state is a statement about Crook's own bookkeeping, not about the agent. Once
   * Herdr reports the expected provider with a resumable session in the pane the binding already
   * points at, that bookkeeping can be rebuilt from exactly the evidence discovery trusts. Running
   * this before discovery also stops the pane's new session from being bound a second time, which
   * is how one failed transfer used to leave two conversations behind.
   */
  private healFailedBindings(discovered: DiscoveredNativeSession[]): void {
    // Keyed by owner, and seeded from *every* binding rather than only the healthy ones. A native
    // session id is unique per provider instance in the durable store, so a failed binding's row
    // reserves its session just as firmly as a healthy one's. Skipping them here let two failed
    // bindings on the same pane — the exact case this heals — race for one discovered session and
    // crash the gateway on a constraint violation at startup, before anything could repair it.
    const claimed = new Map(
      this.ownershipStore
        .snapshots()
        .map(record => [
          `${record.binding.provider}\0${record.binding.nativeSessionId}`,
          record.binding.conversationId,
        ]),
    );
    for (const record of this.ownershipStore.snapshots()) {
      if (!isFailure(record.ownership.state)) continue;
      if (this.sources.get(record.binding.conversationId)?.hasActiveSession) continue;
      // The pane is the whole evidence this repair rests on, and a binding can now legitimately
      // have none — pane loss under Crook clears the columns rather than failing the conversation.
      // That is not a case to heal: it is not a failure, and there is nothing to match against.
      if (record.ownership.paneId === null) continue;
      const session = discovered.find(
        value =>
          value.paneId === record.ownership.paneId && value.provider === record.binding.provider,
      );
      if (!session) continue;
      const key = `${session.provider}\0${session.nativeSessionId}`;
      const holder = claimed.get(key);
      if (holder !== undefined && holder !== record.binding.conversationId) continue;
      if (session.nativeSessionId !== record.binding.nativeSessionId) {
        claimed.delete(`${record.binding.provider}\0${record.binding.nativeSessionId}`);
        claimed.set(key, record.binding.conversationId);
        this.ownershipStore.updateNativeSession(
          record.binding.conversationId,
          session.nativeSessionId,
        );
      }
      this.ownershipStore.restoreHerdrOwnership(
        record.ownership,
        'Recovered: the native provider is running alone in the bound pane',
      );
    }
  }

  private registerLaunchProfiles(): void {
    this.chatRegistry.registerLaunchProfile({
      profile: { id: 'profile_01', label: 'OpenCode', icon: null },
      loadModels: () => this.loadOpenCodeModels(),
      launch: (input, context) => this.launchCrookOwned('opencode', input, context),
    });
    this.chatRegistry.registerLaunchProfile({
      profile: {
        id: 'profile_02',
        label: 'Claude',
        icon: null,
        models: ['sonnet', 'opus', 'fable', 'haiku'],
      },
      launch: (input, context) => this.launchCrookOwned('claude', input, context),
    });
  }

  private async launchCrookOwned(
    provider: ProviderKind,
    input: { cwd: string; title?: string | undefined; model?: string | undefined },
    context: { sourceId: string; conversationId: string; emit: AdapterEmitter },
  ): Promise<ManagedAgentSource> {
    const instance = this.requireProvider(provider);
    const cwd = canonicalPath(input.cwd);
    const title = input.title?.trim() || (provider === 'claude' ? 'Claude' : 'OpenCode');
    // Started before the pane, not after it, because it is the long pole and depends on none of
    // it: the provider runs as Crook's own child process, while the pane exists to hold standby.
    // Waiting for a tab to open and a shell to load its rc before even reaching for the provider
    // put two unrelated waits end to end. `opencode serve` takes a little over three seconds to
    // answer, which is now three seconds the pane work happens inside of.
    const starting = instance.createSession({
      conversationId: context.conversationId,
      cwd,
      title,
      ...(input.model ? { model: input.model } : {}),
    });
    // Claimed immediately so a provider that fails while the pane is still opening is a rejection
    // this function reports, not an unhandled rejection that takes the gateway down with it.
    const sessionResult = starting.then(
      session => ({ session, error: null }),
      (error: unknown) => ({ session: null, error }),
    );
    const pane = await this.paneCreation.create({ cwd, title }).catch(async error => {
      await abandonSession(sessionResult);
      throw error;
    });
    const standbyId = randomBytes(18).toString('base64url');
    const standbyCapability = randomBytes(32).toString('base64url');
    this.ownershipStore.createBinding({
      conversationId: context.conversationId,
      provider,
      providerInstanceId: instance.id,
      continuationKey: instance.continuationKey,
      nativeSessionId: `pending:${context.conversationId}`,
      canonicalCwd: cwd,
      providerHome: providerHome(provider),
      owner: 'crook',
      state: 'CROOK_STARTING',
      paneId: pane.paneId,
      terminalId: pane.terminalId,
      herdrSession: pane.workspaceId,
      standbyId,
      standbyCapability,
    });
    const authorization = this.ownershipStore.authorization(context.conversationId);
    if (!authorization) throw new Error('Could not authorize Crook-owned launch');
    const binding = this.ownershipStore.getBinding(context.conversationId);
    if (!binding) throw new Error('Crook-owned binding was not persisted');
    try {
      const command = [
        this.standbyExecutable,
        ...this.standbyArgPrefix,
        ...standbyArgv(this.standby.socketPath, binding, authorization.ownershipEpoch),
      ]
        .map(shellQuote)
        .join(' ');
      await this.paneCreation.launch(pane.paneId, command);
      await this.standby.waitForHeartbeat(binding, authorization);
      const conversation: Conversation = {
        ...baseConversation(binding, 'crook', this.now(), title),
        status: 'starting',
        features: [],
      };
      const source = new ManagedAgentSource({
        sourceId: context.sourceId,
        provider,
        conversation,
        emit: context.emit,
        cursorWriter: this.ownershipStore,
        crookFeatures: providerFeatures(provider),
        interruptPane: this.interruptPane,
        initialMode: 'crook',
        deferredStart: async () => {
          try {
            const started = await sessionResult;
            if (!started.session) throw started.error;
            const session = started.session;
            const updated = this.ownershipStore.updateTransferBinding(authorization, {
              nativeSessionId: session.id,
            });
            if (!updated.applied || !updated.authorization)
              throw new Error('Launch ownership lease changed');
            const launchAuthorization = updated.authorization;
            const cursor = session.resumeCursor();
            this.ownershipStore.setProviderCursor(
              context.conversationId,
              provider,
              cursor.version,
              cursor.value,
            );
            await source.activateSession(session);
            const fenced = this.ownershipStore.setRuntimeFence(launchAuthorization, {
              nativeSessionId: session.id,
            });
            if (!fenced.applied || !fenced.authorization)
              throw new Error('Launch runtime fence was not persisted');
            if (
              !this.ownershipStore.transition(fenced.authorization, 'CROOK_OWNED', 'crook').applied
            ) {
              throw new Error('Crook-owned launch could not be committed');
            }
            source.setControlMode('crook');
          } catch (error) {
            const current = this.ownershipStore.authorization(context.conversationId);
            if (current)
              await this.ownershipStore.enterRecovery(current, {
                code: 'mutation_failed',
                message: 'Crook-owned launch failed while booting its session',
                details: { error: error instanceof Error ? error.message : String(error) },
              });
            throw error;
          }
        },
      });
      this.sources.set(context.conversationId, source);
      return source;
    } catch (error) {
      // The provider was started ahead of the pane, so a pane that never arrives leaves a live
      // session — and, for OpenCode, a whole server — with nothing to attach it to.
      await abandonSession(sessionResult);
      const current = this.ownershipStore.authorization(context.conversationId);
      if (current)
        await this.ownershipStore.enterRecovery(current, {
          code: 'mutation_failed',
          message: 'Crook-owned launch failed after creating its standby pane',
          details: { error: error instanceof Error ? error.message : String(error) },
        });
      throw error;
    }
  }

  private async resumeProvider(binding: AgentBinding, cursor: ProviderResumeCursor | null) {
    const instance = this.requireProvider(binding.provider, binding.providerInstanceId);
    if (instance.continuationKey !== binding.continuationKey) {
      throw new Error('Provider continuation configuration does not match the durable binding');
    }
    return instance.resumeSession({
      conversationId: binding.conversationId,
      cwd: binding.canonicalCwd,
      nativeSessionId: resumableSessionId(binding, cursor),
      // Whatever the native CLI was started with. Crook adopts the session's permission posture
      // rather than imposing its own, so a bypassing agent is not suddenly prompting the phone.
      ...(binding.bypassPermissions ? { bypassPermissions: true } : {}),
      ...(cursor ? { cursor } : {}),
    });
  }

  private requireProvider(provider: ProviderKind, instanceId = 'default') {
    const instance = this.providers.instance(provider, instanceId);
    if (!instance)
      throw new Error(`Provider instance is not configured: ${provider}/${instanceId}`);
    return instance;
  }

  private requireSource(conversationId: string): ManagedAgentSource {
    const source = this.sources.get(conversationId);
    if (!source) throw new Error(`Managed source is not restored: ${conversationId}`);
    return source;
  }

  private readiness(conversationId: string) {
    const conversation = this.chatStore.get(conversationId);
    if (!conversation) throw new Error('Conversation projection is missing');
    const snapshot = this.chatStore.snapshot(conversationId);
    const pendingQuestions =
      snapshot?.parts.filter(part => part.type === 'question' && part.state === 'pending').length ??
      0;
    return {
      status:
        conversation.status === 'error' || conversation.status === 'starting'
          ? ('unknown' as const)
          : conversation.status,
      pendingInteractions: (snapshot?.pending_permissions.length ?? 0) + pendingQuestions,
    };
  }

  private async inspectOwnership(record: OwnershipBindingRecord) {
    const crookSide = this.sources.get(record.binding.conversationId)?.hasActiveSession ?? false;
    const pane = this.lastSnapshot?.panes.find(value => value.pane_id === record.ownership.paneId);
    if (!pane) {
      if (crookSide) return 'crook_runtime' as const;
      // A pane Crook cannot find is an orphan only when the pane was the agent. Under Herdr it was:
      // there is nothing else holding the session, so `missing` is the honest answer and startup
      // reconciliation is right to fail the binding.
      //
      // Under Crook it never was. Ownership is the row, the session id is in the binding, and what
      // reconciliation should do with a Crook-owned conversation whose pane is gone is exactly what
      // it does for one whose standby is up: resume the provider and hand the source a live
      // session. That is the `standby` branch — reported here for the restart it is really about,
      // a gateway that came back to a pane the user had closed in the meantime. Calling it
      // `missing` instead declared ORPHANED_PANE over a session nothing had ever stopped owning,
      // and the conversation came back needing recovery it did not need.
      return record.ownership.owner === 'crook' ? ('standby' as const) : ('missing' as const);
    }
    let native = false;
    try {
      const processInfo = (
        await this.options.herdr.request('pane.process_info', { pane_id: pane.pane_id })
      ).process_info;
      // Deliberately the same predicate the process fence uses. Startup reconciliation used to
      // match the provider name anywhere in the command line, which found the `--provider claude`
      // argument of Crook's own standby CLI and declared a split brain against the one process
      // that proves Crook still owns the pane.
      native = (processInfo.foreground_processes ?? []).some(process =>
        isProviderProcess(process, record.binding.provider),
      );
    } catch {
      return 'ambiguous' as const;
    }
    if (native && crookSide) return 'native_and_crook' as const;
    if (native) return 'native' as const;
    if (crookSide) return 'crook_runtime' as const;
    if (this.standby.isConnected(record.binding, record.ownership.ownershipEpoch))
      return 'standby' as const;
    return 'missing' as const;
  }

  /**
   * Hands the session back to Herdr by relaunching the native CLI in a *fresh* pane.
   *
   * A new pane running `<cli> --resume <id>` is the same thing to the user as the old one would
   * have been, and it costs nothing the old pane was providing: standby occupied that pane only to
   * hold it, and the CLI it would have exec'd there is the CLI this launches here. What it buys is
   * that the return no longer *requires* the original pane to still exist — a pane the user closed,
   * a pane Herdr respawned across a restart, a pane that moved — none of which Crook can prevent
   * and all of which used to strand a conversation on the one side it could no longer be driven
   * from.
   *
   * The old pane is closed afterwards, and best-effort: standby dying with it is the point, and a
   * pane that survives is picked up by the next discovery pass rather than being worth failing a
   * handoff over.
   */
  private async resumeNative(
    binding: AgentBinding,
    authorization: OwnershipLease,
  ): Promise<NativeRelaunch> {
    // Re-read rather than trusting the binding the transfer opened with: the return captures the
    // provider's own session id first, and that capture is the id worth resuming.
    const current = this.ownershipStore.getBinding(binding.conversationId) ?? binding;
    const stored = this.ownershipStore.providerCursor(binding.conversationId);
    const cursor =
      stored && stored.provider === current.provider
        ? { version: stored.version, value: stored.cursor }
        : null;
    const sessionId = resumableSessionId(current, cursor);
    const title =
      this.chatStore.get(current.conversationId)?.title?.trim() ||
      (current.provider === 'claude' ? 'Claude' : 'OpenCode');
    const pane = await this.paneCreation.create({ cwd: current.canonicalCwd, title });
    this.markPanePending(pane.paneId);
    await this.paneCreation.launch(
      pane.paneId,
      nativeLaunchCommand(current.provider, sessionId, current.bypassPermissions ?? false),
    );
    const previousPaneId = authorization.paneId;
    if (previousPaneId && previousPaneId !== pane.paneId) {
      await this.paneCreation.close(previousPaneId).catch((error: unknown) => {
        console.warn(
          `[gateway] ${current.conversationId}: could not close the standby pane ${previousPaneId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
    }
    return { paneId: pane.paneId, terminalId: pane.terminalId, nativeSessionId: sessionId };
  }

  /**
   * Confirms the native CLI is back, from the command line Crook wrote itself.
   *
   * Crook passes the session id on the command line, so it does not need Herdr to confirm the
   * identity of what it just launched — which matters because Herdr reports no session at all for
   * OpenCode, and every deadline, grace period and follow-the-substitute counter this replaced
   * existed to survive waiting for an answer that was never coming.
   */
  private async waitForNative(
    binding: AgentBinding,
    relaunch: NativeRelaunch,
  ): Promise<ConfirmedNativeBinding> {
    const sessionId = isUnresumableSessionId(relaunch.nativeSessionId)
      ? null
      : relaunch.nativeSessionId;
    await this.paneCreation.confirmLaunched({
      paneId: relaunch.paneId,
      provider: binding.provider,
      sessionId,
    });
    await this.settleHerdrAgent(relaunch.paneId, binding.provider);
    return {
      paneId: relaunch.paneId,
      terminalId: relaunch.terminalId,
      // With nothing to resume there is nothing to key the binding on but the pane, which is the
      // same placeholder discovery would mint for it — and the same one `followRotatedSessions`
      // swaps out the moment Herdr does report a session.
      nativeSessionId: sessionId ?? unresumableSessionId(relaunch.paneId),
    };
  }

  /**
   * Gives Herdr a moment to notice the agent, without ever making it a condition.
   *
   * Herdr detects agents by scraping the terminal, so it can lag the process by a second or two.
   * Committing the handoff inside that gap left a reconciliation pass looking at a pane Herdr
   * reported no agent for, which reads as `session_missing` — a recovery banner in front of a user
   * watching a perfectly healthy CLI, cleared only by a later pass.
   */
  private async settleHerdrAgent(paneId: string, provider: ProviderKind): Promise<void> {
    const deadline = this.now() + HERDR_AGENT_SETTLE_MS;
    while (this.now() < deadline) {
      try {
        const { pane } = await this.observerClient.request('pane.get', { pane_id: paneId });
        if (pane.agent?.toLowerCase() === provider) return;
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  }

  /**
   * Writes down that a Crook-owned conversation no longer has a pane.
   *
   * The demotion of pane absence from a failure to a fact needs somewhere for the fact to live, and
   * that is the pane columns themselves: `paneAttached` is derived from `current_pane_id`, so
   * clearing it is what makes the phone say "no pane" and offer to open one. Nothing about
   * ownership moves — same owner, same epoch, only the lease nonce turns over — because there is
   * nothing here to contend over. `updatePane` cannot do it: it deliberately refuses to touch a row
   * under a lease, and a Crook-owned row always holds one.
   *
   * Best effort by design. A compare-and-swap that loses means something else changed the row in
   * the same instant, and the next pass reads that newer truth and records it then.
   */
  private recordPaneLoss(record: OwnershipBindingRecord): void {
    const authorization = this.ownershipStore.authorization(record.binding.conversationId);
    if (!authorization || authorization.paneId === null) return;
    this.ownershipStore.updateTransferBinding(authorization, { paneId: null, terminalId: null });
  }

  /**
   * How long this binding's native session has been missing from discovery, starting the clock on
   * the first pass that missed it.
   */
  private sessionMissingFor(conversationId: string): number {
    const now = this.now();
    const since = this.sessionMissingSince.get(conversationId);
    if (since === undefined) {
      this.sessionMissingSince.set(conversationId, now);
      return 0;
    }
    return now - since;
  }

  /**
   * Records a failure against the row as it is *now*, rather than as the caller last saw it.
   *
   * Callers hold a record they captured earlier, and the observer's is captured once — when it
   * attaches — and then reused for the life of the pane. Both writes underneath are
   * compare-and-swaps on `lease_nonce`, and `updatePane` rotates that nonce on every reconciliation
   * pass over a Herdr-owned row, so a captured record's nonce is stale within a tick. That made
   * this a silent no-op in exactly the case it exists for: a Herdr-owned pane that vanished failed
   * its observer once a second for a minute, wrote thirty-seven unapplied transitions to the
   * handoff log, and left the conversation reading as healthy — no recovery banner, and nothing the
   * user could do about it — until reconciliation eventually deleted the binding out from under it.
   *
   * Re-reading costs one row lookup and is what makes the write land. Retrying covers the narrower
   * race the compare-and-swap is genuinely for — something else rewriting the row between this read
   * and this write — and gives up rather than spinning, because every caller is on a repeating pass
   * and will be back.
   */
  private markRecovery(
    record: OwnershipBindingRecord,
    diagnostic: HandoffDiagnostic,
    state: 'RECOVERY_REQUIRED' | 'ORPHANED_PANE' = 'RECOVERY_REQUIRED',
  ): void {
    const conversationId = record.binding.conversationId;
    for (let attempt = 0; attempt < RECOVERY_WRITE_ATTEMPTS; attempt += 1) {
      const current = this.ownershipStore.snapshot(conversationId);
      // Gone underneath us, most likely to the pass that decides a vanished Herdr pane means a
      // vanished agent — which is the same conclusion this was on its way to reaching.
      if (!current) return;
      // The failure is already written down. Re-stating it every heartbeat would replace the
      // diagnostic that explains what first went wrong with the latest symptom of it, and fill the
      // handoff log at the rate of the caller's poll.
      if (isFailure(current.ownership.state)) return;
      const authorization = this.ownershipStore.authorization(conversationId);
      const applied = authorization
        ? this.ownershipStore.enterFailure(authorization, state, diagnostic)
        : this.ownershipStore.markFailure(current.ownership, state, diagnostic);
      if (applied) return;
    }
  }

  /**
   * Drops every trace of a conversation the user closed, and closes the pane behind it.
   *
   * The list is meant to be a faithful view of what Herdr is running, so closing has to mean the
   * same thing on both sides. Suppressing the conversation locally instead — the old tombstone —
   * left the agent running in Herdr with no way back into Crook, and made the phone disagree with
   * the desktop for as long as that agent lived.
   */
  private forgetManaged(conversationId: string): void {
    const record = this.ownershipStore.snapshot(conversationId);
    this.sources.delete(conversationId);
    this.sessionMissingSince.delete(conversationId);
    this.observationFailures.delete(conversationId);
    if (!record) return;
    const paneId = record.ownership.paneId;
    this.ownershipStore.deleteBinding(conversationId);
    // Best effort: the pane may already be gone, and the binding is dropped either way. A pane that
    // survives is picked back up by the next discovery pass, which is the honest outcome.
    if (paneId) void this.paneCreation.close(paneId).catch(() => {});
  }

  private async deleteManaged(conversationId: string): Promise<void> {
    const sourceId = `managed:${conversationId}`;
    this.sources.delete(conversationId);
    this.sessionMissingSince.delete(conversationId);
    this.observationFailures.delete(conversationId);
    try {
      await this.chatRegistry.discardSource(sourceId);
    } catch {}
    this.chatStore.remove(conversationId, 'gone');
    this.ownershipStore.deleteBinding(conversationId);
  }

  private standbyView(conversationId: string): StandbyView {
    const binding = this.ownershipStore.getBinding(conversationId);
    const conversation = this.chatStore.get(conversationId);
    return {
      provider: binding?.provider ?? 'claude',
      status:
        conversation?.status === 'error' || conversation?.status === 'starting'
          ? 'unknown'
          : (conversation?.status ?? 'unknown'),
      activity: conversation?.subtitle ?? null,
      updated_at: new Date(conversation?.updated_at ?? this.now()).toISOString(),
      title: conversation?.title ?? null,
      cwd: conversation?.cwd ?? null,
    };
  }

  private loadOpenCodeModels(): string[] {
    if (this.openCodeModels) return this.openCodeModels;
    try {
      this.openCodeModels = execFileSync(process.env.OPENCODE_BIN ?? 'opencode', ['models'], {
        encoding: 'utf8',
        timeout: 10_000,
      })
        .split('\n')
        .map(value => value.trim())
        .filter(Boolean);
    } catch {
      this.openCodeModels = [];
    }
    return this.openCodeModels;
  }
}

export function pruneUnboundProjections(
  store: ChatStore,
  bindingConversationIds: Iterable<string>,
): string[] {
  const retained = new Set(bindingConversationIds);
  const removed: string[] = [];
  for (const root of store.list(true)) {
    if (retained.has(root.id)) continue;
    removed.push(...store.remove(root.id, 'gone'));
  }
  return removed;
}

/**
 * Panes that already belong to a binding, in any ownership state.
 *
 * Discovery mints a binding for any provider session it does not recognise, and this is what keeps
 * "one conversation per pane" true at the point of minting rather than only in the two paths that
 * reassign an existing binding. A take-control replaces the native agent with the standby CLI, and
 * in the window before standby stamps `crook:standby` on the session source, the pane looks like an
 * ordinary provider pane whose session id has not resolved yet — so discovery offers the
 * `unresumable:` placeholder. `followRotatedSessions` would have absorbed that into the binding
 * already on the pane, but it only considers `HERDR_OWNED` records, and a binding mid-transfer is
 * `CROOK_STARTING` at exactly that moment. The placeholder therefore reached the minting site and
 * bound a *second* conversation to a pane that already had one, which is how one take-control left
 * two identical agents in the list.
 *
 * Nothing repaired it afterwards, either: both reassignment paths refuse a session another binding
 * claims, so the twins survived and then fought over the pane, flipping each other through
 * `session_missing` indefinitely. A pane another binding holds is that binding's to keep or to
 * lose — the reassignment paths ran first and declined it, so the honest outcome is one
 * conversation, in a failure state if it has to be, not a twin.
 */
export function panesClaimedByBindings(
  records: Iterable<{ ownership: { paneId: string | null } }>,
): Set<string> {
  const claimed = new Set<string>();
  for (const record of records) {
    if (record.ownership.paneId !== null) claimed.add(record.ownership.paneId);
  }
  return claimed;
}

/**
 * The panes discovery may not mint a binding for: those a binding already holds, plus those Crook
 * has opened and not yet recorded.
 *
 * The second set is why this exists. A pane must be created before a CLI can be launched into it,
 * and the binding must not follow until that launch is confirmed, so there is a window — the argv
 * check plus the settle, seconds rather than milliseconds — where a pane is running the provider
 * and no row in the database mentions it. Discovery is debounced off pane events, and creating the
 * tab is one, so it reliably looks inside that window and sees an agent nobody has claimed. It then
 * does exactly what it should for an agent nobody has claimed, and mints a second conversation for
 * the one being handed back. Two Claudes on the phone, one of them a ghost of the other.
 */
export function unclaimablePanes(
  records: Iterable<{ ownership: { paneId: string | null } }>,
  pending: Iterable<[string, number]>,
  now: number,
): Set<string> {
  const claimed = panesClaimedByBindings(records);
  for (const [paneId, expiresAt] of pending) {
    if (expiresAt > now) claimed.add(paneId);
  }
  return claimed;
}

class RuntimeControlService implements ConversationControlService {
  constructor(private readonly runtime: ManagedGatewayRuntime) {}
  control(conversationId: string): ConversationControl | null {
    return this.runtime.control(conversationId);
  }
  transfer(conversationId: string, target: 'herdr' | 'crook'): Promise<ControlTransferResult> {
    return this.runtime.transfer(conversationId, target);
  }
  attachPane(conversationId: string): Promise<PaneAttachResult> {
    return this.runtime.attachPane(conversationId);
  }
}

function baseConversation(
  binding: AgentBinding,
  owner: 'herdr' | 'crook',
  now: number,
  title = binding.provider === 'claude' ? 'Claude' : 'OpenCode',
): Conversation {
  return {
    id: binding.conversationId,
    parent_id: null,
    root_id: binding.conversationId,
    depth: 0,
    presentation: { label: binding.provider === 'claude' ? 'Claude' : 'OpenCode', icon: null },
    title,
    subtitle: null,
    agent: binding.provider,
    cwd: binding.canonicalCwd,
    status: 'idle',
    attention: null,
    model: null,
    tokens: null,
    features: owner === 'crook' ? providerFeatures(binding.provider) : [],
    control: {
      owner,
      state: 'active',
      target: null,
      available_targets: [],
    },
    seq: 0,
    created_at: now,
    updated_at: now,
  };
}

/**
 * The provider session a take-control should reopen.
 *
 * Normally the binding names it. But a binding whose pane Herdr cannot resolve a session for is
 * keyed by the pane instead — which for OpenCode is every Herdr-owned agent, since Herdr reports
 * no session id for one at all. Handed that placeholder verbatim, the provider is asked to reopen
 * a session that never existed and refuses, so taking control of an agent Crook had itself handed
 * back failed on a session it had been driving minutes earlier. Crook's own resume cursor still
 * names that session, and is the authority here precisely where Herdr has nothing to say.
 */
function resumableSessionId(binding: AgentBinding, cursor: ProviderResumeCursor | null): string {
  if (!isUnresumableSessionId(binding.nativeSessionId)) return binding.nativeSessionId;
  const value = cursor?.value;
  const recorded =
    typeof value === 'object' && value !== null && 'nativeSessionId' in value
      ? (value as { nativeSessionId: unknown }).nativeSessionId
      : null;
  return typeof recorded === 'string' && recorded.trim().length > 0
    ? recorded
    : binding.nativeSessionId;
}

function providerFeatures(provider: ProviderKind): Conversation['features'] {
  // Both providers report which model is answering, so both advertise `model`; without it the
  // chat had the name in hand and no permission to show it. Only Claude fills in token usage —
  // OpenCode's normalizer still reports `tokens: null`, so advertising `usage` there would
  // promise a gauge with nothing behind it.
  return provider === 'opencode'
    ? ['prompt.text', 'prompt.attachments', 'interrupt', 'model']
    : ['prompt.text', 'interrupt', 'model', 'usage'];
}

/**
 * Stops a session started ahead of the pane it was meant for, when the pane never came.
 *
 * Failing to clean it up is worse than the launch failure itself: the provider keeps running
 * unreferenced, which for OpenCode means a server process nothing will ever stop.
 */
async function abandonSession(
  result: Promise<{ session: AgentSession | null; error: unknown }>,
): Promise<void> {
  const started = await result;
  if (started.session) await started.session.stop('error').catch(() => {});
}

function providerHome(provider: ProviderKind): string {
  if (provider === 'claude')
    return canonicalPath(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'));
  return canonicalPath(process.env.OPENCODE_CONFIG_DIR ?? join(homedir(), '.config', 'opencode'));
}

function canonicalPath(value: string): string {
  const absolute = resolve(value);
  try {
    return realpathSync.native(absolute);
  } catch {
    return absolute;
  }
}

function standbyArgv(socketPath: string, binding: AgentBinding, epoch: number): string[] {
  if (!binding.standbyId || !binding.standbyCapability)
    throw new Error('Standby binding is incomplete');
  return [
    '--socket',
    socketPath,
    '--capability',
    binding.standbyCapability,
    '--standby-id',
    binding.standbyId,
    '--epoch',
    String(epoch),
    '--provider',
    binding.provider,
  ];
}

interface ResolvedStandbyBin {
  executable: string;
  argPrefix: string[];
}

function resolveStandbyBin(
  executableOverride?: string,
  argPrefixOverride?: string[],
): ResolvedStandbyBin {
  if (executableOverride) {
    return { executable: executableOverride, argPrefix: argPrefixOverride ?? [] };
  }
  const envBin = process.env.CROOK_STANDBY_BIN;
  if (envBin) {
    return { executable: envBin, argPrefix: [] };
  }
  const cliPath = resolveWorkspaceBin('@crook/standby', ['dist', 'cli.js']);
  if (cliPath) {
    return { executable: process.execPath, argPrefix: [cliPath] };
  }
  return { executable: 'crook-standby', argPrefix: [] };
}

function resolveWorkspaceBin(pkgName: string, pathSegments: string[]): string | null {
  const segments = [pkgName, ...pathSegments];
  let dir = dirname(new URL(import.meta.url).pathname);
  for (let depth = 0; depth < 16; depth++) {
    const candidate = resolve(dir, 'node_modules', ...segments);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * The key that ends the current turn in a provider's CLI, without ending the CLI.
 *
 * OpenCode binds ctrl+c to `app_exit` and interrupts on escape; Claude Code interrupts on ctrl+c.
 * Sending ctrl+c to OpenCode quit the process, took the native session with it, and left the
 * conversation in recovery — so Stop has to be answered in the provider's own vocabulary.
 */
export function interruptKeyFor(provider: ProviderKind): string {
  return provider === 'opencode' ? 'escape' : 'ctrl+c';
}

/**
 * The shell command that puts a provider back on a session, in a pane of its own.
 *
 * A binding with no resumable session — every Herdr-owned OpenCode agent, and anything discovered
 * before its provider announced itself — has no id to hand the CLI, so it gets the bare command and
 * a new session in the same directory. That is the honest outcome: there is nothing to resume, and
 * a pane with a working agent in it beats a pane with an error about a session that never existed.
 *
 * The permission posture is reproduced rather than remembered by the CLI: an agent the user started
 * with `--dangerously-skip-permissions` must come back to the terminal still bypassing them, or the
 * round trip through Crook has quietly changed how the session behaves.
 */
export function nativeLaunchCommand(
  provider: ProviderKind,
  sessionId: string,
  bypassPermissions = false,
): string {
  const resumable = !isUnresumableSessionId(sessionId) && sessionId.trim().length > 0;
  const argv =
    provider === 'claude'
      ? [
          'claude',
          ...(resumable ? ['--resume', sessionId] : []),
          ...(bypassPermissions ? ['--dangerously-skip-permissions'] : []),
        ]
      : ['opencode', ...(resumable ? ['--session', sessionId] : [])];
  return argv.map(shellQuote).join(' ');
}

function isFailure(state: OwnershipRecord['state']): boolean {
  return [
    'RECOVERY_REQUIRED',
    'SESSION_MISSING',
    'CONFIG_MISMATCH',
    'ORPHANED_PANE',
    'SPLIT_BRAIN_DETECTED',
  ].includes(state);
}

function recoveryControl(owner: 'herdr' | 'crook'): ConversationControl {
  return { owner, state: 'recovery_required', target: null, available_targets: [] };
}

/**
 * What a failure state means, for the cases that reach it without a recorded diagnostic.
 *
 * A transition can be forced by reconciliation rather than by a failed handoff, and those leave no
 * message behind. Saying which of the five states it is still beats saying nothing.
 */
function failureReason(state: OwnershipRecord['state']): string {
  switch (state) {
    case 'SESSION_MISSING':
      return 'The agent’s session is gone, so there is nothing left to resume.';
    case 'CONFIG_MISMATCH':
      return 'The agent restarted with a different configuration than Crook recorded.';
    case 'ORPHANED_PANE':
      return 'The terminal pane behind this conversation is no longer there.';
    case 'SPLIT_BRAIN_DETECTED':
      return 'Crook and Herdr both appear to own this agent, so neither may drive it.';
    default:
      return 'The handoff between Crook and Herdr did not finish.';
  }
}
