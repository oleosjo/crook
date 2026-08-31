import type {
  ChatPart,
  ChatTreeSnapshot,
  Conversation,
  PermissionPart,
  QuestionPart,
  TextPart,
} from '@crook/shared';
import { describe, expect, it } from 'vitest';
import {
  conversationCursors,
  conversationsReducer,
  conversationTree,
  createConversationsState,
} from './conversations';

const NOW = 1_000;

describe('conversationsReducer', () => {
  it('hydrates a complete tree and derives ordered children with per-node cursors', () => {
    const child = conversation('child', { parent_id: 'root', root_id: 'root', depth: 1 });
    const snapshot = treeSnapshot([
      node(conversation('root'), [textPart('root', 'root-text', 'hello', 1)], 4),
      node(child, [textPart('child', 'child-text', 'child', 1)], 9),
    ]);

    const state = conversationsReducer(createConversationsState(), { type: 'hydrate', snapshot });
    const tree = conversationTree(state, 'root');

    expect(tree?.parts.map(part => part.id)).toEqual(['root-text']);
    expect(tree?.children.map(node => node.conversation.id)).toEqual(['child']);
    expect(tree?.children[0]?.parts.map(part => part.id)).toEqual(['child-text']);
    expect(conversationCursors(state, 'root')).toEqual({ root: 4, child: 9 });
  });

  it('updates stable parts without moving their transcript position', () => {
    const initial = treeSnapshot([
      node(
        conversation('root'),
        [textPart('root', 'first', 'stream', 1), textPart('root', 'second', 'later', 2)],
        2,
      ),
    ]);
    let state = conversationsReducer(createConversationsState(), {
      type: 'hydrate',
      snapshot: initial,
    });
    state = conversationsReducer(state, {
      type: 'parts',
      conversation_id: 'root',
      cursor: 3,
      parts: [textPart('root', 'first', 'stream complete', 3)],
    });

    expect(
      conversationTree(state, 'root')?.parts.map(part => [
        part.id,
        part.type === 'text' && part.text,
      ]),
    ).toEqual([
      ['first', 'stream complete'],
      ['second', 'later'],
    ]);
    expect(state.records.root?.cursor).toBe(3);
  });

  it('adds children from conversation frames and replaces stale descendants on hydration', () => {
    let state = conversationsReducer(createConversationsState(), {
      type: 'hydrate',
      snapshot: treeSnapshot([node(conversation('root'), [], 1)]),
    });
    state = conversationsReducer(state, {
      type: 'conversation',
      conversation: conversation('child', { parent_id: 'root', root_id: 'root', depth: 1 }),
    });
    expect(conversationTree(state, 'root')?.children).toHaveLength(1);

    state = conversationsReducer(state, {
      type: 'hydrate',
      snapshot: treeSnapshot([node(conversation('root'), [], 2)]),
    });
    expect(state.records.child).toBeUndefined();
  });

  it('marks resets until an authoritative tree hydration completes', () => {
    let state = conversationsReducer(createConversationsState(), {
      type: 'hydrate',
      snapshot: treeSnapshot([node(conversation('root'), [], 1)]),
    });
    state = conversationsReducer(state, { type: 'reset', conversation_id: 'root' });
    expect(state.reset_ids).toEqual({ root: true });

    state = conversationsReducer(state, {
      type: 'hydrate',
      snapshot: treeSnapshot([node(conversation('root'), [], 7)]),
    });
    expect(state.reset_ids).toEqual({});
    expect(state.records.root?.cursor).toBe(7);
  });

  it('reconciles repeated pending prompts one authoritative user part at a time', () => {
    let state = conversationsReducer(createConversationsState(), {
      type: 'hydrate',
      snapshot: treeSnapshot([node(conversation('root'), [], 0)]),
    });
    for (const id of ['local-1', 'local-2']) {
      state = conversationsReducer(state, {
        type: 'prompt.pending',
        prompt: {
          id,
          conversation_id: 'root',
          text: 'same prompt',
          attachments: [],
          created_at: NOW,
          echo_part_id: null,
          state: 'submitting',
          error: null,
        },
      });
    }
    state = conversationsReducer(state, {
      type: 'parts',
      conversation_id: 'root',
      cursor: 1,
      parts: [textPart('root', 'echo-1', 'same prompt', 1, 'user')],
    });
    expect(state.records.root?.pending_prompts.map(prompt => prompt.id)).toEqual(['local-2']);

    state = conversationsReducer(state, {
      type: 'prompt.status',
      conversation_id: 'root',
      prompt_id: 'local-1',
      state: 'accepted',
      echo_part_id: 'echo-1',
    });
    expect(state.records.root?.pending_prompts.map(prompt => prompt.id)).toEqual(['local-2']);
  });

  it('correlates an HTTP-first prompt by echo ID and retains a failed prompt', () => {
    let state = conversationsReducer(createConversationsState(), {
      type: 'hydrate',
      snapshot: treeSnapshot([node(conversation('root'), [], 0)]),
    });
    state = conversationsReducer(state, {
      type: 'prompt.pending',
      prompt: {
        id: 'local',
        conversation_id: 'root',
        text: 'hello',
        attachments: [],
        created_at: NOW,
        echo_part_id: null,
        state: 'submitting',
        error: null,
      },
    });
    state = conversationsReducer(state, {
      type: 'prompt.status',
      conversation_id: 'root',
      prompt_id: 'local',
      state: 'accepted',
      echo_part_id: 'echo',
    });
    state = conversationsReducer(state, {
      type: 'parts',
      conversation_id: 'root',
      cursor: 1,
      parts: [textPart('root', 'echo', 'hello', 1, 'user')],
    });
    expect(state.records.root?.pending_prompts).toEqual([]);

    state = conversationsReducer(state, {
      type: 'prompt.pending',
      prompt: {
        id: 'lost',
        conversation_id: 'root',
        text: 'lost',
        attachments: [],
        created_at: NOW,
        echo_part_id: null,
        state: 'submitting',
        error: null,
      },
    });
    state = conversationsReducer(state, {
      type: 'prompt.status',
      conversation_id: 'root',
      prompt_id: 'lost',
      state: 'failed',
      error: 'offline',
    });
    expect(state.records.root?.pending_prompts).toEqual([
      expect.objectContaining({ id: 'lost', state: 'failed', error: 'offline' }),
    ]);
  });

  it('keeps permissions pending until an authoritative update and then clears local resolving state', () => {
    const pending = permissionPart('root', 'permission-part', 'permission-1', 'pending', 1);
    let state = conversationsReducer(createConversationsState(), {
      type: 'hydrate',
      snapshot: treeSnapshot([node(conversation('root'), [pending], 1, [pending])]),
    });
    state = conversationsReducer(state, {
      type: 'permission.pending',
      conversation_id: 'root',
      response: {
        id: 'response-1',
        permission_id: 'permission-1',
        response: 'deny',
        submitted_at: NOW,
      },
    });
    expect(conversationTree(state, 'root')?.pending_permissions).toHaveLength(1);
    expect(state.records.root?.permission_responses['permission-1']).toBeDefined();

    state = conversationsReducer(state, {
      type: 'parts',
      conversation_id: 'root',
      cursor: 2,
      parts: [permissionPart('root', 'permission-part', 'permission-1', 'answered', 2)],
    });
    expect(conversationTree(state, 'root')?.pending_permissions).toEqual([]);
    expect(state.records.root?.permission_responses).toEqual({});
  });

  it('hydrates provider pending questions and clears them only on an authoritative part update', () => {
    const pending = questionPart('root', 'question-part', 'question-1', 'pending', 1);
    let state = conversationsReducer(createConversationsState(), {
      type: 'hydrate',
      snapshot: treeSnapshot([node(conversation('root'), [], 1, [], [pending])]),
    });

    expect(conversationTree(state, 'root')?.pending_questions).toEqual([pending]);

    state = conversationsReducer(state, {
      type: 'parts',
      conversation_id: 'root',
      cursor: 2,
      parts: [questionPart('root', 'question-part', 'question-1', 'answered', 2)],
    });

    expect(conversationTree(state, 'root')?.pending_questions).toEqual([]);
  });

  it('re-enables permission controls after the watchdog without resolving the part', () => {
    const pending = permissionPart('root', 'permission-part', 'permission-1', 'pending', 1);
    let state = conversationsReducer(createConversationsState(), {
      type: 'hydrate',
      snapshot: treeSnapshot([node(conversation('root'), [pending], 1, [pending])]),
    });
    state = conversationsReducer(state, {
      type: 'permission.pending',
      conversation_id: 'root',
      response: {
        id: 'response-1',
        permission_id: 'permission-1',
        response: 'allow_once',
        submitted_at: NOW,
      },
    });
    state = conversationsReducer(state, {
      type: 'permission.watchdog',
      conversation_id: 'root',
      permission_id: 'permission-1',
      response_id: 'response-1',
    });

    expect(state.records.root?.permission_responses).toEqual({});
    expect(conversationTree(state, 'root')?.pending_permissions).toHaveLength(1);
  });

  it('does not reconcile a new pending prompt against matching historical snapshot text', () => {
    let state = conversationsReducer(createConversationsState(), {
      type: 'hydrate',
      snapshot: treeSnapshot([
        node(conversation('root'), [textPart('root', 'old', 'continue', 1, 'user')], 1),
      ]),
    });
    state = conversationsReducer(state, {
      type: 'prompt.pending',
      prompt: {
        id: 'local',
        conversation_id: 'root',
        text: 'continue',
        attachments: [],
        created_at: NOW,
        echo_part_id: null,
        state: 'submitting',
        error: null,
      },
    });
    state = conversationsReducer(state, {
      type: 'hydrate',
      snapshot: treeSnapshot([
        node(conversation('root'), [textPart('root', 'old', 'continue', 1, 'user')], 1),
      ]),
    });

    expect(state.records.root?.pending_prompts.map(prompt => prompt.id)).toEqual(['local']);
  });

  it('ignores stale part frames and stale conversation metadata', () => {
    let state = conversationsReducer(createConversationsState(), {
      type: 'hydrate',
      snapshot: treeSnapshot([
        node(
          conversation('root', { title: 'new', seq: 4 }),
          [textPart('root', 'part', 'new', 4)],
          4,
        ),
      ]),
    });
    state = conversationsReducer(state, {
      type: 'parts',
      conversation_id: 'root',
      cursor: 3,
      parts: [textPart('root', 'part', 'old', 3)],
    });
    state = conversationsReducer(state, {
      type: 'conversation',
      conversation: conversation('root', { title: 'old', seq: 3 }),
    });

    expect(state.records.root?.parts.part).toMatchObject({ type: 'text', text: 'new' });
    expect(state.records.root?.conversation.title).toBe('new');
    expect(state.records.root?.cursor).toBe(4);
  });

  it('does not let an old permission watchdog clear a newer response attempt', () => {
    const pending = permissionPart('root', 'permission-part', 'permission-1', 'pending', 1);
    let state = conversationsReducer(createConversationsState(), {
      type: 'hydrate',
      snapshot: treeSnapshot([node(conversation('root'), [pending], 1, [pending])]),
    });
    for (const id of ['response-1', 'response-2']) {
      state = conversationsReducer(state, {
        type: 'permission.pending',
        conversation_id: 'root',
        response: {
          id,
          permission_id: 'permission-1',
          response: 'deny',
          submitted_at: NOW,
        },
      });
    }
    state = conversationsReducer(state, {
      type: 'permission.watchdog',
      conversation_id: 'root',
      permission_id: 'permission-1',
      response_id: 'response-1',
    });

    expect(state.records.root?.permission_responses['permission-1']?.id).toBe('response-2');
  });

  it('drops a whole tree the gateway no longer lists, and keeps one it does', () => {
    const child = conversation('child', { parent_id: 'root', root_id: 'root', depth: 1 });
    let state = conversationsReducer(createConversationsState(), {
      type: 'hydrate',
      snapshot: treeSnapshot([node(conversation('root'), [], 1), node(child, [], 1)]),
    });
    state = conversationsReducer(state, {
      type: 'hydrate',
      snapshot: treeSnapshot([node(conversation('other'), [], 1)]),
    });

    state = conversationsReducer(state, {
      type: 'list',
      conversations: [conversation('other')],
      authoritative: true,
    });

    expect(Object.keys(state.records).sort()).toEqual(['other']);
    expect(state.root_ids).toEqual(['other']);
  });

  it('lets a cached list set the order without claiming anything missing is gone', () => {
    let state = conversationsReducer(createConversationsState(), {
      type: 'hydrate',
      snapshot: treeSnapshot([node(conversation('root'), [], 1)]),
    });

    state = conversationsReducer(state, {
      type: 'list',
      conversations: [conversation('other')],
    });

    expect(Object.keys(state.records).sort()).toEqual(['other', 'root']);
    expect(state.root_ids).toEqual(['other']);
  });
});

function conversation(id: string, overrides: Partial<Conversation> = {}): Conversation {
  return {
    id,
    parent_id: null,
    root_id: id,
    depth: 0,
    presentation: { label: 'Agent', icon: null },
    title: id,
    subtitle: null,
    agent: null,
    cwd: '/tmp',
    status: 'idle',
    attention: null,
    model: null,
    tokens: null,
    features: ['prompt.text'],
    created_at: NOW,
    updated_at: NOW,
    seq: 0,
    ...overrides,
  };
}

function textPart(
  conversationId: string,
  id: string,
  text: string,
  seq: number,
  role: TextPart['role'] = 'assistant',
): TextPart {
  return {
    id,
    conversation_id: conversationId,
    message_id: null,
    role,
    seq,
    created_at: NOW,
    updated_at: NOW,
    streaming: false,
    type: 'text',
    text,
    format: 'plain',
    language: null,
  };
}

function permissionPart(
  conversationId: string,
  id: string,
  permissionId: string,
  state: PermissionPart['state'],
  seq: number,
): PermissionPart {
  return {
    id,
    conversation_id: conversationId,
    message_id: null,
    role: 'assistant',
    seq,
    created_at: NOW,
    updated_at: NOW,
    streaming: false,
    type: 'permission',
    permission_id: permissionId,
    prompt: 'Continue?',
    detail: null,
    detail_format: 'text',
    options: [{ id: 'allow_once', label: 'Allow', tone: 'affirm' }],
    choices: [],
    state,
    answered_with: state === 'answered' ? 'allow_once' : null,
    call_id: null,
    expires_at: null,
  };
}

function questionPart(
  conversationId: string,
  id: string,
  questionId: string,
  state: QuestionPart['state'],
  seq: number,
): QuestionPart {
  return {
    id,
    conversation_id: conversationId,
    message_id: null,
    role: 'assistant',
    seq,
    created_at: NOW,
    updated_at: NOW,
    streaming: false,
    type: 'question',
    question_id: questionId,
    questions: [
      {
        header: 'Runtime',
        prompt: 'Which runtime?',
        options: [{ id: 'node', label: 'Node.js' }],
        multiple: false,
        custom: false,
      },
    ],
    state,
    answers: state === 'answered' ? [['node']] : null,
  };
}

function node(
  value: Conversation,
  parts: ChatPart[],
  cursor: number,
  pendingPermissions: PermissionPart[] = [],
  pendingQuestions: QuestionPart[] = [],
): ChatTreeSnapshot['nodes'][number] {
  return {
    conversation: value,
    parts,
    pending_permissions: pendingPermissions,
    pending_questions: pendingQuestions,
    cursor,
    truncated_before_seq: null,
  };
}

function treeSnapshot(nodes: ChatTreeSnapshot['nodes']): ChatTreeSnapshot {
  return { root_id: nodes[0]?.conversation.root_id ?? 'root', nodes };
}
