import { createHash } from 'node:crypto';
import type {
  Attachment,
  ChatPart,
  ChatTreeSnapshot,
  Conversation,
  ConversationId,
  ConversationSnapshot,
  PermissionPart,
} from '@crook/shared';
import { chatPartSchema, conversationSchema } from '@crook/shared';
import type { Statement } from 'better-sqlite3';
import type { ConversationUpsert, PartUpsert } from '../adapters/types.ts';
import type { CrookDatabase } from '../storage/database.ts';

const CHAT_PART_WINDOW = 2_000;

interface ConversationRecord {
  conversation: Conversation;
  parts: Map<string, ChatPart>;
  cursor: number;
  truncatedBeforeSeq: number | null;
  /**
   * Durable row order for `parts`, mirroring the insertion order of the map. Positions are
   * assigned once and never reused so a part update rewrites exactly one row.
   */
  positions: Map<string, number>;
  nextPosition: number;
}

export type StoreEvent =
  | { type: 'conversation'; conversation: Conversation }
  | { type: 'parts'; conversation_id: ConversationId; cursor: number; parts: ChatPart[] }
  | { type: 'removed'; conversation_id: ConversationId; reason: 'closed' | 'gone' }
  | { type: 'reset'; conversation_id: ConversationId };

interface ConversationResume {
  resumable: boolean;
  conversation: Conversation | null;
  parts: ChatPart[];
  cursor: number;
}

interface ChatStoreOptions {
  partWindow?: number | undefined;
  now?: (() => number) | undefined;
  database?: CrookDatabase | undefined;
}

type PromptCommandState = 'submitting' | 'accepted' | 'delivery_unknown' | 'failed' | 'reconciled';

interface PromptCommand {
  conversation_id: ConversationId;
  client_prompt_id: string;
  echo_part_id: string;
  state: PromptCommandState;
  last_error: string | null;
}

interface MemoryPromptCommand extends PromptCommand {
  payload_hash: string;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

export class ChatStore {
  private readonly records = new Map<ConversationId, ConversationRecord>();
  private readonly commands = new Map<string, MemoryPromptCommand>();
  private readonly listeners = new Set<(event: StoreEvent) => void>();
  private readonly partWindow: number;
  private readonly now: () => number;
  private readonly database: CrookDatabase | undefined;
  /**
   * Prepared statements, by SQL. Every write here runs on the hot path — a streaming turn writes a
   * row per token — and re-preparing the same statement each time was pure parse cost.
   */
  private readonly statements = new Map<string, Statement>();
  private transactionEvents: StoreEvent[] | null = null;

  constructor(options: ChatStoreOptions = {}) {
    this.partWindow = options.partWindow ?? CHAT_PART_WINDOW;
    if (!Number.isInteger(this.partWindow) || this.partWindow < 1) {
      throw new Error('partWindow must be a positive integer');
    }
    this.now = options.now ?? Date.now;
    this.database = options.database;
    this.restore();
  }

  get gatewayEpoch(): string {
    return this.database?.epoch ?? 'memory';
  }

  subscribe(listener: (event: StoreEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  transaction<T>(run: () => T): T {
    if (this.transactionEvents) throw new Error('nested store transactions are not supported');
    const backup = this.cloneRecords();
    const commandBackup = new Map(this.commands);
    this.transactionEvents = [];
    let result: T;
    try {
      result = this.database ? this.database.transaction(run) : run();
    } catch (error) {
      this.records.clear();
      for (const [id, record] of backup) this.records.set(id, record);
      this.commands.clear();
      for (const [id, command] of commandBackup) this.commands.set(id, command);
      this.transactionEvents = null;
      throw error;
    }
    const events = this.transactionEvents;
    this.transactionEvents = null;
    for (const event of events) this.emit(event);
    return result;
  }

  upsertConversation(input: ConversationUpsert): Conversation {
    const existing = this.records.get(input.id);
    this.assertConversationIdentity(input, existing?.conversation);
    const timestamp = this.now();
    const cursor = (existing?.cursor ?? 0) + 1;
    const conversation = conversationSchema.parse({
      ...clone(input),
      created_at: existing?.conversation.created_at ?? input.created_at ?? timestamp,
      updated_at: timestamp,
      seq: cursor,
    });
    // An observation that says nothing new is not an update. A Herdr-owned pane is re-read at least
    // once a second per open chat and again on every pane event, and each of those used to bump the
    // cursor, rewrite the row, re-sort the board and push the whole ~10KB scrape to every socket —
    // open chat or not — for a screen that had not changed. Returning the stored conversation
    // unchanged removes all of that at once, and leaves the cursor where every client already is.
    if (existing && sameConversation(existing.conversation, conversation)) {
      return clone(existing.conversation);
    }
    const record: ConversationRecord = existing
      ? {
          conversation,
          parts: new Map(existing.parts),
          cursor,
          truncatedBeforeSeq: existing.truncatedBeforeSeq,
          positions: new Map(existing.positions),
          nextPosition: existing.nextPosition,
        }
      : {
          conversation,
          parts: new Map(),
          cursor,
          truncatedBeforeSeq: null,
          positions: new Map(),
          nextPosition: 0,
        };
    this.persistConversationRow(record);
    this.records.set(input.id, record);
    this.emit({ type: 'conversation', conversation: clone(conversation) });
    return clone(conversation);
  }

  upsertParts(id: ConversationId, inputs: PartUpsert[]): ChatPart[] {
    const record = this.requireRecord(id);
    if (inputs.length === 0) return [];

    const stagedParts = new Map(record.parts);
    const positions = new Map(record.positions);
    let nextPosition = record.nextPosition;
    const changed = new Map<string, ChatPart>();
    const evictedIds: string[] = [];
    let cursor = record.cursor;
    let truncatedBeforeSeq = record.truncatedBeforeSeq;
    for (const input of inputs) {
      if (input.conversation_id !== id) {
        throw new Error(`part ${input.id} belongs to a different conversation`);
      }
      const existing = stagedParts.get(input.id);
      const timestamp = this.now();
      cursor += 1;
      const part = chatPartSchema.parse({
        ...clone(input),
        created_at: existing?.created_at ?? input.created_at ?? timestamp,
        updated_at: timestamp,
        seq: cursor,
      });
      stagedParts.set(part.id, part);
      if (!positions.has(part.id)) positions.set(part.id, nextPosition++);
      changed.set(part.id, part);
    }

    while (stagedParts.size > this.partWindow) {
      const oldestId = stagedParts.keys().next().value as string | undefined;
      if (oldestId === undefined) break;
      const evicted = stagedParts.get(oldestId);
      stagedParts.delete(oldestId);
      positions.delete(oldestId);
      evictedIds.push(oldestId);
      if (evicted) {
        truncatedBeforeSeq = Math.max(truncatedBeforeSeq ?? 0, evicted.seq);
      }
    }

    const nextRecord: ConversationRecord = {
      conversation: record.conversation,
      parts: stagedParts,
      cursor,
      truncatedBeforeSeq,
      positions,
      nextPosition,
    };
    this.persistConversationRow(nextRecord);
    this.persistParts(nextRecord, [...changed.values()], evictedIds);
    this.records.set(id, nextRecord);
    const parts = [...changed.values()].map(clone);
    if (parts.length > 0) {
      this.emit({ type: 'parts', conversation_id: id, cursor: nextRecord.cursor, parts });
    }
    return parts;
  }

  reset(id: ConversationId): void {
    const record = this.requireRecord(id);
    const cursor = record.cursor + 1;
    const nextRecord: ConversationRecord = {
      cursor,
      parts: new Map(),
      truncatedBeforeSeq: cursor,
      positions: new Map(),
      nextPosition: record.nextPosition,
      conversation: {
        ...record.conversation,
        seq: cursor,
        updated_at: this.now(),
      },
    };
    this.persistConversationRow(nextRecord);
    this.database?.handle.prepare('DELETE FROM parts WHERE conversation_id = ?').run(id);
    this.records.set(id, nextRecord);
    this.emit({ type: 'reset', conversation_id: id });
  }

  remove(id: ConversationId, reason: 'closed' | 'gone'): ConversationId[] {
    if (!this.records.has(id)) return [];
    const removed = this.descendantsOf(id).sort((a, b) => b.depth - a.depth);
    this.database?.handle.prepare('DELETE FROM conversations WHERE conversation_id = ?').run(id);
    for (const conversation of removed) {
      this.records.delete(conversation.id);
      for (const key of this.commands.keys()) {
        if (key.startsWith(`${conversation.id}\0`)) this.commands.delete(key);
      }
      this.emit({ type: 'removed', conversation_id: conversation.id, reason });
    }
    return removed.map(conversation => conversation.id);
  }

  get(id: ConversationId): Conversation | null {
    const conversation = this.records.get(id)?.conversation;
    return conversation ? clone(conversation) : null;
  }

  getPart(id: ConversationId, partId: string): ChatPart | null {
    const part = this.records.get(id)?.parts.get(partId);
    return part ? clone(part) : null;
  }

  list(rootsOnly = false): Conversation[] {
    return [...this.records.values()]
      .map(record => record.conversation)
      .filter(conversation => !rootsOnly || conversation.parent_id === null)
      .sort((a, b) => b.updated_at - a.updated_at || a.id.localeCompare(b.id))
      .map(clone);
  }

  snapshot(id: ConversationId): ConversationSnapshot | null {
    const record = this.records.get(id);
    if (!record) return null;
    const parts = [...record.parts.values()].map(clone);
    return {
      conversation: clone(record.conversation),
      parts,
      pending_permissions: parts.filter(isPendingPermission),
      cursor: record.cursor,
      truncated_before_seq: record.truncatedBeforeSeq,
    };
  }

  treeSnapshot(id: ConversationId): ChatTreeSnapshot | null {
    const selected = this.records.get(id)?.conversation;
    if (!selected) return null;
    const rootId = selected.root_id;
    const nodes = [...this.records.values()]
      .filter(record => record.conversation.root_id === rootId)
      .sort(
        (a, b) =>
          a.conversation.depth - b.conversation.depth ||
          a.conversation.created_at - b.conversation.created_at ||
          a.conversation.id.localeCompare(b.conversation.id),
      )
      .map(record => this.snapshot(record.conversation.id))
      .filter((snapshot): snapshot is ConversationSnapshot => snapshot !== null);
    return { root_id: rootId, nodes };
  }

  resume(id: ConversationId, cursor: number): ConversationResume | null {
    const record = this.records.get(id);
    if (!record) return null;
    const resumable =
      cursor <= record.cursor &&
      (record.truncatedBeforeSeq === null || cursor >= record.truncatedBeforeSeq);
    if (!resumable) {
      return { resumable: false, conversation: null, parts: [], cursor: record.cursor };
    }
    return {
      resumable: true,
      conversation: record.conversation.seq > cursor ? clone(record.conversation) : null,
      parts: [...record.parts.values()].filter(part => part.seq > cursor).map(clone),
      cursor: record.cursor,
    };
  }

  subtreeIds(rootId: ConversationId): ConversationId[] {
    return [...this.records.values()]
      .map(record => record.conversation)
      .filter(conversation => conversation.root_id === rootId)
      .sort((a, b) => a.depth - b.depth || a.created_at - b.created_at)
      .map(conversation => conversation.id);
  }

  preparePrompt(input: {
    conversationId: ConversationId;
    clientPromptId: string;
    echoPartId: string;
    text: string;
    attachments?: Attachment[] | undefined;
  }): { echoPartId: string; created: boolean } {
    this.requireRecord(input.conversationId);
    const key = commandKey(input.conversationId, input.clientPromptId);
    const payload = JSON.stringify({
      text: input.text,
      attachments: (input.attachments ?? []).map(attachment => ({
        name: attachment.name,
        media_type: attachment.media_type,
        url: attachment.url,
      })),
    });
    const payloadHash = createHash('sha256').update(payload).digest('hex');
    const existing = this.readCommand(input.conversationId, input.clientPromptId);
    if (existing) {
      if (existing.payload_hash !== payloadHash) {
        throw new Error('client_prompt_id was already used with different content');
      }
      return { echoPartId: existing.echo_part_id, created: false };
    }

    const timestamp = this.now();
    const command: MemoryPromptCommand = {
      conversation_id: input.conversationId,
      client_prompt_id: input.clientPromptId,
      echo_part_id: input.echoPartId,
      payload_hash: payloadHash,
      state: 'submitting',
      last_error: null,
    };
    this.transaction(() => {
      this.database?.handle
        .prepare(
          `INSERT INTO client_commands(
             conversation_id, client_prompt_id, echo_part_id, payload_hash, payload,
             state, last_error, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, 'submitting', NULL, ?, ?)`,
        )
        .run(
          input.conversationId,
          input.clientPromptId,
          input.echoPartId,
          payloadHash,
          payload,
          timestamp,
          timestamp,
        );
      this.commands.set(key, command);
      this.upsertParts(input.conversationId, [
        {
          id: input.echoPartId,
          conversation_id: input.conversationId,
          message_id: null,
          role: 'user',
          streaming: false,
          type: 'text',
          text: input.text,
          format: 'markdown',
          language: null,
          client_prompt_id: input.clientPromptId,
        },
      ]);
    });
    return { echoPartId: input.echoPartId, created: true };
  }

  setPromptCommandState(
    conversationId: ConversationId,
    clientPromptId: string,
    state: PromptCommandState,
    error: string | null = null,
  ): void {
    const key = commandKey(conversationId, clientPromptId);
    const existing = this.readCommand(conversationId, clientPromptId);
    if (!existing) throw new Error('prompt command not found');
    this.database?.handle
      .prepare(
        `UPDATE client_commands
         SET state = ?, last_error = ?, updated_at = ?
         WHERE conversation_id = ? AND client_prompt_id = ?`,
      )
      .run(state, error, this.now(), conversationId, clientPromptId);
    this.commands.set(key, { ...existing, state, last_error: error });
  }

  promptCommand(conversationId: ConversationId, clientPromptId: string): PromptCommand | null {
    const command = this.readCommand(conversationId, clientPromptId);
    if (!command) return null;
    const { payload_hash: _payloadHash, ...publicCommand } = command;
    return clone(publicCommand);
  }

  private descendantsOf(id: ConversationId): Conversation[] {
    const descendants = new Set<ConversationId>([id]);
    let found = true;
    while (found) {
      found = false;
      for (const { conversation } of this.records.values()) {
        if (
          conversation.parent_id !== null &&
          descendants.has(conversation.parent_id) &&
          !descendants.has(conversation.id)
        ) {
          descendants.add(conversation.id);
          found = true;
        }
      }
    }
    return [...descendants]
      .map(conversationId => this.records.get(conversationId)?.conversation)
      .filter((conversation): conversation is Conversation => conversation !== undefined);
  }

  private assertConversationIdentity(
    input: ConversationUpsert,
    existing: Conversation | undefined,
  ): void {
    if (input.parent_id === null) {
      if (input.root_id !== input.id || input.depth !== 0) {
        throw new Error('root conversation identity is inconsistent');
      }
    } else {
      const parent = this.records.get(input.parent_id)?.conversation;
      if (!parent || input.root_id !== parent.root_id || input.depth !== parent.depth + 1) {
        throw new Error('child conversation identity is inconsistent');
      }
    }
    if (
      existing &&
      (existing.parent_id !== input.parent_id ||
        existing.root_id !== input.root_id ||
        existing.depth !== input.depth)
    ) {
      throw new Error('conversation identity cannot be changed');
    }
  }

  private requireRecord(id: ConversationId): ConversationRecord {
    const record = this.records.get(id);
    if (!record) throw new Error(`conversation not found: ${id}`);
    return record;
  }

  private emit(event: StoreEvent): void {
    if (this.transactionEvents) {
      this.transactionEvents.push(event);
      return;
    }
    for (const listener of this.listeners) listener(event);
  }

  private restore(): void {
    if (!this.database) return;
    const conversations = this.database.handle
      .prepare(
        `SELECT payload, cursor, truncated_before_seq
         FROM conversations
         ORDER BY depth, created_at, conversation_id`,
      )
      .all() as Array<{ payload: string; cursor: number; truncated_before_seq: number | null }>;
    const parts = this.database.handle
      .prepare(
        'SELECT conversation_id, position, payload FROM parts ORDER BY conversation_id, position',
      )
      .all() as Array<{ conversation_id: string; position: number; payload: string }>;
    const partsByConversation = new Map<string, Map<string, ChatPart>>();
    const positionsByConversation = new Map<string, Map<string, number>>();
    for (const row of parts) {
      const part = chatPartSchema.parse(JSON.parse(row.payload));
      const values = partsByConversation.get(row.conversation_id) ?? new Map<string, ChatPart>();
      values.set(part.id, part);
      partsByConversation.set(row.conversation_id, values);
      const positions =
        positionsByConversation.get(row.conversation_id) ?? new Map<string, number>();
      positions.set(part.id, row.position);
      positionsByConversation.set(row.conversation_id, positions);
    }
    for (const row of conversations) {
      const conversation = conversationSchema.parse(JSON.parse(row.payload));
      const positions = positionsByConversation.get(conversation.id) ?? new Map<string, number>();
      this.records.set(conversation.id, {
        conversation,
        parts: partsByConversation.get(conversation.id) ?? new Map(),
        cursor: row.cursor,
        truncatedBeforeSeq: row.truncated_before_seq,
        positions,
        nextPosition: Math.max(0, ...[...positions.values()].map(position => position + 1)),
      });
    }
    const commands = this.database.handle
      .prepare(
        `SELECT conversation_id, client_prompt_id, echo_part_id, payload_hash, state, last_error
         FROM client_commands`,
      )
      .all() as MemoryPromptCommand[];
    for (const command of commands) {
      this.commands.set(commandKey(command.conversation_id, command.client_prompt_id), command);
    }
  }

  private statement(sql: string): Statement {
    const cached = this.statements.get(sql);
    if (cached) return cached;
    if (!this.database) throw new Error('no database');
    const prepared = this.database.handle.prepare(sql);
    this.statements.set(sql, prepared);
    return prepared;
  }

  private persistConversationRow(record: ConversationRecord): void {
    if (!this.database) return;
    this.statement(
      `INSERT INTO conversations(
           conversation_id, parent_id, root_id, depth, cursor, truncated_before_seq,
           payload, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(conversation_id) DO UPDATE SET
           cursor = excluded.cursor,
           truncated_before_seq = excluded.truncated_before_seq,
           payload = excluded.payload,
           updated_at = excluded.updated_at`,
    ).run(
      record.conversation.id,
      record.conversation.parent_id,
      record.conversation.root_id,
      record.conversation.depth,
      record.cursor,
      record.truncatedBeforeSeq,
      JSON.stringify(record.conversation),
      record.conversation.created_at,
      record.conversation.updated_at,
    );
  }

  /**
   * Writes only the rows that actually changed. Rewriting the whole transcript on every part
   * made hydration and token streaming quadratic, which is what made handoffs crawl.
   */
  private persistParts(record: ConversationRecord, upserted: ChatPart[], removed: string[]): void {
    if (!this.database) return;
    const conversationId = record.conversation.id;
    if (removed.length > 0) {
      const deletePart = this.statement(
        'DELETE FROM parts WHERE conversation_id = ? AND part_id = ?',
      );
      for (const partId of removed) deletePart.run(conversationId, partId);
    }
    if (upserted.length === 0) return;
    const insertPart = this.statement(
      `INSERT INTO parts(
         conversation_id, part_id, position, seq, payload, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(conversation_id, part_id) DO UPDATE SET
         seq = excluded.seq,
         payload = excluded.payload,
         updated_at = excluded.updated_at`,
    );
    for (const part of upserted) {
      const position = record.positions.get(part.id);
      if (position === undefined) continue;
      insertPart.run(
        conversationId,
        part.id,
        position,
        part.seq,
        JSON.stringify(part),
        part.created_at,
        part.updated_at,
      );
    }
  }

  private readCommand(
    conversationId: ConversationId,
    clientPromptId: string,
  ): MemoryPromptCommand | null {
    const key = commandKey(conversationId, clientPromptId);
    const memory = this.commands.get(key);
    if (memory) return memory;
    if (!this.database) return null;
    const row = this.database.handle
      .prepare(
        `SELECT conversation_id, client_prompt_id, echo_part_id, payload_hash, state, last_error
         FROM client_commands
         WHERE conversation_id = ? AND client_prompt_id = ?`,
      )
      .get(conversationId, clientPromptId) as MemoryPromptCommand | undefined;
    if (row) this.commands.set(key, row);
    return row ?? null;
  }

  private cloneRecords(): Map<ConversationId, ConversationRecord> {
    return new Map(
      [...this.records].map(([id, record]) => [
        id,
        {
          conversation: clone(record.conversation),
          parts: new Map([...record.parts].map(([partId, part]) => [partId, clone(part)])),
          cursor: record.cursor,
          truncatedBeforeSeq: record.truncatedBeforeSeq,
          positions: new Map(record.positions),
          nextPosition: record.nextPosition,
        },
      ]),
    );
  }
}

/**
 * Whether two projections of the same conversation carry the same news.
 *
 * `seq` and `updated_at` are excluded because they are stamped by the write itself: comparing them
 * would make every record differ from every other. Both sides come out of `conversationSchema`, so
 * their keys are in schema order and a string comparison is a field comparison.
 */
function sameConversation(a: Conversation, b: Conversation): boolean {
  return (
    JSON.stringify({ ...a, seq: 0, updated_at: 0 }) ===
    JSON.stringify({ ...b, seq: 0, updated_at: 0 })
  );
}

function commandKey(conversationId: ConversationId, clientPromptId: string): string {
  return `${conversationId}\0${clientPromptId}`;
}

function isPendingPermission(part: ChatPart): part is PermissionPart {
  return part.type === 'permission' && part.state === 'pending';
}
