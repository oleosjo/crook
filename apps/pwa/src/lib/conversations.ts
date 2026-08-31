import type {
  Attachment,
  ChatPart,
  ChatTreeSnapshot,
  Conversation,
  ConversationId,
  PermissionPart,
  PermissionResponse,
  QuestionPart,
} from '@crook/shared';

export const PERMISSION_WATCHDOG_MS = 10_000;

export type PromptOutboxState =
  | 'submitting'
  | 'accepted'
  | 'delivery_unknown'
  | 'failed'
  | 'reconciled';

export interface PendingPrompt {
  id: string;
  conversation_id: ConversationId;
  text: string;
  attachments: Attachment[];
  created_at: number;
  echo_part_id: string | null;
  state: PromptOutboxState;
  error: string | null;
}

export interface PendingPermissionResponse {
  id: string;
  permission_id: string;
  response: PermissionResponse;
  submitted_at: number;
}

export interface ConversationRecord {
  conversation: Conversation;
  parts: Record<string, ChatPart>;
  part_ids: string[];
  pending_permission_ids: string[];
  pending_question_ids: string[];
  pending_prompts: PendingPrompt[];
  permission_responses: Record<string, PendingPermissionResponse>;
  cursor: number;
  truncated_before_seq: number | null;
}

export interface ConversationsState {
  records: Record<ConversationId, ConversationRecord>;
  root_ids: ConversationId[];
  reset_ids: Record<ConversationId, true>;
}

export interface ConversationNode {
  conversation: Conversation;
  parts: ChatPart[];
  pending_permissions: PermissionPart[];
  pending_questions: QuestionPart[];
  pending_prompts: PendingPrompt[];
  permission_responses: Record<string, PendingPermissionResponse>;
  cursor: number;
  truncated_before_seq: number | null;
  children: ConversationNode[];
}

export type ConversationsAction =
  /**
   * `authoritative` marks a list the gateway itself sent, which is a complete statement of what
   * exists. A list replayed from the cache is only a paint, so it sets the order without claiming
   * that anything missing from it is gone.
   */
  | { type: 'list'; conversations: Conversation[]; authoritative?: boolean | undefined }
  | { type: 'conversation'; conversation: Conversation }
  | { type: 'hydrate'; snapshot: ChatTreeSnapshot }
  | {
      type: 'parts';
      conversation_id: ConversationId;
      cursor: number;
      parts: ChatPart[];
    }
  | { type: 'removed'; conversation_id: ConversationId }
  /**
   * The cursors a completed subscription reports for the tree it just synced.
   *
   * The gateway sends every part past the cursors the client offered and only then says it is
   * synced, so those numbers describe records this state already holds in full. Adopting them is
   * what lets a reconnect resume from where the socket left off rather than from the last frame
   * that happened to carry a cursor — a conversation whose only news was the conversation row
   * itself carries none, and used to resume from zero.
   */
  | { type: 'cursors'; cursors: Record<ConversationId, number> }
  | { type: 'reset'; conversation_id: ConversationId }
  | { type: 'discard'; root_id: ConversationId }
  | { type: 'prompt.restore'; prompts: PendingPrompt[] }
  | { type: 'prompt.pending'; prompt: PendingPrompt }
  | {
      type: 'prompt.status';
      conversation_id: ConversationId;
      prompt_id: string;
      state: PromptOutboxState;
      echo_part_id?: string | null;
      error?: string | null;
    }
  | { type: 'prompt.dismiss'; conversation_id: ConversationId; prompt_id: string }
  | {
      type: 'permission.pending';
      conversation_id: ConversationId;
      response: PendingPermissionResponse;
    }
  | {
      type: 'permission.watchdog';
      conversation_id: ConversationId;
      permission_id: string;
      response_id: string;
    };

export function createConversationsState(): ConversationsState {
  return { records: {}, root_ids: [], reset_ids: {} };
}

export function conversationsReducer(
  state: ConversationsState,
  action: ConversationsAction,
): ConversationsState {
  switch (action.type) {
    case 'list':
      return applyList(state, action.conversations, action.authoritative ?? false);
    case 'conversation':
      return upsertConversation(state, action.conversation);
    case 'hydrate':
      return hydrateTree(state, action.snapshot);
    case 'parts':
      return applyParts(state, action.conversation_id, action.cursor, action.parts);
    case 'removed':
      return removeSubtree(state, action.conversation_id);
    case 'cursors':
      return applyCursors(state, action.cursors);
    case 'reset':
      return {
        ...state,
        reset_ids: { ...state.reset_ids, [action.conversation_id]: true },
      };
    case 'discard':
      return discardTree(state, action.root_id);
    case 'prompt.restore': {
      let next = state;
      for (const prompt of action.prompts) {
        next = updateRecord(next, prompt.conversation_id, record => {
          const reconciled = Object.values(record.parts).some(
            part =>
              part.type === 'text' &&
              part.role === 'user' &&
              (part.client_prompt_id === prompt.id || part.id === prompt.echo_part_id),
          );
          if (reconciled || record.pending_prompts.some(current => current.id === prompt.id)) {
            return record;
          }
          return { ...record, pending_prompts: [...record.pending_prompts, prompt] };
        });
      }
      return next;
    }
    case 'prompt.pending':
      return updateRecord(state, action.prompt.conversation_id, record => ({
        ...record,
        pending_prompts: [...record.pending_prompts, action.prompt],
      }));
    case 'prompt.status':
      return updateRecord(state, action.conversation_id, record => {
        const prompt = record.pending_prompts.find(current => current.id === action.prompt_id);
        if (!prompt) return record;
        const echoPartId =
          action.echo_part_id === undefined ? prompt.echo_part_id : action.echo_part_id;
        if (echoPartId && record.parts[echoPartId]) {
          return removePendingPrompt(record, action.prompt_id);
        }
        return {
          ...record,
          pending_prompts: record.pending_prompts.map(prompt =>
            prompt.id === action.prompt_id
              ? {
                  ...prompt,
                  state: action.state,
                  echo_part_id: echoPartId,
                  error: action.error === undefined ? prompt.error : action.error,
                }
              : prompt,
          ),
        };
      });
    case 'prompt.dismiss':
      return updateRecord(state, action.conversation_id, record =>
        removePendingPrompt(record, action.prompt_id),
      );
    case 'permission.pending':
      return updateRecord(state, action.conversation_id, record => ({
        ...record,
        permission_responses: {
          ...record.permission_responses,
          [action.response.permission_id]: action.response,
        },
      }));
    case 'permission.watchdog':
      return updateRecord(state, action.conversation_id, record => {
        if (record.permission_responses[action.permission_id]?.id !== action.response_id) {
          return record;
        }
        const permissionResponses = { ...record.permission_responses };
        delete permissionResponses[action.permission_id];
        return { ...record, permission_responses: permissionResponses };
      });
  }
}

export function conversationCursors(
  state: ConversationsState,
  rootId: ConversationId,
): Record<ConversationId, number> {
  return Object.fromEntries(
    Object.values(state.records)
      .filter(record => record.conversation.root_id === rootId)
      .map(record => [record.conversation.id, record.cursor]),
  );
}

export function conversationTree(
  state: ConversationsState,
  rootId: ConversationId,
): ConversationNode | null {
  const root = state.records[rootId];
  if (!root) return null;

  const children = new Map<ConversationId, ConversationId[]>();
  for (const record of Object.values(state.records)) {
    const conversation = record.conversation;
    if (conversation.root_id !== rootId || conversation.parent_id === null) continue;
    const siblings = children.get(conversation.parent_id) ?? [];
    siblings.push(conversation.id);
    children.set(conversation.parent_id, siblings);
  }
  for (const siblings of children.values()) {
    siblings.sort((left, right) => compareConversations(state.records[left], state.records[right]));
  }

  const build = (id: ConversationId): ConversationNode | null => {
    const record = state.records[id];
    if (!record) return null;
    return {
      conversation: record.conversation,
      parts: record.part_ids.flatMap(partId => {
        const part = record.parts[partId];
        return part ? [part] : [];
      }),
      pending_permissions: record.pending_permission_ids.flatMap(partId => {
        const part = record.parts[partId];
        return part?.type === 'permission' && part.state === 'pending' ? [part] : [];
      }),
      pending_questions: record.pending_question_ids.flatMap(partId => {
        const part = record.parts[partId];
        return part?.type === 'question' && part.state === 'pending' ? [part] : [];
      }),
      pending_prompts: record.pending_prompts,
      permission_responses: record.permission_responses,
      cursor: record.cursor,
      truncated_before_seq: record.truncated_before_seq,
      children: (children.get(id) ?? []).flatMap(childId => {
        const child = build(childId);
        return child ? [child] : [];
      }),
    };
  };

  return build(rootId);
}

export function conversationSnapshot(
  state: ConversationsState,
  rootId: ConversationId,
): ChatTreeSnapshot | null {
  if (!state.records[rootId]) return null;
  const nodes = Object.values(state.records)
    .filter(record => record.conversation.root_id === rootId)
    .map(record => ({
      conversation: record.conversation,
      parts: record.part_ids.flatMap(partId => {
        const part = record.parts[partId];
        return part ? [part] : [];
      }),
      pending_permissions: record.pending_permission_ids.flatMap(partId => {
        const part = record.parts[partId];
        return part?.type === 'permission' && part.state === 'pending' ? [part] : [];
      }),
      pending_questions: record.pending_question_ids.flatMap(partId => {
        const part = record.parts[partId];
        return part?.type === 'question' && part.state === 'pending' ? [part] : [];
      }),
      cursor: record.cursor,
      truncated_before_seq: record.truncated_before_seq,
    }));
  return { root_id: rootId, nodes };
}

/**
 * Replaces the root list, and drops everything that no longer hangs off one of those roots.
 *
 * The list frame is the gateway's complete statement of what exists, so a root missing from it is
 * a root that is gone. Keeping its records around left the client holding conversations Herdr had
 * already dropped — invisible in the list, but still answering `records[id]` for anything that
 * looked one up by id, which is exactly how a closed conversation came back to life after a
 * reconnect. Children are kept by their root, not by the list, since the list carries roots only.
 */
function applyList(
  state: ConversationsState,
  conversations: Conversation[],
  authoritative: boolean,
): ConversationsState {
  let next = state;
  for (const conversation of conversations) next = upsertConversation(next, conversation);
  const rootIds = conversations.map(conversation => conversation.id);
  if (!authoritative) return { ...next, root_ids: rootIds };
  const listed = new Set(rootIds);
  const records = { ...next.records };
  const resetIds = { ...next.reset_ids };
  for (const [id, record] of Object.entries(records)) {
    if (listed.has(record.conversation.root_id)) continue;
    delete records[id];
    delete resetIds[id];
  }
  return { records, root_ids: rootIds, reset_ids: resetIds };
}

function upsertConversation(
  state: ConversationsState,
  conversation: Conversation,
): ConversationsState {
  const current = state.records[conversation.id];
  if (current && current.conversation.seq > conversation.seq) return state;
  const rootIds =
    conversation.parent_id === null && !state.root_ids.includes(conversation.id)
      ? [...state.root_ids, conversation.id]
      : state.root_ids;
  return {
    ...state,
    root_ids: rootIds,
    records: {
      ...state.records,
      [conversation.id]: current ? { ...current, conversation } : emptyRecord(conversation),
    },
  };
}

function hydrateTree(state: ConversationsState, snapshot: ChatTreeSnapshot): ConversationsState {
  const snapshotIds = new Set(snapshot.nodes.map(node => node.conversation.id));
  const records = { ...state.records };

  for (const [id, record] of Object.entries(records)) {
    if (record.conversation.root_id === snapshot.root_id && !snapshotIds.has(id))
      delete records[id];
  }

  for (const node of snapshot.nodes) {
    const current = state.records[node.conversation.id];
    let next: ConversationRecord = {
      conversation: node.conversation,
      parts: {},
      part_ids: [],
      pending_permission_ids: [],
      pending_question_ids: [],
      pending_prompts: current?.pending_prompts ?? [],
      permission_responses: current?.permission_responses ?? {},
      cursor: node.cursor,
      truncated_before_seq: node.truncated_before_seq,
    };
    next = upsertParts(next, [...node.parts, ...(node.pending_questions ?? [])], false);
    next = reconcilePermissionResponses(next);
    records[node.conversation.id] = next;
  }

  const resetIds = { ...state.reset_ids };
  for (const id of Object.keys(resetIds)) {
    const record = state.records[id];
    if (id === snapshot.root_id || record?.conversation.root_id === snapshot.root_id) {
      delete resetIds[id];
    }
  }

  return {
    records,
    root_ids: state.root_ids.includes(snapshot.root_id)
      ? state.root_ids
      : [...state.root_ids, snapshot.root_id],
    reset_ids: resetIds,
  };
}

function applyParts(
  state: ConversationsState,
  conversationId: ConversationId,
  cursor: number,
  parts: ChatPart[],
): ConversationsState {
  const current = state.records[conversationId];
  if (!current || cursor <= current.cursor) return state;
  return updateRecord(state, conversationId, record => ({
    ...reconcilePermissionResponses(upsertParts(record, parts)),
    cursor: Math.max(record.cursor, cursor),
  }));
}

function applyCursors(
  state: ConversationsState,
  cursors: Record<ConversationId, number>,
): ConversationsState {
  let next = state;
  for (const [conversationId, cursor] of Object.entries(cursors)) {
    const current = next.records[conversationId];
    if (!current || cursor <= current.cursor) continue;
    next = updateRecord(next, conversationId, record => ({ ...record, cursor }));
  }
  return next;
}

function upsertParts(
  record: ConversationRecord,
  incoming: ChatPart[],
  allowTextFallback = true,
): ConversationRecord {
  if (incoming.length === 0) return record;
  const parts = { ...record.parts };
  const partIds = [...record.part_ids];
  let pendingPrompts = record.pending_prompts;

  for (const part of incoming) {
    if (part.conversation_id !== record.conversation.id) continue;
    if (!parts[part.id]) partIds.push(part.id);
    parts[part.id] = part;
    if (part.type === 'text' && part.role === 'user') {
      pendingPrompts = reconcileUserPart(pendingPrompts, part, allowTextFallback);
    }
  }

  return {
    ...record,
    parts,
    part_ids: partIds,
    pending_permission_ids: partIds.filter(partId => {
      const part = parts[partId];
      return part?.type === 'permission' && part.state === 'pending';
    }),
    pending_question_ids: partIds.filter(partId => {
      const part = parts[partId];
      return part?.type === 'question' && part.state === 'pending';
    }),
    pending_prompts: pendingPrompts,
  };
}

function reconcileUserPart(
  prompts: PendingPrompt[],
  part: Extract<ChatPart, { type: 'text' }>,
  allowTextFallback: boolean,
): PendingPrompt[] {
  const clientPromptId = part.client_prompt_id;
  const exact = prompts.findIndex(
    prompt => prompt.id === clientPromptId || prompt.echo_part_id === part.id,
  );
  const fallback = allowTextFallback
    ? prompts.findIndex(
        prompt =>
          prompt.echo_part_id === null &&
          !clientPromptId &&
          prompt.text.trim() === part.text.trim(),
      )
    : -1;
  const index = exact >= 0 ? exact : fallback;
  if (index < 0) return prompts;
  return prompts.filter((_, promptIndex) => promptIndex !== index);
}

function reconcilePermissionResponses(record: ConversationRecord): ConversationRecord {
  const permissionResponses = { ...record.permission_responses };
  for (const permissionId of Object.keys(permissionResponses)) {
    const pending = record.pending_permission_ids.some(partId => {
      const part = record.parts[partId];
      return part?.type === 'permission' && part.permission_id === permissionId;
    });
    if (!pending) delete permissionResponses[permissionId];
  }
  return { ...record, permission_responses: permissionResponses };
}

function removeSubtree(
  state: ConversationsState,
  conversationId: ConversationId,
): ConversationsState {
  if (!state.records[conversationId]) return state;
  const removed = new Set<ConversationId>([conversationId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const record of Object.values(state.records)) {
      const parentId = record.conversation.parent_id;
      if (parentId && removed.has(parentId) && !removed.has(record.conversation.id)) {
        removed.add(record.conversation.id);
        changed = true;
      }
    }
  }
  const records = { ...state.records };
  const resetIds = { ...state.reset_ids };
  for (const id of removed) {
    delete records[id];
    delete resetIds[id];
  }
  return {
    records,
    root_ids: state.root_ids.filter(id => !removed.has(id)),
    reset_ids: resetIds,
  };
}

function discardTree(state: ConversationsState, rootId: ConversationId): ConversationsState {
  const records = { ...state.records };
  for (const [id, record] of Object.entries(records)) {
    if (record.conversation.root_id !== rootId) continue;
    if (id === rootId && state.root_ids.includes(id)) {
      records[id] = emptyRecord(record.conversation);
    } else {
      delete records[id];
    }
  }
  return { ...state, records };
}

function updateRecord(
  state: ConversationsState,
  conversationId: ConversationId,
  update: (record: ConversationRecord) => ConversationRecord,
): ConversationsState {
  const current = state.records[conversationId];
  if (!current) return state;
  const next = update(current);
  if (next === current) return state;
  return { ...state, records: { ...state.records, [conversationId]: next } };
}

function removePendingPrompt(record: ConversationRecord, promptId: string): ConversationRecord {
  return {
    ...record,
    pending_prompts: record.pending_prompts.filter(prompt => prompt.id !== promptId),
  };
}

function emptyRecord(conversation: Conversation): ConversationRecord {
  return {
    conversation,
    parts: {},
    part_ids: [],
    pending_permission_ids: [],
    pending_question_ids: [],
    pending_prompts: [],
    permission_responses: {},
    cursor: 0,
    truncated_before_seq: null,
  };
}

function compareConversations(
  left: ConversationRecord | undefined,
  right: ConversationRecord | undefined,
): number {
  if (!left || !right) return left ? -1 : right ? 1 : 0;
  return (
    left.conversation.created_at - right.conversation.created_at ||
    left.conversation.id.localeCompare(right.conversation.id)
  );
}
