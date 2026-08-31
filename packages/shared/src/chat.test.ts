import { describe, expect, it } from 'vitest';
import type { ChatFrame, ChatPart, ChatTreeSnapshot, ClientFrame, Conversation } from './chat';
import {
  chatFrameSchema,
  chatPartSchema,
  chatTreeSnapshotSchema,
  clientFrameSchema,
  controlTransferBodySchema,
  conversationSchema,
  createConversationBodySchema,
  permissionBodySchema,
  promptBodySchema,
  publicChatErrorSchema,
  questionAnswerBodySchema,
} from './chat-schemas';

const conversationFixture = {
  id: 'conversation-1',
  parent_id: null,
  root_id: 'conversation-1',
  depth: 0,
  presentation: { label: 'Claude', icon: null },
  title: 'Implement chat contract',
  subtitle: null,
  agent: 'Claude',
  cwd: '/workspace',
  status: 'working',
  attention: null,
  model: null,
  tokens: null,
  features: ['prompt.text', 'interrupt'],
  control: {
    owner: 'crook',
    state: 'active',
    target: null,
    available_targets: ['herdr'],
  },
  created_at: 1,
  updated_at: 2,
  seq: 3,
} as const;

const partBase = {
  id: 'part-1',
  conversation_id: 'conversation-1',
  message_id: 'message-1',
  role: 'assistant',
  seq: 1,
  created_at: 1,
  updated_at: 1,
  streaming: false,
} as const;

const partFixtures = [
  { ...partBase, type: 'text', text: 'Hello', format: 'markdown', language: null },
  { ...partBase, type: 'thinking', text: 'Reasoning' },
  {
    ...partBase,
    type: 'tool',
    call_id: 'call-1',
    tool: 'read',
    title: 'Read file',
    status: 'completed',
    input: { path: '/workspace/file.ts' },
    output: 'contents',
    error: null,
    spawned_conversation_id: null,
    started_at: 1,
    ended_at: 2,
  },
  {
    ...partBase,
    type: 'permission',
    permission_id: 'permission-1',
    prompt: 'Allow file read?',
    detail: '/workspace/file.ts',
    detail_format: 'code',
    options: [{ id: 'allow_once', label: 'Allow', tone: 'affirm' }],
    choices: [],
    state: 'pending',
    answered_with: null,
    call_id: 'call-1',
    expires_at: null,
  },
  {
    ...partBase,
    type: 'question',
    question_id: 'question-1',
    questions: [
      {
        header: 'Runtime',
        prompt: 'Which runtimes?',
        options: [
          { id: 'node', label: 'Node' },
          { id: 'bun', label: 'Bun' },
        ],
        multiple: true,
        custom: false,
      },
      {
        header: 'Reason',
        prompt: 'Why?',
        options: [],
        multiple: false,
        custom: true,
      },
    ],
    state: 'pending',
    answers: null,
  },
  { ...partBase, type: 'status', event: 'compaction', text: null },
  { ...partBase, type: 'error', text: 'Disconnected', recoverable: true },
  { ...partBase, type: 'unknown', label: 'Unsupported part', text: null },
] as const;

describe('public chat contract', () => {
  it('parses every normalized part type', () => {
    const parts: ChatPart[] = partFixtures.map(part => chatPartSchema.parse(part));
    expect(parts.map(part => part.type)).toEqual([
      'text',
      'thinking',
      'tool',
      'permission',
      'question',
      'status',
      'error',
      'unknown',
    ]);
  });

  it('parses complete tree snapshots', () => {
    const tree: ChatTreeSnapshot = chatTreeSnapshotSchema.parse({
      root_id: conversationFixture.id,
      nodes: [
        {
          conversation: conversationFixture,
          parts: partFixtures,
          pending_permissions: [partFixtures[3]],
          pending_questions: [partFixtures[4]],
          cursor: 3,
          truncated_before_seq: null,
        },
      ],
    });

    expect(tree.nodes[0]?.pending_permissions[0]?.permission_id).toBe('permission-1');
    expect(tree.nodes[0]?.pending_questions?.[0]?.questions).toHaveLength(2);
  });

  it.each([
    'kind',
    'adapter',
    'fidelity',
    'confidence',
    'host',
    'id_stability',
    'replay',
    'multi_client',
    'echoes_user_input',
    'native_session_id',
    'pane_id',
    'port',
    'pid',
    'native_metadata',
  ])('rejects conversation provenance field %s', field => {
    expect(
      conversationSchema.safeParse({ ...conversationFixture, [field]: 'private' }).success,
    ).toBe(false);
  });

  it('rejects native metadata on normalized parts', () => {
    expect(
      chatPartSchema.safeParse({
        ...partFixtures[0],
        adapter: 'claude',
        raw: { native: true },
      }).success,
    ).toBe(false);
  });

  it('validates REST request bodies without source-specific fields', () => {
    expect(
      createConversationBodySchema.parse({
        profile_id: 'profile-1',
        cwd: '/workspace',
        title: 'New conversation',
      }),
    ).toEqual({ profile_id: 'profile-1', cwd: '/workspace', title: 'New conversation' });
    expect(
      promptBodySchema.parse({
        client_prompt_id: '00000000-0000-4000-8000-000000000001',
        text: 'Review this',
        attachments: [{ name: 'file.ts', media_type: 'text/plain', url: 'data:text/plain,hi' }],
      }).attachments,
    ).toHaveLength(1);
    expect(permissionBodySchema.safeParse({ permission_id: 'p1', response: 'reply' }).success).toBe(
      false,
    );
    expect(
      questionAnswerBodySchema.parse({
        question_id: 'q1',
        answers: [['node', 'bun'], ['Because it is supported']],
      }),
    ).toEqual({ question_id: 'q1', answers: [['node', 'bun'], ['Because it is supported']] });
    expect(
      questionAnswerBodySchema.safeParse({ question_id: 'q1', answers: [['node'], []] }).success,
    ).toBe(false);
    expect(controlTransferBodySchema.parse({ target: 'herdr' })).toEqual({ target: 'herdr' });
    expect(controlTransferBodySchema.safeParse({ target: 'other' }).success).toBe(false);
    expect(
      createConversationBodySchema.safeParse({
        profile_id: 'profile-1',
        cwd: '/workspace',
        adapter: 'opencode',
      }).success,
    ).toBe(false);
  });

  it.each(['read_only', 'busy', 'conflict', 'recovery_required'] as const)(
    'parses the public %s error',
    code => {
      expect(
        publicChatErrorSchema.parse({ error: { code, message: `Public ${code} error` } }),
      ).toEqual({ error: { code, message: `Public ${code} error` } });
    },
  );

  it('parses server and client resume frames', () => {
    const serverFrame: ChatFrame = chatFrameSchema.parse({
      type: 'gateway.chat.parts',
      conversation_id: conversationFixture.id,
      cursor: 4,
      parts: [partFixtures[0]],
    });
    const clientFrame: ClientFrame = clientFrameSchema.parse({
      type: 'chat.subscribe',
      request_id: 'request-1',
      epoch: 'epoch-1',
      root_id: conversationFixture.id,
      cursors: { [conversationFixture.id]: 3 },
    });

    expect(serverFrame.type).toBe('gateway.chat.parts');
    expect(clientFrame.type).toBe('chat.subscribe');
  });

  it('keeps conversation schemas assignable to the public type', () => {
    const conversation: Conversation = conversationSchema.parse(conversationFixture);
    expect(conversation.id).toBe('conversation-1');
  });
});
