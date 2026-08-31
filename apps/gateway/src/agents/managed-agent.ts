import type {
  Conversation,
  ConversationFeature,
  ConversationId,
  SourceDiagnostics,
} from '@crook/shared';
import type {
  AdapterEmitter,
  AgentSource,
  ConversationUpsert,
  PermissionAnswer,
  PromptInput,
  QuestionAnswer,
} from '../adapters/types.ts';
import { PromptDeliveryError } from '../adapters/types.ts';
import {
  FALLBACK_PANE_TITLE,
  type HerdrObservation,
  type HerdrObserver,
} from './ownership/herdr-observer.ts';
import type { ProviderKind } from './ownership/process-fence.ts';
import { ProviderProjector } from './projector.ts';
import type { AgentSession, HistoryPage, ProviderCursorWriter, StopReason } from './types.ts';

interface ManagedAgentSourceOptions {
  sourceId: string;
  provider: ProviderKind;
  conversation: Conversation;
  emit: AdapterEmitter;
  session?: AgentSession | undefined;
  retainedConversations?: Conversation[] | undefined;
  cursorWriter?: ProviderCursorWriter | undefined;
  crookFeatures?: ConversationFeature[] | undefined;
  /**
   * `OwnershipRecord.paneAttached` at the moment the source is built. Presentation only; the
   * runtime re-reports it on every reconciliation pass through `setPaneAttached`.
   */
  paneAttached?: boolean | undefined;
  /** Interrupts the agent in an observed pane, for a conversation Crook does not own. */
  interruptPane?: ((paneId: string, provider: ProviderKind) => Promise<void>) | undefined;
  onInitialActivated?: (() => Promise<void>) | undefined;
  initialMode?: 'herdr' | 'crook' | undefined;
  deferredStart?: (() => Promise<void>) | undefined;
}

export class ManagedAgentSource implements AgentSource {
  readonly sourceId: string;

  private readonly provider: ProviderKind;
  private readonly conversation: Conversation;
  private readonly projector: ProviderProjector;
  private readonly crookFeatures: ConversationFeature[];
  private readonly ownedSessions = new Set<AgentSession>();
  private readonly confirmedStoppedSessions = new WeakSet<AgentSession>();
  private readonly stoppingSessions = new Map<AgentSession, Promise<void>>();
  private initialSession: AgentSession | undefined;
  private activeSession: AgentSession | undefined;
  private startingSession: AgentSession | undefined;
  private generation = 0;
  private started = false;
  private stopped = false;
  private transition = false;
  private transitionPromise: Promise<void> | undefined;
  private stopPromise: Promise<void> | undefined;
  private projectionError: unknown;
  private lifecycleError: unknown;
  private stopReason: 'shutdown' | 'gone' | 'user' | undefined;
  private observer: HerdrObserver | undefined;
  private observed = false;
  private mode: 'herdr' | 'crook';
  private readonly onInitialActivated: (() => Promise<void>) | undefined;
  private readonly deferredStart: (() => Promise<void>) | undefined;
  private observerPaneId: string | undefined;
  private transferableObservation = false;
  private readonly interruptPane:
    | ((paneId: string, provider: ProviderKind) => Promise<void>)
    | undefined;
  private historyRemaining = 0;
  private interruptedTurn = false;
  private paneAttached = true;
  private lastObservedTitle: string | undefined;

  constructor(options: ManagedAgentSourceOptions) {
    this.sourceId = options.sourceId;
    this.provider = options.provider;
    this.conversation = structuredClone(options.conversation);
    this.initialSession = options.session;
    this.mode = options.session ? 'crook' : (options.initialMode ?? 'herdr');
    this.onInitialActivated = options.onInitialActivated;
    this.deferredStart = options.deferredStart;
    this.crookFeatures = [...(options.crookFeatures ?? options.conversation.features)];
    this.paneAttached = options.paneAttached ?? true;
    this.interruptPane = options.interruptPane;
    const initialConversation = withoutStoreFields({ ...options.conversation, features: [] });
    this.projector = new ProviderProjector({
      conversationId: options.conversation.id,
      provider: options.provider,
      emit: options.emit,
      initialConversation,
      retainedConversations: options.retainedConversations?.map(withoutStoreFields),
      cursorWriter: options.cursorWriter,
      onError: error => this.handleProjectionError(error),
    });
  }

  async start(): Promise<void> {
    if (this.started) return;
    if (this.stopped) throw new Error('managed agent source is stopped');
    this.started = true;
    this.projector.projectRoot();
    const session = this.initialSession;
    this.initialSession = undefined;
    if (session) {
      await this.activateSession(session);
      await this.onInitialActivated?.();
    } else if (this.deferredStart) {
      void this.deferredStart().catch(error => {
        this.handleProjectionError(error);
      });
    }
  }

  async activateSession(session: AgentSession): Promise<void> {
    this.assertCanTransition();
    this.transition = true;
    this.startingSession = session;
    this.ownedSessions.add(session);
    this.projector.patchRoot({ status: 'starting', features: [] });
    const operation = this.runActivation(session);
    this.transitionPromise = operation;
    try {
      await operation;
    } finally {
      if (this.transitionPromise === operation) this.transitionPromise = undefined;
      this.transition = false;
    }
  }

  private async runActivation(session: AgentSession): Promise<void> {
    const previous = this.activeSession;
    const generation = ++this.generation;
    try {
      if (previous) {
        await this.stopSession(previous, 'handoff');
        this.ownedSessions.delete(previous);
        if (this.activeSession === previous) this.activeSession = undefined;
      }
      if (await this.stopIfShuttingDown(session)) return;
      await session.start(event => {
        if (this.generation === generation && !this.stopped) {
          this.projector.push(this.withManagedFeatures(event));
        }
      });
      if (await this.stopIfShuttingDown(session)) return;
      await session.hydrate();
      if (await this.stopIfShuttingDown(session)) return;
      await this.projectInitialHistory(session);
      if (await this.stopIfShuttingDown(session)) return;
      this.projector.push({ type: 'resume.updated', cursor: session.resumeCursor() });
      await this.projector.flush();
      this.activeSession = session;
      this.projector.patchRoot({ features: this.ownedFeatures });
    } catch (error) {
      this.generation += 1;
      this.lifecycleError ??= error;
      try {
        await this.stopSession(session, 'error');
        this.ownedSessions.delete(session);
      } catch {
        // Keep the session tracked so shutdown can retry positive cleanup.
      }
      throw error;
    } finally {
      if (this.startingSession === session) this.startingSession = undefined;
    }
  }

  /**
   * Backfills the transcript of a session Crook has just adopted.
   *
   * The projection is reset first because the provider's own transcript is the authority here and
   * a durable projection left over from an earlier Crook stint holds the same turns under
   * different part ids — the store mints its own id for the echo of a prompt, which no transcript
   * read can reproduce. Rebuilding from the transcript makes the two agree instead of showing
   * every earlier turn twice. Nothing is reset when there is no history to put in its place, so a
   * provider that cannot read itself back keeps the projection it already had.
   */
  private async projectInitialHistory(session: AgentSession): Promise<void> {
    if (!session.initialHistory) return;
    let page: HistoryPage;
    try {
      page = await session.initialHistory();
    } catch (error) {
      // The agent resumed; only its backfill failed. Report it and keep the live stream.
      console.warn(
        `[gateway] ${this.conversation.id}: could not read provider history: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return;
    }
    if (page.events.length === 0) return;
    this.projector.push({ type: 'conversation.reset', conversationId: this.conversation.id });
    for (const event of page.events) this.projector.push(event);
    this.historyRemaining = page.remaining;
    this.projector.patchRoot({ history_remaining: page.remaining });
  }

  /**
   * Records that taking control cancelled a prompt the agent was waiting on.
   *
   * Herdr's last observation before the pane changed hands is the only place this fact exists. The
   * stop sequence answers the prompt on the way out and the CLI writes that rejection into its own
   * transcript, so by the time Crook resumes there is nothing pending left to find — the agent has
   * simply been told to stop and wait for instructions.
   */
  noteInterruptedTurn(): void {
    if (this.stopped || this.interruptedTurn) return;
    this.interruptedTurn = true;
    this.projector.patchRoot({ interrupted_turn: true });
  }

  private clearInterruptedTurn(): void {
    if (!this.interruptedTurn) return;
    this.interruptedTurn = false;
    this.projector.patchRoot({ interrupted_turn: false });
  }

  /**
   * Projects one more page of older transcript above what the chat already shows.
   */
  async loadEarlierHistory(_id: ConversationId): Promise<number> {
    const session = this.requireSession();
    if (!session.earlierHistory) return 0;
    const page = await session.earlierHistory();
    this.projector.prependEvents(page.events);
    this.historyRemaining = page.remaining;
    this.projector.patchRoot({ history_remaining: page.remaining });
    await this.projector.flush();
    return page.remaining;
  }

  /**
   * Gives up the Crook runtime, whatever state the source is in.
   *
   * Deliberately not `assertCanTransition`: a recorded lifecycle or projection error is the very
   * condition this call exists to get out of, and refusing on it made a broken conversation
   * unreturnable — the one agent that most needed handing back to its own TUI was the one Crook
   * would not let go of. Those errors already killed the session; there is nothing left to protect.
   * Being stopped or already mid-transition still refuses, because that is another caller's work.
   */
  async deactivateSession(reason: StopReason = 'handoff'): Promise<void> {
    if (!this.started) throw new Error('managed agent source has not started');
    if (this.stopped) throw new Error('managed agent source is stopped');
    if (this.transition) throw new Error('managed agent source is already transitioning');
    this.transition = true;
    const session = this.activeSession;
    this.generation += 1;
    this.projector.patchRoot({ features: [] });
    const operation = this.runDeactivation(session, reason);
    this.transitionPromise = operation;
    try {
      await operation;
    } finally {
      if (this.transitionPromise === operation) this.transitionPromise = undefined;
      this.transition = false;
    }
  }

  private async runDeactivation(
    session: AgentSession | undefined,
    reason: StopReason,
  ): Promise<void> {
    try {
      if (session) {
        await this.stopSession(session, reason);
        this.ownedSessions.delete(session);
        if (this.activeSession === session) this.activeSession = undefined;
      }
      this.projector.patchRoot({ status: 'idle', features: [] });
    } catch (error) {
      this.lifecycleError ??= error;
      throw error;
    }
  }

  stop(reason: 'shutdown' | 'gone' | 'user'): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopped = true;
    this.stopReason = reason;
    this.observer?.stop();
    this.observer = undefined;
    this.generation += 1;
    try {
      this.projector.patchRoot({ features: [] });
    } catch {
      // Cleanup still owns all sessions even if the projection is already unavailable.
    }
    this.stopPromise = this.stopOwnedSessions(reason).catch(error => {
      this.stopPromise = undefined;
      throw error;
    });
    return this.stopPromise;
  }

  private async stopOwnedSessions(reason: 'shutdown' | 'gone' | 'user'): Promise<void> {
    const sessions = [...this.ownedSessions];
    const stopping = Promise.allSettled(sessions.map(session => this.stopSession(session, reason)));
    await this.transitionPromise?.catch(() => {});
    const results = await stopping;
    for (const [index, result] of results.entries()) {
      const session = sessions[index];
      if (result.status === 'fulfilled' && session) this.ownedSessions.delete(session);
    }
    const failure = results.find(result => result.status === 'rejected');
    if (failure?.status === 'rejected') throw failure.reason;
    this.activeSession = undefined;
    this.startingSession = undefined;
  }

  conversations(): Conversation[] {
    return [structuredClone(this.conversation)];
  }

  async hydrate(_id: ConversationId): Promise<void> {
    const session = this.activeSession;
    if (!session) {
      // A missing Crook runtime makes the conversation read-only, not unreadable. The durable
      // projection is still the best transcript available and recovery belongs to the ownership
      // coordinator; failing the read left the phone staring at a chat it could never reload.
      //
      // Which is why the pane read is swallowed rather than awaited for its result: turning the
      // preview on asks Herdr about the pane, and a pane that cannot answer — one the binding has
      // been pointed at wrongly, one whose agent has gone — made opening the chat a 500 instead of
      // showing the transcript Crook already holds. The observer counts that failure where it can
      // reach recovery; this call site has nothing to add by raising it.
      //
      // And it is only awaited when there is nothing to show yet. An observer that has already
      // published a scrape has one sitting in the projection, and the read this starts will publish
      // the newer one the moment Herdr answers — so waiting for it only put Herdr's own ~100ms tick
      // on every open of a chat that was already fully rendered.
      const observer = this.observer;
      if (observer) {
        const refreshed = observer.setPreviewEnabled(true).catch(() => {});
        if (!observer.hasPreview) await refreshed;
      }
      return;
    }
    await session.hydrate();
    await this.projector.flush();
  }

  setObserved(_id: ConversationId, observed: boolean): void {
    this.observed = observed;
    if (this.observer) void this.observer.setPreviewEnabled(observed).catch(() => {});
  }

  /**
   * Claims the pane only for as long as something is actually watching it.
   *
   * Recorded before the start finished, an attach that never took — a refused subscription, a pane
   * that had already gone — left the source claiming a pane nothing was reading. Reconciliation
   * asks `observesPane` before attaching, so it saw the claim, skipped the retry, and the
   * conversation kept whatever answer it already had for as long as the gateway ran.
   *
   * A first read that failed is a different thing and keeps the claim: the subscription is live,
   * Herdr's next pane event drives another read, and the failures are counted where they can reach
   * recovery. Dropping the claim there would trade a stuck observer for an endless silent retry.
   */
  async attachObserver(observer: HerdrObserver): Promise<void> {
    if (this.stopped) throw new Error('managed agent source is stopped');
    if (this.observer !== observer) this.observer?.stop();
    this.observer = observer;
    this.observerPaneId = observer.paneId;
    try {
      await observer.start();
      if (this.observed) await observer.setPreviewEnabled(true);
    } catch (error) {
      if (!observer.watching) {
        observer.stop();
        if (this.observer === observer) {
          this.observer = undefined;
          this.observerPaneId = undefined;
        }
      }
      throw error;
    }
  }

  detachObserver(): void {
    this.observer?.stop();
    this.observer = undefined;
    this.observerPaneId = undefined;
    this.transferableObservation = false;
  }

  projectHerdrObservation(observation: HerdrObservation): void {
    if (this.stopped || this.mode !== 'herdr') return;
    this.transferableObservation = observation.transferable;
    // A pane mid-handoff is running Crook's standby CLI, not the provider, so Herdr reports no
    // agent title and the observer falls back to a generic one. That observation lands while the
    // mode is still `herdr` and is then frozen in place by the switch to Crook, which is how a
    // transferred conversation used to end up titled "Terminal" until its next prompt. A fallback
    // title never replaces a real one it already has.
    const fallback = observation.title === FALLBACK_PANE_TITLE;
    const title = fallback ? (this.lastObservedTitle ?? observation.title) : observation.title;
    if (!fallback) this.lastObservedTitle = observation.title;
    this.projector.patchRoot({
      presentation: { label: observation.label, icon: null },
      title,
      cwd: observation.cwd,
      status: observation.status,
      attention: null,
      features: this.herdrFeatures,
      terminal_preview: observation.preview,
    });
  }

  setControlMode(mode: 'herdr' | 'crook'): void {
    const previous = this.mode;
    this.mode = mode;
    if (mode === 'crook') this.detachObserver();
    // Handing the pane back to Herdr means the terminal scrape is the transcript again. Anything
    // Crook projected — the live stream and the history backfilled under it — describes a session
    // Crook no longer drives, so leaving it in place stacks a stale formatted transcript above the
    // scrape and offers a "load earlier" button that would page a session nobody is reading. Crook
    // rebuilds it from the provider's own transcript on the next transfer, so dropping it loses
    // nothing.
    if (mode === 'herdr' && previous === 'crook') {
      this.projector.push({ type: 'conversation.reset', conversationId: this.conversation.id });
      this.historyRemaining = 0;
      this.interruptedTurn = false;
      this.projector.patchRoot({ history_remaining: 0, interrupted_turn: false });
    }
    this.projector.patchRoot({
      features: mode === 'crook' ? this.ownedFeatures : this.herdrFeatures,
      // Only leaving Herdr drops the scrape, because a Crook-owned chat renders the transcript
      // instead. Staying in Herdr must leave it alone: reconciliation re-asserts the mode on every
      // pass, and clearing the preview there blanked an open chat to "no conversation" until some
      // later pane event happened to repaint it — indefinitely, for an agent sitting quiet.
      ...(mode === 'crook' ? { terminal_preview: null } : {}),
    });
  }

  get hasActiveSession(): boolean {
    return this.activeSession !== undefined;
  }

  get hasTransferableObservation(): boolean {
    return this.transferableObservation;
  }

  observesPane(paneId: string): boolean {
    return this.observerPaneId === paneId;
  }

  /**
   * Which pane this conversation is being watched in, if any.
   *
   * Undefined is an ordinary answer, not a failure: a Crook-owned agent may never have had a pane,
   * and an observed one loses it whenever the pane goes. Whoever asks has to have something to say
   * when there is no pane — see the terminal's `conversation_id`, which is the only caller.
   */
  get observedPane(): string | undefined {
    return this.observerPaneId;
  }

  providerState(): { nativeSessionId: string; cursor: ReturnType<AgentSession['resumeCursor']> } {
    const session = this.requireSession();
    return { nativeSessionId: session.id, cursor: session.resumeCursor() };
  }

  async sendPrompt(id: ConversationId, input: PromptInput): Promise<void> {
    let session: AgentSession;
    try {
      session = this.requireSession();
    } catch (error) {
      throw new PromptDeliveryError(
        error instanceof Error ? error.message : String(error),
        'not_sent',
      );
    }
    await session.sendPrompt({ ...input, conversationId: id });
    // Any prompt picks the conversation back up, whether or not it was the offered one.
    this.clearInterruptedTurn();
  }

  async answerPermission(
    _id: ConversationId,
    permissionId: string,
    answer: PermissionAnswer,
  ): Promise<void> {
    await this.requireSession().answerInteraction(permissionId, { type: 'permission', ...answer });
  }

  async answerQuestion(
    _id: ConversationId,
    questionId: string,
    answer: QuestionAnswer,
  ): Promise<void> {
    await this.requireSession().answerInteraction(questionId, { type: 'question', ...answer });
  }

  /**
   * Stops the agent mid-turn, whoever owns it.
   *
   * Under Herdr this is the one thing Crook does to a conversation it does not own, because it is
   * not a claim on the session: ctrl+c into the pane is exactly what the person sitting at the
   * keyboard would press, and it leaves ownership exactly where it was. Waiting for a runaway turn
   * to finish before being allowed to stop it is the opposite of what the phone is for.
   */
  async interrupt(_id: ConversationId): Promise<void> {
    if (this.stopped) throw new Error('managed agent source is stopped');
    if (this.mode === 'crook') {
      await this.requireSession().interrupt();
      return;
    }
    const paneId = this.observerPaneId;
    if (!paneId || !this.interruptPane) throw new Error('no observed pane to interrupt');
    await this.interruptPane(paneId, this.provider);
    // The pane takes a moment to settle after ctrl+c, and until it is re-read the chat still shows
    // `working` with a Stop button for a turn that is already over.
    void this.observer?.refresh().catch(() => {});
  }

  /**
   * What a Herdr-owned conversation can do. Everything else stays read-only until control moves.
   */
  private get herdrFeatures(): ConversationFeature[] {
    return this.observerPaneId && this.interruptPane ? ['interrupt'] : [];
  }

  /**
   * What a Crook-owned conversation can do.
   *
   * A missing pane subtracts nothing. Ownership is the `ownership` row, not the pane, so the
   * runtime is still driving the session and every provider capability still works — the pane was
   * only ever where a human could watch it. All that changes is that Crook offers to open a fresh
   * one, which is why this adds a feature rather than removing the rest.
   */
  private get ownedFeatures(): ConversationFeature[] {
    if (this.paneAttached) return this.crookFeatures;
    return [...this.crookFeatures, 'control.attach_pane'];
  }

  /**
   * Records whether a Herdr pane is still bound to this conversation.
   *
   * Reconciliation is the only caller, passing `OwnershipRecord.paneAttached` — which the store
   * derives from `current_pane_id`, not from a lease term — instead of escalating a vanished pane
   * to a failure state. Purely presentational: nothing on this source reads it but the feature
   * list, so no capability turns on it.
   */
  setPaneAttached(attached: boolean): void {
    if (this.paneAttached === attached) return;
    this.paneAttached = attached;
    if (this.stopped) return;
    this.projector.patchRoot({
      features: this.mode === 'crook' ? this.ownedFeatures : this.herdrFeatures,
    });
  }

  get hasPaneAttached(): boolean {
    return this.paneAttached;
  }

  diagnostics(_id: ConversationId): SourceDiagnostics {
    if (this.mode === 'herdr') {
      return {
        fidelity: 'capture',
        source: 'herdr-observed',
        label: `${this.provider === 'claude' ? 'Claude' : 'OpenCode'} via Herdr observation`,
        detail: { provider: this.provider, preview: this.observed },
      };
    }
    return {
      fidelity: 'native',
      source: 'crook-owned',
      label: `${this.provider === 'claude' ? 'Claude' : 'OpenCode'} provider runtime`,
      detail: {
        provider: this.provider,
        active: this.activeSession !== undefined,
      },
    };
  }

  async settled(): Promise<void> {
    await this.projector.flush();
  }

  private assertCanTransition(): void {
    if (!this.started) throw new Error('managed agent source has not started');
    if (this.stopped) throw new Error('managed agent source is stopped');
    if (this.transition) throw new Error('managed agent source is already transitioning');
    if (this.projectionError !== undefined) throw new Error('managed agent projection failed');
    if (this.lifecycleError !== undefined) throw new Error('managed agent lifecycle failed');
  }

  private requireSession(): AgentSession {
    if (this.stopped) throw new Error('managed agent source is stopped');
    if (this.transition) throw new Error('managed agent source is transitioning');
    if (this.projectionError !== undefined) throw new Error('managed agent projection failed');
    if (this.lifecycleError !== undefined) throw new Error('managed agent lifecycle failed');
    if (!this.activeSession) throw new Error('conversation is read-only without a Crook runtime');
    return this.activeSession;
  }

  private handleProjectionError(error: unknown): void {
    this.projectionError ??= error;
    const session = this.activeSession;
    this.activeSession = undefined;
    this.generation += 1;
    try {
      this.projector.patchRoot({ status: 'error', attention: 'error', features: [] });
    } catch {
      // The projection boundary already failed; cleanup must continue even if reporting also fails.
    }
    if (session) {
      void this.stopSession(session, 'error')
        .then(() => this.ownedSessions.delete(session))
        .catch(() => {});
    }
  }

  private async stopIfShuttingDown(session: AgentSession): Promise<boolean> {
    if (!this.stopped) return false;
    await this.stopSession(session, this.stopReason ?? 'shutdown');
    this.ownedSessions.delete(session);
    return true;
  }

  private stopSession(session: AgentSession, reason: StopReason): Promise<void> {
    if (this.confirmedStoppedSessions.has(session)) return Promise.resolve();
    const existing = this.stoppingSessions.get(session);
    if (existing) return existing;
    const stopping = session
      .stop(reason)
      .then(() => {
        this.confirmedStoppedSessions.add(session);
        this.ownedSessions.delete(session);
      })
      .finally(() => {
        if (this.stoppingSessions.get(session) === stopping) this.stoppingSessions.delete(session);
      });
    this.stoppingSessions.set(session, stopping);
    return stopping;
  }

  private withManagedFeatures(event: Parameters<ProviderProjector['push']>[0]) {
    if (event.type !== 'conversation.upserted' || event.conversation.id !== this.conversation.id) {
      return event;
    }
    return {
      ...event,
      conversation: {
        ...event.conversation,
        features:
          this.transition || this.stopped || this.projectionError !== undefined
            ? []
            : this.ownedFeatures,
        // Providers rebuild the whole conversation on `session.started`, which knows nothing about
        // how much transcript Crook has projected. Re-asserting it here keeps the "load earlier"
        // affordance alive past the first prompt of an adopted session.
        history_remaining: this.historyRemaining,
        interrupted_turn: this.interruptedTurn,
      },
    };
  }
}

function withoutStoreFields(conversation: Conversation): ConversationUpsert {
  const { seq: _seq, updated_at: _updatedAt, ...upsert } = conversation;
  return upsert;
}
