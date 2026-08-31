import { randomUUID } from 'node:crypto';
import type { ConversationId } from '@crook/shared';
import type { AdapterEmitter, ConversationUpsert, PartUpsert } from '../adapters/types.ts';
import type { ProviderKind } from './ownership/process-fence.ts';
import type { ProviderCursorWriter, ProviderEvent, ProviderInteraction } from './types.ts';

const MAX_PART_BATCH = 500;

interface ProviderProjectorOptions {
  conversationId: ConversationId;
  provider: ProviderKind;
  emit: AdapterEmitter;
  initialConversation: ConversationUpsert;
  retainedConversations?: ConversationUpsert[] | undefined;
  cursorWriter?: ProviderCursorWriter | undefined;
  onError?: ((error: unknown) => void) | undefined;
}

export class ProviderProjector {
  private readonly conversations = new Map<ConversationId, ConversationUpsert>();
  private readonly parts = new Map<string, PartUpsert>();
  private readonly interactions = new Map<string, ProviderInteraction>();
  private readonly pendingParts = new Map<ConversationId, PartUpsert[]>();
  private readonly queue: ProviderEvent[] = [];
  private readonly batchedParts: PartUpsert[] = [];
  private batchedConversationId: ConversationId | null = null;
  private flushScheduled = false;
  private draining = false;
  private suppressParts = false;
  private pendingError: unknown;

  constructor(private readonly options: ProviderProjectorOptions) {
    this.conversations.set(
      options.initialConversation.id,
      structuredClone(options.initialConversation),
    );
    for (const conversation of options.retainedConversations ?? []) {
      this.conversations.set(conversation.id, structuredClone(conversation));
    }
  }

  push(event: ProviderEvent): void {
    this.queue.push(structuredClone(event));
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length > 0) {
        const next = this.queue.shift();
        if (next) this.apply(next);
      }
      this.flushParts();
    } catch (error) {
      this.queue.length = 0;
      this.batchedParts.length = 0;
      this.batchedConversationId = null;
      this.pendingError ??= error;
      this.options.onError?.(error);
    } finally {
      this.draining = false;
    }
  }

  projectRoot(): void {
    this.emitConversation(structuredClone(this.rootConversation()));
  }

  /**
   * Applies events whose parts belong *before* everything already projected.
   *
   * Part order downstream is insertion order, all the way through the store's row positions and
   * the phone's `part_ids`, so older history cannot simply be appended — it would render under the
   * newest reply. Instead the parts are applied with emission held back, moved to the front of the
   * projection, and the affected conversations are reprojected. Every consumer already treats a
   * reset as "re-read this transcript", so a page of earlier history lands as one ordered rewrite
   * rather than as a stream of out-of-place parts.
   */
  prependEvents(events: ProviderEvent[]): void {
    if (events.length === 0) return;
    const before = new Set(this.parts.keys());
    this.suppressParts = true;
    try {
      for (const event of events) this.push(event);
    } finally {
      this.suppressParts = false;
    }
    if (this.pendingError !== undefined) return;
    const entries = [...this.parts.entries()];
    const added = entries.filter(([key]) => !before.has(key));
    if (added.length === 0) return;
    this.parts.clear();
    for (const [key, part] of added) this.parts.set(key, part);
    for (const [key, part] of entries) if (before.has(key)) this.parts.set(key, part);
    const touched = new Set(added.map(([, part]) => part.conversation_id));
    touched.add(this.options.conversationId);
    for (const conversationId of touched) this.reprojectParts(conversationId);
  }

  patchRoot(patch: Partial<ConversationUpsert>): void {
    const current = this.rootConversation();
    this.upsertConversation({ ...current, ...structuredClone(patch) });
  }

  async flush(): Promise<void> {
    this.flushParts();
    if (this.pendingError === undefined) return;
    const error = this.pendingError;
    this.pendingError = undefined;
    throw error;
  }

  /**
   * Providers emit one event per part, so a hydration or a token stream arrives as a long
   * synchronous burst. Coalescing that burst into one downstream write keeps the store, the
   * database, and the websocket from doing O(parts²) work per transfer.
   */
  private queueParts(conversationId: ConversationId, parts: PartUpsert[]): void {
    // Held back while `prependEvents` reorders the projection; it reprojects afterwards.
    if (this.suppressParts) return;
    if (this.batchedConversationId !== null && this.batchedConversationId !== conversationId) {
      this.flushParts();
    }
    this.batchedConversationId = conversationId;
    this.batchedParts.push(...parts);
    if (this.batchedParts.length >= MAX_PART_BATCH) {
      this.flushParts();
      return;
    }
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    queueMicrotask(() => {
      this.flushScheduled = false;
      try {
        this.flushParts();
      } catch (error) {
        this.pendingError ??= error;
        this.options.onError?.(error);
      }
    });
  }

  private flushParts(): void {
    if (this.batchedParts.length === 0) {
      this.batchedConversationId = null;
      return;
    }
    const conversationId = this.batchedConversationId;
    const parts = this.batchedParts.splice(0);
    this.batchedConversationId = null;
    if (conversationId) this.options.emit.parts(conversationId, parts);
  }

  private emitConversation(conversation: ConversationUpsert): void {
    this.flushParts();
    this.options.emit.conversation(conversation);
  }

  private emitReset(conversationId: ConversationId): void {
    this.flushParts();
    this.options.emit.reset(conversationId);
  }

  private emitRemoved(conversationId: ConversationId, reason: 'closed' | 'gone'): void {
    this.flushParts();
    this.options.emit.removed(conversationId, reason);
  }

  private apply(event: ProviderEvent): void {
    switch (event.type) {
      case 'conversation.upserted':
        this.upsertConversation(event.conversation);
        return;
      case 'part.upserted':
        this.upsertPart(event.part);
        return;
      case 'part.removed':
        this.removePart(event.conversationId, event.partId);
        return;
      case 'conversation.removed':
        this.removeConversation(event.conversationId, event.reason);
        return;
      case 'conversation.reset':
        this.resetConversation(event.conversationId);
        return;
      case 'status.changed': {
        const conversation = this.rootConversation();
        this.upsertConversation({ ...conversation, status: event.status });
        return;
      }
      case 'interaction.opened': {
        this.interactions.set(event.interaction.id, structuredClone(event.interaction));
        if (event.interaction.type === 'permission') {
          this.upsertPart(event.interaction.part);
          this.patchConversation(event.interaction.conversationId, { attention: 'permission' });
        } else {
          this.upsertPart({
            id: `question:${event.interaction.id}`,
            conversation_id: event.interaction.conversationId,
            message_id: null,
            role: 'assistant',
            streaming: false,
            type: 'question',
            question_id: event.interaction.id,
            questions: event.interaction.questions,
            state: 'pending',
            answers: null,
          });
          const hasPendingPermission = [...this.interactions.values()].some(
            pending =>
              pending.type === 'permission' &&
              pending.conversationId === event.interaction.conversationId,
          );
          if (!hasPendingPermission) {
            this.patchConversation(event.interaction.conversationId, { attention: 'question' });
          }
        }
        return;
      }
      case 'interaction.resolved': {
        const interaction = this.interactions.get(event.id);
        if (!interaction) throw new Error(`provider interaction not found: ${event.id}`);
        this.interactions.delete(event.id);
        if (interaction.type === 'permission') {
          this.upsertPart({
            ...interaction.part,
            state: event.outcome.state,
            answered_with: event.outcome.answeredWith ?? null,
            streaming: false,
          });
        } else {
          this.upsertPart({
            id: `question:${interaction.id}`,
            conversation_id: interaction.conversationId,
            message_id: null,
            role: 'assistant',
            streaming: false,
            type: 'question',
            question_id: interaction.id,
            questions: interaction.questions,
            state: event.outcome.state,
            answers: event.outcome.answers ?? null,
          });
        }
        this.projectAttention(interaction.conversationId);
        return;
      }
      case 'resume.updated':
        this.options.cursorWriter?.setProviderCursor(
          this.options.conversationId,
          this.options.provider,
          event.cursor.version,
          event.cursor.value,
        );
        return;
      case 'runtime.error': {
        const conversation = this.rootConversation();
        this.upsertConversation({ ...conversation, status: 'error', attention: 'error' });
        this.upsertPart({
          id: `runtime-error:${randomUUID()}`,
          conversation_id: this.options.conversationId,
          message_id: null,
          role: 'system',
          streaming: false,
          type: 'error',
          text: event.message,
          recoverable: event.recoverable,
        });
      }
    }
  }

  private rootConversation(): ConversationUpsert {
    const conversation = this.conversations.get(this.options.conversationId);
    if (!conversation) throw new Error('managed root conversation has not been projected');
    return conversation;
  }

  private upsertConversation(conversation: ConversationUpsert): void {
    const current = this.conversations.get(conversation.id);
    if (current && equivalent(current, conversation)) return;
    const value = structuredClone(conversation);
    this.conversations.set(value.id, value);
    this.emitConversation(value);
    const pending = this.pendingParts.get(value.id);
    if (!pending) return;
    this.pendingParts.delete(value.id);
    for (const part of pending) this.upsertPart(part);
  }

  private upsertPart(part: PartUpsert): void {
    if (!this.conversations.has(part.conversation_id)) {
      const pending = this.pendingParts.get(part.conversation_id) ?? [];
      pending.push(structuredClone(part));
      this.pendingParts.set(part.conversation_id, pending);
      return;
    }
    const key = `${part.conversation_id}\0${part.id}`;
    const current = this.parts.get(key);
    if (current && equivalent(current, part)) return;
    const value = structuredClone(part);
    this.parts.set(key, value);
    this.queueParts(value.conversation_id, [value]);
  }

  private removePart(conversationId: ConversationId, partId: string): void {
    this.parts.delete(`${conversationId}\0${partId}`);
    let interactionRemoved = false;
    for (const [id, interaction] of this.interactions) {
      const interactionPartId =
        interaction.type === 'permission' ? interaction.part.id : `question:${interaction.id}`;
      if (interaction.conversationId === conversationId && interactionPartId === partId) {
        this.interactions.delete(id);
        interactionRemoved = true;
      }
    }
    this.reprojectParts(conversationId);
    if (interactionRemoved) this.projectAttention(conversationId);
  }

  private resetConversation(conversationId: ConversationId): void {
    for (const key of this.parts.keys()) {
      if (key.startsWith(`${conversationId}\0`)) this.parts.delete(key);
    }
    this.pendingParts.delete(conversationId);
    for (const [id, interaction] of this.interactions) {
      if (interaction.conversationId === conversationId) this.interactions.delete(id);
    }
    this.emitReset(conversationId);
    this.patchConversation(conversationId, { attention: null });
  }

  private removeConversation(conversationId: ConversationId, reason: 'closed' | 'gone'): void {
    const removed = new Set<ConversationId>([conversationId]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const conversation of this.conversations.values()) {
        if (
          conversation.parent_id &&
          removed.has(conversation.parent_id) &&
          !removed.has(conversation.id)
        ) {
          removed.add(conversation.id);
          changed = true;
        }
      }
    }
    for (const id of removed) {
      this.conversations.delete(id);
      this.pendingParts.delete(id);
      for (const key of this.parts.keys()) {
        if (key.startsWith(`${id}\0`)) this.parts.delete(key);
      }
      for (const [interactionId, interaction] of this.interactions) {
        if (interaction.conversationId === id) this.interactions.delete(interactionId);
      }
    }
    this.emitRemoved(conversationId, reason);
  }

  private reprojectParts(conversationId: ConversationId): void {
    this.emitReset(conversationId);
    const retained = [...this.parts.entries()]
      .filter(([key]) => key.startsWith(`${conversationId}\0`))
      .map(([, part]) => structuredClone(part));
    if (retained.length > 0) this.queueParts(conversationId, retained);
  }

  private patchConversation(id: ConversationId, patch: Partial<ConversationUpsert>): void {
    const current = this.conversations.get(id);
    if (!current) throw new Error(`provider conversation not found: ${id}`);
    this.upsertConversation({ ...current, ...structuredClone(patch) });
  }

  private projectAttention(conversationId: ConversationId): void {
    const pending = [...this.interactions.values()].filter(
      interaction => interaction.conversationId === conversationId,
    );
    const attention = pending.some(interaction => interaction.type === 'permission')
      ? 'permission'
      : pending.some(interaction => interaction.type === 'question')
        ? 'question'
        : null;
    this.patchConversation(conversationId, { attention });
  }
}

function equivalent(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
