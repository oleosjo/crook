import type { Conversation, TextPart } from '@crook/shared';
import { describe, expect, it, vi } from 'vitest';
import type { ConversationUpsert, PartUpsert } from '../adapters/types';
import { ChatStore } from './store';

function conversation(
  id: string,
  parentId: string | null = null,
  rootId = id,
  depth = 0,
): ConversationUpsert {
  return {
    id,
    parent_id: parentId,
    root_id: rootId,
    depth,
    presentation: { label: 'Test', icon: null },
    title: id,
    subtitle: null,
    agent: null,
    cwd: '/workspace',
    status: 'idle',
    attention: null,
    model: null,
    tokens: null,
    features: ['prompt.text'],
  };
}

function textPart(conversationId: string, id: string, text = id): PartUpsert {
  return {
    id,
    conversation_id: conversationId,
    message_id: null,
    role: 'assistant',
    streaming: false,
    type: 'text',
    text,
    format: 'plain',
    language: null,
  };
}

describe('ChatStore', () => {
  it('allocates a new cursor for every conversation and part mutation', () => {
    const store = new ChatStore({ now: () => 100 });
    expect(store.upsertConversation(conversation('root')).seq).toBe(1);
    expect(store.upsertParts('root', [textPart('root', 'part')])[0]?.seq).toBe(2);
    expect(store.upsertParts('root', [textPart('root', 'part', 'updated')])[0]?.seq).toBe(3);
    expect(store.upsertConversation({ ...conversation('root'), status: 'working' }).seq).toBe(4);
    expect(store.snapshot('root')?.cursor).toBe(4);
  });

  it('is not moved by an observation that says nothing new', () => {
    const store = new ChatStore({ now: () => 100 });
    const events: string[] = [];
    store.upsertConversation(conversation('root'));
    store.subscribe(event => events.push(event.type));

    const unchanged = store.upsertConversation(conversation('root'));

    expect(unchanged.seq).toBe(1);
    expect(store.snapshot('root')?.cursor).toBe(1);
    expect(events).toEqual([]);

    // A cursor that did not move is what keeps a client that is already up to date resumable: it
    // asks to resume from 1 and is still told it has everything.
    expect(store.resume('root', 1)).toMatchObject({ resumable: true, conversation: null });

    const changed = store.upsertConversation({ ...conversation('root'), status: 'working' });
    expect(changed.seq).toBe(2);
    expect(events).toEqual(['conversation']);
  });

  it('re-times a conversation only when something about it actually changed', () => {
    let clock = 100;
    const store = new ChatStore({ now: () => clock });
    store.upsertConversation(conversation('root'));
    clock = 5_000;

    expect(store.upsertConversation(conversation('root')).updated_at).toBe(100);
    expect(store.list()[0]?.updated_at).toBe(100);
  });

  it('updates stable parts without changing transcript order', () => {
    const store = new ChatStore();
    store.upsertConversation(conversation('root'));
    store.upsertParts('root', [textPart('root', 'one'), textPart('root', 'two')]);
    store.upsertParts('root', [textPart('root', 'one', 'changed')]);

    const parts = store.snapshot('root')?.parts as TextPart[];
    expect(parts.map(part => part.id)).toEqual(['one', 'two']);
    expect(parts[0]?.text).toBe('changed');
  });

  it('indexes only pending permissions while preserving transcript order', () => {
    const store = new ChatStore();
    store.upsertConversation(conversation('root'));
    const permission: PartUpsert = {
      id: 'permission-part',
      conversation_id: 'root',
      message_id: null,
      role: 'assistant',
      streaming: false,
      type: 'permission',
      permission_id: 'permission-native',
      prompt: 'Proceed?',
      detail: null,
      detail_format: 'text',
      options: [{ id: 'allow_once', label: 'Allow', tone: 'affirm' }],
      choices: [],
      state: 'pending',
      answered_with: null,
      call_id: null,
      expires_at: null,
    };
    store.upsertParts('root', [textPart('root', 'before'), permission]);
    expect(store.snapshot('root')?.pending_permissions.map(part => part.id)).toEqual([
      'permission-part',
    ]);

    store.upsertParts('root', [{ ...permission, state: 'answered', answered_with: 'allow_once' }]);
    expect(store.snapshot('root')?.pending_permissions).toEqual([]);
  });

  it('returns complete parent-first snapshots when opened through a child', () => {
    const store = new ChatStore();
    store.upsertConversation(conversation('root'));
    store.upsertConversation(conversation('child', 'root', 'root', 1));
    store.upsertParts('root', [textPart('root', 'root-part')]);
    store.upsertParts('child', [textPart('child', 'child-part')]);

    const tree = store.treeSnapshot('child');
    expect(tree?.root_id).toBe('root');
    expect(tree?.nodes.map(node => node.conversation.id)).toEqual(['root', 'child']);
    expect(tree?.nodes.map(node => node.parts.length)).toEqual([1, 1]);
  });

  it('retains a bounded transcript and resets cursors older than evicted state', () => {
    const store = new ChatStore({ partWindow: 2 });
    store.upsertConversation(conversation('root'));
    store.upsertParts('root', [
      textPart('root', 'one'),
      textPart('root', 'two'),
      textPart('root', 'three'),
    ]);

    expect(store.snapshot('root')?.parts.map(part => part.id)).toEqual(['two', 'three']);
    expect(store.snapshot('root')?.truncated_before_seq).toBe(2);
    expect(store.resume('root', 1)?.resumable).toBe(false);
    expect(store.resume('root', 2)?.resumable).toBe(true);
  });

  it('compacts retained mutations into the latest resumable state', () => {
    const store = new ChatStore();
    store.upsertConversation(conversation('root'));
    const cursor = store.snapshot('root')?.cursor ?? 0;
    store.upsertParts('root', [textPart('root', 'part', 'first')]);
    store.upsertParts('root', [textPart('root', 'part', 'latest')]);

    const resume = store.resume('root', cursor);
    expect(resume?.resumable).toBe(true);
    expect((resume?.parts[0] as TextPart | undefined)?.text).toBe('latest');
    expect(resume?.parts).toHaveLength(1);
  });

  it('requires reset for cursors from before a conversation reset', () => {
    const store = new ChatStore();
    store.upsertConversation(conversation('root'));
    store.upsertParts('root', [textPart('root', 'old')]);
    const oldCursor = store.snapshot('root')?.cursor ?? 0;

    store.reset('root');

    expect(store.resume('root', oldCursor)?.resumable).toBe(false);
    expect(store.snapshot('root')?.truncated_before_seq).toBe(oldCursor + 1);
    expect(store.resume('root', oldCursor + 1)?.resumable).toBe(true);
  });

  it('rejects adapter metadata at the store boundary', () => {
    const store = new ChatStore();
    expect(() =>
      store.upsertConversation({
        ...conversation('root'),
        adapter: 'private',
      } as ConversationUpsert),
    ).toThrow();
    expect(store.get('root')).toBeNull();
  });

  it('rejects an invalid part batch without committing earlier entries', () => {
    const store = new ChatStore();
    store.upsertConversation(conversation('root'));
    const cursor = store.snapshot('root')?.cursor;

    expect(() =>
      store.upsertParts('root', [
        textPart('root', 'valid'),
        { ...textPart('root', 'invalid'), adapter: 'private' } as unknown as PartUpsert,
      ]),
    ).toThrow();

    expect(store.snapshot('root')).toMatchObject({ cursor, parts: [] });
  });

  it('rolls back store mutations and events when a transaction fails', () => {
    const store = new ChatStore();
    const listener = vi.fn();
    store.subscribe(listener);
    store.upsertConversation(conversation('root'));
    listener.mockClear();

    expect(() =>
      store.transaction(() => {
        store.upsertParts('root', [textPart('root', 'temporary')]);
        throw new Error('rollback');
      }),
    ).toThrow('rollback');

    expect(store.snapshot('root')?.parts).toEqual([]);
    expect(listener).not.toHaveBeenCalled();
  });

  it('delivers live mutations even when the changed part leaves retention', () => {
    const store = new ChatStore({ partWindow: 1 });
    const listener = vi.fn();
    store.subscribe(listener);
    store.upsertConversation(conversation('root'));
    listener.mockClear();

    store.upsertParts('root', [textPart('root', 'old'), textPart('root', 'retained')]);

    const event = listener.mock.calls[0]?.[0];
    expect(event).toMatchObject({
      type: 'parts',
      parts: [{ id: 'old' }, { id: 'retained' }],
    });
    expect(store.snapshot('root')?.parts.map(part => part.id)).toEqual(['retained']);
  });

  it('removes a complete subtree and emits child-first removal events', () => {
    const store = new ChatStore();
    const listener = vi.fn();
    store.subscribe(listener);
    store.upsertConversation(conversation('root'));
    store.upsertConversation(conversation('child', 'root', 'root', 1));

    expect(store.remove('root', 'closed')).toEqual(['child', 'root']);
    const removed = listener.mock.calls
      .map(([event]) => event)
      .filter(event => event.type === 'removed')
      .map(event => event.conversation_id);
    expect(removed).toEqual(['child', 'root']);
  });

  it('returns detached public values without source metadata', () => {
    const store = new ChatStore();
    const input = conversation('root');
    store.upsertConversation(input);
    input.title = 'mutated outside';
    const stored = store.get('root') as Conversation;

    expect(stored.title).toBe('root');
    expect(JSON.stringify(stored)).not.toMatch(/adapter|sourceId|native/);
  });
});
