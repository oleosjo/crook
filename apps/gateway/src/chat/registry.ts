import { randomUUID } from 'node:crypto';
import type {
  ChatFrame,
  ChatTreeSnapshot,
  ClientFrame,
  ControlOwner,
  Conversation,
  ConversationControl,
  ConversationDiagnostics,
  ConversationFeature,
  ConversationId,
  LaunchProfile,
  PermissionPart,
  QuestionPart,
} from '@crook/shared';
import { launchProfileSchema } from '@crook/shared';
import type {
  AdapterEmitter,
  AgentSource,
  LaunchProfileRegistration,
  PermissionAnswer,
  PromptInput,
  QuestionAnswer,
} from '../adapters/types.ts';
import { PromptDeliveryError } from '../adapters/types.ts';
import {
  conversationFrame,
  helloFrame,
  listFrame,
  partsFrame,
  removedFrame,
  resetFrame,
  syncedFrame,
} from './frames.ts';
import { newConversationId, newPartId } from './ids.ts';
import { ChatStore, type StoreEvent } from './store.ts';

type SocketHandle = object;
type ChatFrameSink = (frame: ChatFrame) => void;

interface SocketState {
  sink: ChatFrameSink;
  roots: Set<ConversationId>;
  observed: Set<ConversationId>;
}

export type ControlServiceErrorCode = 'busy' | 'conflict' | 'recovery_required';

export type ControlTransferResult =
  | { ok: true; control: ConversationControl }
  | {
      ok: false;
      code: ControlServiceErrorCode;
      message: string;
      control?: ConversationControl | undefined;
    };

export type PaneAttachResult =
  | { ok: true }
  | { ok: false; code: ControlServiceErrorCode; message: string };

/** Adapter boundary for the durable ownership store and handoff coordinator. */
export interface ConversationControlService {
  control(conversationId: ConversationId): ConversationControl | null;
  transfer(conversationId: ConversationId, target: ControlOwner): Promise<ControlTransferResult>;
  /**
   * Optional because it is the one operation with no answer outside a managed runtime: control can
   * be resolved and refused without one, but a pane can only be opened by whatever owns Herdr.
   */
  attachPane?(conversationId: ConversationId): Promise<PaneAttachResult>;
}

export class ChatRegistryError extends Error {
  readonly status: 400 | 404 | 409;
  readonly code:
    | 'invalid'
    | 'not_found'
    | 'unsupported'
    | 'read_only'
    | 'busy'
    | 'conflict'
    | 'recovery_required';
  readonly feature: ConversationFeature | undefined;

  constructor(
    status: 400 | 404 | 409,
    code:
      | 'invalid'
      | 'not_found'
      | 'unsupported'
      | 'read_only'
      | 'busy'
      | 'conflict'
      | 'recovery_required',
    message: string,
    feature?: ConversationFeature,
  ) {
    super(message);
    this.name = 'ChatRegistryError';
    this.status = status;
    this.code = code;
    this.feature = feature;
  }
}

export class ChatRegistry {
  readonly store: ChatStore;

  private readonly sources = new Map<string, AgentSource>();
  private readonly conversationSources = new Map<ConversationId, string>();
  private readonly profiles = new Map<string, LaunchProfileRegistration>();
  private readonly sockets = new Map<SocketHandle, SocketState>();
  private readonly observationCounts = new Map<ConversationId, number>();
  private readonly startingSources = new Set<string>();
  private readonly pendingSourceEvents = new Map<string, (() => void)[]>();
  private readonly stoppingSources = new Map<string, Promise<void>>();
  private deferredSourceEffects: (() => void)[] | null = null;
  private closing = false;
  private readonly activeTransfers = new Set<ConversationId>();

  constructor(
    store = new ChatStore(),
    private readonly controlService?: ConversationControlService,
  ) {
    this.store = store;
    this.store.subscribe(event => this.onStoreEvent(event));
  }

  emitterFor(sourceId: string): AdapterEmitter {
    return {
      conversation: input => {
        const value = structuredClone(input);
        this.queueSourceEvent(sourceId, () => this.applyConversation(sourceId, value));
      },
      parts: (id, parts) => {
        const values = structuredClone(parts);
        this.queueSourceEvent(sourceId, () => {
          if (this.sourceOwns(sourceId, id)) this.store.upsertParts(id, values);
        });
      },
      removed: (id, reason) => {
        this.queueSourceEvent(sourceId, () => {
          if (!this.sourceOwns(sourceId, id)) return;
          const removed = this.store.remove(id, reason);
          this.clearRemovedMappings(removed, reason === 'gone' ? 'gone' : 'user');
        });
      },
      reset: id => {
        this.queueSourceEvent(sourceId, () => {
          if (this.sourceOwns(sourceId, id)) this.store.reset(id);
        });
      },
    };
  }

  async registerSource(source: AgentSource): Promise<void> {
    if (this.sources.has(source.sourceId) || this.stoppingSources.has(source.sourceId)) {
      throw new Error(`source already registered: ${source.sourceId}`);
    }
    this.sources.set(source.sourceId, source);
    this.startingSources.add(source.sourceId);
    this.pendingSourceEvents.set(source.sourceId, []);
    try {
      await source.start();
      this.flushStartingSource(source.sourceId);
    } catch (error) {
      this.startingSources.delete(source.sourceId);
      this.pendingSourceEvents.delete(source.sourceId);
      const retirements = this.removeOwnedConversations(source.sourceId, 'gone', source.sourceId);
      await Promise.allSettled(retirements);
      try {
        await this.stopSource(source, 'shutdown');
        this.sources.delete(source.sourceId);
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'source startup and cleanup failed');
      }
      throw error;
    }
  }

  registerLaunchProfile(registration: LaunchProfileRegistration): void {
    const profile = launchProfileSchema.parse(registration.profile);
    if (this.profiles.has(profile.id)) {
      throw new Error(`launch profile already registered: ${profile.id}`);
    }
    this.profiles.set(profile.id, { ...registration, profile });
  }

  listProfiles(): LaunchProfile[] {
    return [...this.profiles.values()].map(registration => {
      const profile = structuredClone(registration.profile);
      if (!registration.loadModels) return profile;
      try {
        const models = registration.loadModels();
        return models.length > 0 ? { ...profile, models } : profile;
      } catch {
        return profile;
      }
    });
  }

  async launch(
    profileId: string,
    input: { cwd: string; title?: string | undefined; model?: string | undefined },
  ): Promise<Conversation> {
    const registration = this.profiles.get(profileId);
    if (!registration) throw new ChatRegistryError(404, 'not_found', 'launch profile not found');
    const conversationId = newConversationId();
    const sourceId = `managed:${conversationId}`;
    const result = await registration.launch(input, {
      sourceId,
      conversationId,
      emit: this.emitterFor(sourceId),
    });
    const source = result;
    if (source.sourceId !== sourceId)
      throw new Error('launched source returned a different sourceId');
    await this.registerSource(source);

    for (const conversation of source.conversations()) {
      if (this.store.get(conversation.id)) continue;
      const { seq: _seq, updated_at: _updatedAt, ...upsert } = conversation;
      this.emitterFor(sourceId).conversation(upsert);
    }
    const root = this.store
      .list(true)
      .find(conversation => this.conversationSources.get(conversation.id) === sourceId);
    if (!root) {
      const retirements = this.removeOwnedConversations(sourceId, 'gone', sourceId);
      await Promise.allSettled(retirements);
      try {
        await this.stopSource(source, 'shutdown');
        this.sources.delete(sourceId);
      } catch (cleanupError) {
        throw new AggregateError(
          [cleanupError],
          'launched source did not create a root conversation and cleanup failed',
        );
      }
      throw new Error('launched source did not create a root conversation');
    }
    return root;
  }

  list(rootsOnly = false): Conversation[] {
    return this.store.list(rootsOnly);
  }

  /**
   * Developer diagnostics for one conversation. This is deliberately outside the public
   * conversation contract: it names the source and its mechanics so a human can see how
   * faithfully a window is being observed. No client behavior may branch on it.
   */
  diagnostics(id: ConversationId): ConversationDiagnostics {
    const conversation = this.store.get(id);
    if (!conversation) throw new ChatRegistryError(404, 'not_found', 'conversation not found');
    const sourceId = this.conversationSources.get(id) ?? null;
    const source = sourceId ? this.sources.get(sourceId) : undefined;
    const snapshot = this.store.snapshot(id);
    const reported = source?.diagnostics?.(id) ?? {
      fidelity: 'unknown' as const,
      source: conversation.control?.owner === 'herdr' ? 'herdr-observed' : 'crook-owned',
      label:
        conversation.control?.owner === 'herdr' ? 'Herdr observation' : 'Crook provider runtime',
      detail: {},
    };
    return {
      ...reported,
      conversation_id: id,
      source_id: sourceId,
      observers: this.observationCount(id),
      part_count: snapshot?.parts.length ?? 0,
      cursor: snapshot?.cursor ?? 0,
      truncated_before_seq: snapshot?.truncated_before_seq ?? null,
      features: conversation.features,
    };
  }

  async hydrate(id: ConversationId): Promise<ChatTreeSnapshot> {
    if (!this.store.get(id))
      throw new ChatRegistryError(404, 'not_found', 'conversation not found');
    const hydrated = new Map<ConversationId, string>();
    while (true) {
      const current = this.store.treeSnapshot(id);
      if (!current) throw new ChatRegistryError(404, 'not_found', 'conversation not found');
      const next = current.nodes.find(node => {
        const conversationId = node.conversation.id;
        return hydrated.get(conversationId) !== this.conversationSources.get(conversationId);
      });
      if (!next) break;
      const conversationId = next.conversation.id;
      const sourceId = this.conversationSources.get(conversationId);
      if (!sourceId) throw new ChatRegistryError(404, 'not_found', 'conversation not found');
      await this.requireSource(conversationId).hydrate(conversationId);
      if (this.conversationSources.get(conversationId) === sourceId) {
        hydrated.set(conversationId, sourceId);
      }
    }
    const snapshot = this.store.treeSnapshot(id);
    if (!snapshot) throw new ChatRegistryError(404, 'not_found', 'conversation not found');
    return {
      ...snapshot,
      nodes: snapshot.nodes.map(node => ({
        ...node,
        pending_questions: node.parts.filter(isPendingQuestion),
      })),
    };
  }

  async prompt(id: ConversationId, input: PromptInput): Promise<string> {
    this.requireCrookControl(id);
    this.requireFeature(id, 'prompt.text');
    if (input.attachments && input.attachments.length > 0) {
      this.requireFeature(id, 'prompt.attachments');
    }
    const source = this.requireSource(id);
    const echoPartId = newPartId();
    const clientPromptId = input.client_prompt_id ?? randomUUID();
    let prepared: { echoPartId: string; created: boolean };
    try {
      prepared = this.store.preparePrompt({
        conversationId: id,
        clientPromptId,
        echoPartId,
        text: input.text,
        attachments: input.attachments,
      });
    } catch (error) {
      if (error instanceof Error && error.message.includes('client_prompt_id')) {
        throw new ChatRegistryError(409, 'conflict', error.message);
      }
      throw error;
    }
    if (!prepared.created) return prepared.echoPartId;
    try {
      const commit = await source.sendPrompt(id, { ...input, client_prompt_id: clientPromptId });
      this.store.setPromptCommandState(id, clientPromptId, 'accepted');
      try {
        commit?.();
      } catch {
        // Native delivery is already authoritative; local echo cleanup cannot make it unknown.
      }
      return prepared.echoPartId;
    } catch (error) {
      this.store.setPromptCommandState(
        id,
        clientPromptId,
        error instanceof PromptDeliveryError && error.delivery === 'not_sent'
          ? 'failed'
          : 'delivery_unknown',
        error instanceof Error ? error.message : String(error),
      );
      throw error;
    }
  }

  async answerPermission(
    id: ConversationId,
    permissionId: string,
    answer: PermissionAnswer,
  ): Promise<void> {
    this.requireCrookControl(id);
    const permission = this.pendingPermission(id, permissionId);
    if (!permission.options.some(option => option.id === answer.response)) {
      throw new ChatRegistryError(400, 'invalid', 'permission response is not available');
    }
    if (
      answer.choice_id !== undefined &&
      !permission.choices.some(choice => choice.id === answer.choice_id)
    ) {
      throw new ChatRegistryError(400, 'invalid', 'permission choice is not available');
    }
    if (answer.choice_id !== undefined && answer.response !== 'reply') {
      throw new ChatRegistryError(400, 'invalid', 'permission choice requires a reply response');
    }
    await this.requireSource(id).answerPermission(id, permissionId, answer);
  }

  async answerQuestion(
    id: ConversationId,
    questionId: string,
    answer: QuestionAnswer,
  ): Promise<void> {
    this.requireCrookControl(id);
    const question = this.pendingQuestion(id, questionId);
    if (answer.answers.length !== question.questions.length) {
      throw new ChatRegistryError(400, 'invalid', 'one answer is required for each question');
    }
    for (const [index, values] of answer.answers.entries()) {
      const item = question.questions[index];
      if (!item || values.length === 0) {
        throw new ChatRegistryError(400, 'invalid', 'question answers cannot be empty');
      }
      if (!item.multiple && values.length > 1) {
        throw new ChatRegistryError(400, 'invalid', 'question does not allow multiple answers');
      }
      if (!item.custom && values.some(value => !item.options.some(option => option.id === value))) {
        throw new ChatRegistryError(400, 'invalid', 'question answer is not available');
      }
    }
    const source = this.requireSource(id);
    if (!source.answerQuestion) {
      throw new Error('managed source does not implement question answers');
    }
    await source.answerQuestion(id, questionId, answer);
  }

  /**
   * Stops the agent mid-turn, under either owner.
   *
   * The only mutation Crook performs on a conversation it does not own, because it does not claim
   * one: under Herdr it is a ctrl+c into the pane, which is what the person at the keyboard would
   * press anyway. Having to take control first — which means waiting for the turn to be over — to
   * stop a turn that is still running defeats the point. Control state still gates it, so a
   * conversation mid-transfer or awaiting recovery is left alone.
   */
  async interrupt(id: ConversationId): Promise<void> {
    this.requireSettledControl(id);
    this.requireFeature(id, 'interrupt');
    await this.requireSource(id).interrupt(id);
  }

  /**
   * Projects one more page of the provider's own transcript above the current chat.
   *
   * Deliberately not gated on Crook control: paging history is a read, and the transcript belongs
   * to the agent either way. It is gated on the source being able to do it at all.
   */
  async loadEarlierHistory(id: ConversationId): Promise<{ remaining: number }> {
    const source = this.requireSource(id);
    if (!source.loadEarlierHistory) {
      throw new ChatRegistryError(400, 'unsupported', 'source cannot read earlier history');
    }
    return { remaining: await source.loadEarlierHistory(id) };
  }

  async rename(id: ConversationId, title: string): Promise<void> {
    this.requireCrookControl(id);
    this.requireFeature(id, 'rename');
    const source = this.requireSource(id);
    if (!source.rename) throw new Error('source advertised rename without implementing it');
    await source.rename(id, title);
    const conversation = this.store.get(id);
    if (!conversation) throw new ChatRegistryError(404, 'not_found', 'conversation not found');
    const { seq: _seq, created_at, updated_at: _updatedAt, ...upsert } = conversation;
    this.store.upsertConversation({ ...upsert, title, created_at });
  }

  /**
   * Closing is a Crook-side action: it stops tracking the conversation. It deliberately does not
   * require Crook control, because the conversations most in need of closing are the ones whose
   * ownership is broken — orphaned panes, split brain, and failed handoffs.
   */
  async close(id: ConversationId): Promise<void> {
    const conversation = this.requireConversation(id);
    if (conversation.parent_id === null) {
      // Dropping a root never depends on the source. A conversation whose source failed to
      // register, or whose provider process is wedged, is exactly the one the user is trying to
      // get rid of; making the projection removal wait on either turned "close" into the one
      // action that broken conversations refused. Stop the source on a best-effort basis and let
      // it finish in the background.
      const source = this.sourceFor(id);
      const removed = this.store.remove(id, 'closed');
      const retirements = this.clearRemovedMappings(removed, 'user', source?.sourceId);
      if (source) {
        this.sources.delete(source.sourceId);
        void this.stopSource(source, 'user').catch(() => {});
      }
      await Promise.allSettled(retirements);
      return;
    }
    const source = this.requireSource(id);
    this.requireCrookControl(id);
    this.requireFeature(id, 'close');
    if (!source.closeConversation) {
      throw new Error('source advertised close without implementing closeConversation');
    }
    await source.closeConversation(id);
    const removed = this.store.remove(id, 'closed');
    const retirements = await Promise.allSettled(this.clearRemovedMappings(removed, 'user'));
    const failures = retirements
      .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      .map(result => result.reason);
    if (failures.length > 0) throw new AggregateError(failures, 'conversation cleanup failed');
  }

  async transferControl(id: ConversationId, target: ControlOwner): Promise<void> {
    const conversation = this.store.get(id);
    if (!conversation) throw new ChatRegistryError(404, 'not_found', 'conversation not found');
    const control = this.resolveControl(conversation);
    this.projectControl(conversation, control);
    if (control.state === 'recovery_required') {
      throw new ChatRegistryError(409, 'recovery_required', 'conversation requires recovery');
    }
    if (control.state === 'transferring' || this.activeTransfers.has(id)) {
      throw new ChatRegistryError(409, 'busy', 'conversation control is already transferring');
    }
    if (target === control.owner) {
      throw new ChatRegistryError(
        409,
        'conflict',
        `conversation is already controlled by ${target}`,
      );
    }
    if (!control.available_targets.includes(target)) {
      throw new ChatRegistryError(409, 'conflict', `control cannot be transferred to ${target}`);
    }
    if (!this.controlService) {
      throw new ChatRegistryError(409, 'conflict', 'conversation control is not managed');
    }

    this.activeTransfers.add(id);
    this.projectControl(this.requireConversation(id), {
      ...control,
      state: 'transferring',
      target,
    });
    let result: ControlTransferResult;
    try {
      result = await this.controlService.transfer(id, target);
    } catch (error) {
      this.activeTransfers.delete(id);
      this.refreshControl(id);
      throw error;
    } finally {
      this.activeTransfers.delete(id);
    }
    this.projectControl(this.requireConversation(id), result.control ?? this.resolveControl(id));
    if (!result.ok) throw new ChatRegistryError(409, result.code, result.message);
  }

  /**
   * Opens a fresh Herdr pane for a conversation Crook already owns.
   *
   * Deliberately not a transfer: ownership does not move, the runtime is not interrupted, and
   * nothing about the agent changes. A conversation with no pane is `active` and fully driveable —
   * losing the pane only cost it its place on screen — so this is a display repair, and the reason
   * it is gated at all is that a pane comes with a standby process in it. Two of those on one
   * session is the split brain the process fence exists to prevent, which is why an existing pane
   * is a refusal rather than a no-op.
   */
  async attachPane(id: ConversationId): Promise<void> {
    this.requireCrookControl(id);
    if (!this.controlService?.attachPane) {
      throw new ChatRegistryError(409, 'conflict', 'conversation control is not managed');
    }
    if (this.resolveControl(id).pane_attached !== false) {
      throw new ChatRegistryError(409, 'conflict', 'conversation already has a pane');
    }
    const result = await this.controlService.attachPane(id);
    this.refreshControl(id);
    if (!result.ok) throw new ChatRegistryError(409, result.code, result.message);
  }

  attachSocket(handle: SocketHandle, sink: ChatFrameSink): void {
    if (this.sockets.has(handle)) this.detachSocket(handle);
    this.sockets.set(handle, { sink, roots: new Set(), observed: new Set() });
    if (!this.safeSend(handle, helloFrame(this.store.gatewayEpoch))) return;
    this.safeSend(handle, listFrame(this.store.list(true)));
  }

  handleClientFrame(handle: SocketHandle, frame: ClientFrame): void {
    const socket = this.sockets.get(handle);
    if (!socket) return;
    if (frame.type === 'chat.subscribe') {
      this.subscribeSocket(
        handle,
        socket,
        frame.request_id,
        frame.epoch,
        frame.root_id,
        frame.cursors,
      );
    } else if (frame.type === 'chat.unsubscribe') {
      const conversation = this.store.get(frame.root_id);
      socket.roots.delete(conversation?.root_id ?? frame.root_id);
      this.refreshSocketObservations(socket);
    }
  }

  detachSocket(handle: SocketHandle): void {
    const socket = this.sockets.get(handle);
    if (!socket) return;
    socket.roots.clear();
    this.refreshSocketObservations(socket);
    this.sockets.delete(handle);
  }

  observationCount(id: ConversationId): number {
    return this.observationCounts.get(id) ?? 0;
  }

  async closeAll(): Promise<void> {
    this.closing = true;
    for (const handle of [...this.sockets.keys()]) this.detachSocket(handle);
    const sources = [...this.sources.values()];
    const results = await Promise.allSettled(
      sources.map(source => this.stopSource(source, 'shutdown')),
    );
    for (const [index, result] of results.entries()) {
      const source = sources[index];
      if (result.status === 'fulfilled' && source) {
        this.sources.delete(source.sourceId);
      }
    }
    for (const [id, sourceId] of this.conversationSources) {
      if (!this.sources.has(sourceId)) this.conversationSources.delete(id);
    }
    const failures = results
      .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      .map(result => result.reason);
    if (failures.length > 0)
      throw new AggregateError(failures, 'one or more sources failed to stop');
  }

  async discardSource(sourceId: string): Promise<void> {
    const source = this.sources.get(sourceId);
    if (source) {
      try {
        await this.stopSource(source, 'gone');
      } catch {}
      this.sources.delete(sourceId);
    }
    const retirements = this.removeOwnedConversations(sourceId, 'gone', sourceId);
    await Promise.allSettled(retirements);
  }

  private subscribeSocket(
    handle: SocketHandle,
    socket: SocketState,
    requestId: string,
    epoch: string,
    requestedRootId: ConversationId,
    cursors: Record<ConversationId, number>,
  ): void {
    if (epoch !== this.store.gatewayEpoch) {
      this.safeSend(handle, resetFrame(requestedRootId));
      return;
    }
    const selected = this.store.get(requestedRootId);
    if (!selected) {
      this.safeSend(handle, resetFrame(requestedRootId));
      return;
    }
    const rootId = selected.root_id;
    const subtreeIds = this.store.subtreeIds(rootId);
    const currentIds = new Set(subtreeIds);
    if (Object.keys(cursors).some(id => !currentIds.has(id))) {
      this.safeSend(handle, resetFrame(rootId));
      return;
    }
    socket.roots.add(rootId);

    for (const id of subtreeIds) {
      const resume = this.store.resume(id, cursors[id] ?? 0);
      if (!resume?.resumable) {
        this.safeSend(handle, resetFrame(id));
        return;
      }
      if (resume.conversation && !this.safeSend(handle, conversationFrame(resume.conversation))) {
        return;
      }
      if (
        resume.parts.length > 0 &&
        !this.safeSend(handle, partsFrame(id, resume.cursor, resume.parts))
      ) {
        return;
      }
    }
    const syncedCursors = Object.fromEntries(
      subtreeIds.map(id => [id, this.store.snapshot(id)?.cursor ?? 0]),
    );
    if (
      !this.safeSend(handle, syncedFrame(requestId, rootId, this.store.gatewayEpoch, syncedCursors))
    ) {
      return;
    }
    this.refreshSocketObservations(socket);
  }

  private refreshSocketObservations(socket: SocketState): void {
    const next = new Set<ConversationId>();
    for (const rootId of socket.roots) {
      for (const id of this.store.subtreeIds(rootId)) next.add(id);
    }
    const previous = socket.observed;
    socket.observed = next;
    for (const id of previous) {
      if (!next.has(id)) this.decrementObservation(id);
    }
    for (const id of next) {
      if (!previous.has(id)) this.incrementObservation(id);
    }
  }

  private incrementObservation(id: ConversationId): void {
    const previous = this.observationCounts.get(id) ?? 0;
    this.observationCounts.set(id, previous + 1);
    if (previous === 0) {
      const source = this.sourceFor(id);
      if (source) this.runSourceEffect(() => source.setObserved(id, true));
    }
  }

  private decrementObservation(id: ConversationId): void {
    const previous = this.observationCounts.get(id) ?? 0;
    if (previous <= 1) {
      this.observationCounts.delete(id);
      const source = this.sourceFor(id);
      if (source) this.runSourceEffect(() => source.setObserved(id, false));
    } else {
      this.observationCounts.set(id, previous - 1);
    }
  }

  private onStoreEvent(event: StoreEvent): void {
    if (event.type === 'conversation') {
      for (const [handle, socket] of [...this.sockets]) {
        if (
          socket.observed.has(event.conversation.id) ||
          socket.roots.has(event.conversation.root_id)
        ) {
          this.safeSend(handle, conversationFrame(event.conversation));
        }
      }
      for (const socket of this.sockets.values()) this.refreshSocketObservations(socket);
      if (event.conversation.parent_id === null) this.broadcastList();
      return;
    }
    if (event.type === 'parts') {
      for (const [handle, socket] of [...this.sockets]) {
        if (socket.observed.has(event.conversation_id)) {
          this.safeSend(handle, partsFrame(event.conversation_id, event.cursor, event.parts));
        }
      }
      return;
    }
    if (event.type === 'reset') {
      for (const [handle, socket] of [...this.sockets]) {
        if (socket.observed.has(event.conversation_id)) {
          this.safeSend(handle, resetFrame(event.conversation_id));
        }
      }
      return;
    }
    for (const [handle, socket] of [...this.sockets]) {
      socket.roots.delete(event.conversation_id);
      this.safeSend(handle, removedFrame(event.conversation_id, event.reason));
      this.refreshSocketObservations(socket);
    }
    this.broadcastList();
  }

  private broadcastList(): void {
    const frame = listFrame(this.store.list(true));
    for (const [handle] of [...this.sockets]) this.safeSend(handle, frame);
  }

  private pendingPermission(id: ConversationId, permissionId: string): PermissionPart {
    const permission = this.store
      .snapshot(id)
      ?.pending_permissions.find(part => part.permission_id === permissionId);
    if (!permission) throw new ChatRegistryError(404, 'not_found', 'pending permission not found');
    return permission;
  }

  private pendingQuestion(id: ConversationId, questionId: string): QuestionPart {
    const question = this.store
      .snapshot(id)
      ?.parts.find(
        (part): part is QuestionPart =>
          part.type === 'question' && part.state === 'pending' && part.question_id === questionId,
      );
    if (!question) throw new ChatRegistryError(404, 'not_found', 'pending question not found');
    return question;
  }

  /**
   * Requires only that ownership is not in motion, whoever holds it. What a mutation still needs
   * beyond this is its own business: {@link requireCrookControl} adds the ownership claim.
   */
  private requireSettledControl(id: ConversationId): Conversation {
    const conversation = this.requireConversation(id);
    const control = this.resolveControl(conversation);
    this.projectControl(conversation, control);
    if (control.state === 'recovery_required') {
      throw new ChatRegistryError(409, 'recovery_required', 'conversation requires recovery');
    }
    if (control.state === 'transferring' || this.activeTransfers.has(id)) {
      throw new ChatRegistryError(409, 'busy', 'conversation control is transferring');
    }
    return this.requireConversation(id);
  }

  private requireCrookControl(id: ConversationId): Conversation {
    const conversation = this.requireSettledControl(id);
    const control = this.resolveControl(conversation);
    if (control.owner !== 'crook') {
      throw new ChatRegistryError(
        409,
        'read_only',
        'conversation is read-only while Herdr owns it',
      );
    }
    return this.requireConversation(id);
  }

  private requireConversation(id: ConversationId): Conversation {
    const conversation = this.store.get(id);
    if (!conversation) throw new ChatRegistryError(404, 'not_found', 'conversation not found');
    return conversation;
  }

  private resolveControl(value: Conversation | ConversationId): ConversationControl {
    const conversation = typeof value === 'string' ? this.requireConversation(value) : value;
    if (this.activeTransfers.has(conversation.id) && conversation.control) {
      return conversation.control;
    }
    if (this.controlService) {
      return (
        this.controlService.control(conversation.id) ?? {
          owner: conversation.control?.owner ?? 'herdr',
          state: 'recovery_required',
          target: null,
          available_targets: [],
          // Distinct from any recorded failure: the runtime has no ownership record for this
          // conversation at all, so there is no diagnostic to read and nothing to hand back to.
          reason: 'Crook is no longer tracking this agent, so control cannot be established.',
        }
      );
    }
    return conversation.control ?? legacyControl();
  }

  private refreshControl(id: ConversationId): void {
    const conversation = this.store.get(id);
    if (conversation) this.projectControl(conversation, this.resolveControl(conversation));
  }

  /** Re-derives one conversation's control and features from the ownership service. */
  refreshConversationControl(id: ConversationId): void {
    const conversation = this.store.get(id);
    if (!conversation) return;
    this.projectControl(conversation, this.resolveControl(conversation));
  }

  private projectControl(conversation: Conversation, control: ConversationControl): void {
    const nextFeatures = controlledFeatures(conversation, control);
    const nextStatus = controlledStatus(conversation, control);
    if (
      equivalent(conversation.control, control) &&
      equivalent(conversation.features, nextFeatures) &&
      conversation.status === nextStatus
    ) {
      return;
    }
    const { seq: _seq, created_at, updated_at: _updatedAt, ...upsert } = conversation;
    this.store.upsertConversation({
      ...upsert,
      control: structuredClone(control),
      features: nextFeatures,
      status: nextStatus,
      ...(nextStatus === 'error' ? { attention: 'error' as const } : {}),
      created_at,
    });
  }

  private requireFeature(id: ConversationId, feature: ConversationFeature): Conversation {
    const conversation = this.store.get(id);
    if (!conversation) throw new ChatRegistryError(404, 'not_found', 'conversation not found');
    if (!conversation.features.includes(feature)) {
      throw new ChatRegistryError(
        409,
        'unsupported',
        `feature is not supported: ${feature}`,
        feature,
      );
    }
    return conversation;
  }

  private requireSource(id: ConversationId): AgentSource {
    const source = this.sourceFor(id);
    if (!source) throw new ChatRegistryError(404, 'not_found', 'conversation not found');
    return source;
  }

  private sourceFor(id: ConversationId): AgentSource | undefined {
    const sourceId = this.conversationSources.get(id);
    return sourceId ? this.sources.get(sourceId) : undefined;
  }

  private sourceOwns(sourceId: string, id: ConversationId): boolean {
    return this.sources.has(sourceId) && this.conversationSources.get(id) === sourceId;
  }

  private queueSourceEvent(sourceId: string, emit: () => void): void {
    if (this.startingSources.has(sourceId)) {
      this.pendingSourceEvents.get(sourceId)?.push(emit);
      return;
    }
    emit();
  }

  private flushStartingSource(sourceId: string): void {
    const pending = this.pendingSourceEvents.get(sourceId) ?? [];
    while (pending.length > 0) {
      const ownershipBackup = new Map(this.conversationSources);
      const effects: (() => void)[] = [];
      this.deferredSourceEffects = effects;
      try {
        this.store.transaction(() => {
          while (pending.length > 0) pending.shift()?.();
        });
      } catch (error) {
        this.conversationSources.clear();
        for (const [id, owner] of ownershipBackup) this.conversationSources.set(id, owner);
        throw error;
      } finally {
        this.deferredSourceEffects = null;
      }
      for (const effect of effects) {
        try {
          effect();
        } catch {
          // Observation startup failure must not corrupt committed source ownership.
        }
      }
    }
    this.startingSources.delete(sourceId);
    this.pendingSourceEvents.delete(sourceId);
  }

  private runSourceEffect(effect: () => void): void {
    if (this.deferredSourceEffects) this.deferredSourceEffects.push(effect);
    else effect();
  }

  private applyConversation(
    sourceId: string,
    input: Parameters<AdapterEmitter['conversation']>[0],
  ): void {
    if (!this.sources.has(sourceId)) return;
    const previousSourceId = this.conversationSources.get(input.id);
    if (previousSourceId && previousSourceId !== sourceId) {
      throw new Error(`conversation already has a stable source: ${input.id}`);
    }
    this.conversationSources.set(input.id, sourceId);
    try {
      const current = this.store.get(input.id);
      const candidate = {
        ...input,
        control:
          this.activeTransfers.has(input.id) && current?.control
            ? current.control
            : this.controlService
              ? (this.controlService.control(input.id) ?? {
                  owner: current?.control?.owner ?? input.control?.owner ?? ('herdr' as const),
                  state: 'recovery_required' as const,
                  target: null,
                  available_targets: [],
                })
              : (input.control ?? current?.control ?? legacyControl()),
      };
      candidate.features = controlledFeatures(candidate, candidate.control);
      this.store.upsertConversation(candidate);
    } catch (error) {
      if (previousSourceId) this.conversationSources.set(input.id, previousSourceId);
      else this.conversationSources.delete(input.id);
      throw error;
    }
  }

  private retireIfUnowned(sourceId: string, reason: 'gone' | 'user'): Promise<void> | null {
    if (this.closing || [...this.conversationSources.values()].includes(sourceId)) return null;
    const source = this.sources.get(sourceId);
    if (!source) return this.stoppingSources.get(sourceId) ?? null;
    const stopping = this.stopSource(source, reason);
    void stopping
      .then(() => {
        if (
          this.sources.get(sourceId) === source &&
          ![...this.conversationSources.values()].includes(sourceId)
        ) {
          this.sources.delete(sourceId);
        }
      })
      .catch(() => {});
    return stopping;
  }

  private stopSource(source: AgentSource, reason: 'shutdown' | 'gone' | 'user'): Promise<void> {
    const existing = this.stoppingSources.get(source.sourceId);
    if (existing) return existing;
    const stopping = Promise.resolve()
      .then(() => source.stop(reason))
      .finally(() => {
        if (this.stoppingSources.get(source.sourceId) === stopping) {
          this.stoppingSources.delete(source.sourceId);
        }
      });
    this.stoppingSources.set(source.sourceId, stopping);
    return stopping;
  }

  private removeOwnedConversations(
    sourceId: string,
    reason: 'closed' | 'gone',
    skipRetireSourceId?: string,
  ): Promise<void>[] {
    const retirements: Promise<void>[] = [];
    const owned = [...this.conversationSources]
      .filter((entry): entry is [ConversationId, string] => entry[1] === sourceId)
      .map(([id]) => id);
    for (const id of owned) {
      if (!this.conversationSources.has(id)) continue;
      const removed = this.store.remove(id, reason);
      retirements.push(
        ...this.clearRemovedMappings(
          removed,
          reason === 'gone' ? 'gone' : 'user',
          skipRetireSourceId,
        ),
      );
    }
    return retirements;
  }

  private clearRemovedMappings(
    removed: ConversationId[],
    stopReason: 'gone' | 'user',
    skipRetireSourceId?: string,
  ): Promise<void>[] {
    const owners = new Set(
      removed
        .map(id => this.conversationSources.get(id))
        .filter((sourceId): sourceId is string => sourceId !== undefined),
    );
    for (const id of removed) this.conversationSources.delete(id);
    return [...owners]
      .filter(sourceId => sourceId !== skipRetireSourceId)
      .map(sourceId => this.retireAfterCommit(sourceId, stopReason))
      .filter((stopping): stopping is Promise<void> => stopping !== null);
  }

  private retireAfterCommit(sourceId: string, reason: 'gone' | 'user'): Promise<void> | null {
    if (this.deferredSourceEffects) {
      this.deferredSourceEffects.push(() => {
        this.retireIfUnowned(sourceId, reason);
      });
      return null;
    }
    return this.retireIfUnowned(sourceId, reason);
  }

  private safeSend(handle: SocketHandle, frame: ChatFrame): boolean {
    const socket = this.sockets.get(handle);
    if (!socket) return false;
    try {
      socket.sink(frame);
      return true;
    } catch {
      this.detachSocket(handle);
      return false;
    }
  }
}

/**
 * Adds the features the registry itself owns rather than the source. `close` is always offered on
 * a root because dropping a conversation is Crook's own bookkeeping, not the agent's — the
 * conversations most in need of closing are exactly the ones whose ownership is broken.
 */
function controlledFeatures(
  conversation: { parent_id: string | null; features: ConversationFeature[] },
  control: ConversationControl,
): ConversationFeature[] {
  const features = new Set(conversation.features);
  if (control.available_targets.length > 0) features.add('control.transfer');
  else features.delete('control.transfer');
  if (conversation.parent_id === null) features.add('close');
  return [...features];
}

/**
 * A conversation that needs recovery has no runtime reporting on it, so whatever status it is
 * carrying is frozen rather than current — every status, not only the in-flight ones. Leaving
 * `working` in place made orphaned conversations look busy forever, which is precisely why they
 * seemed impossible to get rid of; leaving `idle` in place was the quieter half of the same lie,
 * and read as a healthy agent resting between turns that had inexplicably lost its transfer
 * button. The row says something is wrong with it, which is the one thing that is still true.
 */
function controlledStatus(
  conversation: Conversation,
  control: ConversationControl,
): Conversation['status'] {
  return control.state === 'recovery_required' ? 'error' : conversation.status;
}

function legacyControl(): ConversationControl {
  return {
    owner: 'crook',
    state: 'active',
    target: null,
    available_targets: [],
  };
}

function isPendingQuestion(
  part: ChatTreeSnapshot['nodes'][number]['parts'][number],
): part is QuestionPart {
  return part.type === 'question' && part.state === 'pending';
}

function equivalent(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
