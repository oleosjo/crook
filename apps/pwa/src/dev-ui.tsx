import type { ChatPart, ChatStatus, Conversation, ConversationFeature } from '@crook/shared';
import { createRoot } from 'react-dom/client';
import { AppHeader } from './components/AppHeader';
import { ChatScreen } from './components/ChatScreen';
import { ConversationList } from './components/ConversationList';
import type { ConversationNode } from './lib/conversations';
import './index.css';

const params = new URLSearchParams(location.search);
if (params.get('safe') === '1') {
  document.documentElement.style.setProperty('--safe-top', '59px');
  document.documentElement.style.setProperty('--safe-bottom', '34px');
}

const now = Date.now();
const base = (id: string, conversationId: string, role: ChatPart['role'] = 'assistant') => ({
  id,
  conversation_id: conversationId,
  message_id: `message-${id}`,
  role,
  seq: 1,
  created_at: now,
  updated_at: now,
  streaming: false,
});

function conversation(
  id: string,
  parentId: string | null,
  title: string,
  status: ChatStatus,
  features: ConversationFeature[] = [],
): Conversation {
  return {
    id,
    parent_id: parentId,
    root_id: 'root',
    depth: parentId ? 1 : 0,
    presentation: { label: 'Agent', icon: null },
    title,
    subtitle: parentId ? 'Background task' : 'Unified conversation fixture',
    agent: parentId ? 'explore' : null,
    cwd: '/home/you/projects/crook',
    status,
    attention: status === 'blocked' ? 'permission' : null,
    model: 'model-1',
    tokens: null,
    features,
    created_at: now,
    updated_at: now,
    seq: 1,
  };
}

function withUsage(conversation: Conversation): Conversation {
  return {
    ...conversation,
    tokens: {
      input: 12345,
      output: 6789,
      cache_read: 1024,
      cache_write: 512,
      context_used: 136_192,
      context_limit: 200000,
      cost_usd: 0.1234,
    },
  };
}

/**
 * Crook-owned and active: the state every control in the chat is drawn for, so it is the one the
 * harness renders by default. `?owner=herdr` gives the observed side, where the composer is gone and
 * the terminal scrape stands in for the transcript.
 */
const crookControl = {
  owner: 'crook' as const,
  state: 'active' as const,
  target: null,
  available_targets: ['herdr' as const],
  pane_attached: true,
};

const rootConversation = withUsage(
  conversation('root', null, 'Conversation contract refactor', 'working', [
    'prompt.text',
    'prompt.attachments',
    'interrupt',
    'rename',
    'close',
    'subagents',
    'model',
    'usage',
    'control.transfer',
  ]),
);
rootConversation.control =
  params.get('owner') === 'herdr' ? { ...crookControl, owner: 'herdr' } : crookControl;
const childConversation = conversation('child', 'root', 'Audit gateway routes', 'blocked', [
  'close',
]);
const rootParts: ChatPart[] = [
  {
    ...base('user-1', 'root', 'user'),
    type: 'text',
    text: 'Replace the duplicate chat paths with the normalized contract.',
    format: 'plain',
    language: null,
  },
  {
    ...base('thinking-1', 'root'),
    type: 'thinking',
    text: 'I will preserve the responsive layout while removing source-specific behavior.',
  },
  {
    ...base('tool-1', 'root'),
    type: 'tool',
    call_id: 'call-1',
    tool: 'read',
    title: 'Read the current PWA components',
    status: 'completed',
    input: { path: 'apps/pwa/src/components' },
    output: 'Found the list, chat, and subagent presentation components.',
    error: null,
    spawned_conversation_id: 'child',
    started_at: now,
    ended_at: now,
  },
  {
    ...base('thinking-2', 'root'),
    type: 'thinking',
    text: 'Let me think through the boundary. The PWA must not branch on adapter identity. It may know presentation data, generic part types, and the actions a conversation advertises. Everything else — pane IDs, ports, source transport, replay tiers — stays in the gateway. A UI that branches on "claude vs opencode" is the failure mode we are removing.\n\nThe cleanest way to enforce this is a contract test that grep-excludes forbidden names from the PWA. We already have one. The hard part is making the runtime as uniform as the contract claims to be, so that a Herdr-observed Claude and a Crook-owned OpenCode render the same shape without per-source conditionals. The feature flag list is what the gateway publishes; the PWA shows what it gets.\n\nThat includes attachments, which the gateway advertises per conversation. The composer needs an attach button when the feature is set; otherwise nothing.',
  },
  {
    ...base('tool-2', 'root'),
    type: 'tool',
    call_id: 'call-2',
    tool: 'edit',
    title: 'Apply patch to ChatParts.tsx',
    status: 'completed',
    input: {
      path: 'apps/pwa/src/components/ChatParts.tsx',
      old_string:
        'export function ChatParts({ parts }: { parts: ChatPart[] }) {\n' +
        '  return parts.map((part) => <ChatPartView key={part.id} part={part} />);\n' +
        '}',
      new_string:
        'export function ChatParts({ parts, actions }: { parts: ChatPart[]; actions?: ToolCardActions }) {\n' +
        '  return parts.map((part) => <ChatPartView key={part.id} part={part} actions={actions} />);\n' +
        '}\n' +
        '\n' +
        '// Adapter identity stays out. The viewer branches on public part type only.',
      replace_all: false,
    },
    output: 'Edited 1 file.',
    error: null,
    spawned_conversation_id: null,
    started_at: now - 5000,
    ended_at: now,
  },
  {
    ...base('tool-3', 'root'),
    type: 'tool',
    call_id: 'call-3',
    tool: 'bash',
    title: 'Run repository checks',
    status: 'running',
    input: {
      command: 'pnpm -r test && pnpm -r typecheck',
      cwd: '/home/you/projects/crook',
    },
    output: null,
    error: null,
    spawned_conversation_id: null,
    started_at: now - 800,
    ended_at: null,
  },
  {
    ...base('tool-4', 'root'),
    type: 'tool',
    call_id: 'call-4',
    tool: 'grep',
    title: 'Find adapter references in the PWA',
    status: 'completed',
    input: {
      pattern: 'opencode|claude|adapter',
      path: 'apps/pwa/src',
      include: '*.tsx',
      '-i': true,
    },
    output:
      'apps/pwa/src/dev-ui.tsx:42: conversation with adapter fixtures\napps/pwa/src/lib/conversations.test.ts:338: attention: null',
    error: null,
    spawned_conversation_id: null,
    started_at: now - 1200,
    ended_at: now - 900,
  },
  {
    ...base('tool-5', 'root'),
    type: 'tool',
    call_id: 'call-5',
    tool: 'write',
    title: 'Create ToolInputView.tsx',
    status: 'completed',
    input: {
      path: 'apps/pwa/src/components/ToolInputView.tsx',
      content:
        '/** Render a tool input object as labeled fields, never as raw JSON. */\nexport function ToolInputView() { return null; }\n',
      language: 'typescript',
    },
    output: 'Created 1 file.',
    error: null,
    spawned_conversation_id: null,
    started_at: now - 2000,
    ended_at: now - 1500,
  },
  {
    ...base('tool-6', 'root'),
    type: 'tool',
    call_id: 'call-6',
    tool: 'task',
    title: 'Explore: audit gateway routes',
    status: 'running',
    input: {
      description: 'Audit the gateway chat routes for feature parity.',
      prompt: 'Compare /api/chat/* against the public contract and report any missing surface.',
      cwd: '/home/you/projects/crook',
    },
    output: null,
    error: null,
    spawned_conversation_id: 'child',
    started_at: now - 300,
    ended_at: null,
  },
  {
    ...base('tool-7', 'root'),
    type: 'tool',
    call_id: 'call-7',
    tool: 'fetch',
    title: 'Fetch upstream documentation',
    status: 'error',
    input: {
      url: 'https://example.invalid/docs/sse',
      method: 'GET',
      timeout_ms: 5000,
      headers: { Accept: 'application/json' },
    },
    output: null,
    error: 'ENOTFOUND: getaddrinfo failed for example.invalid',
    spawned_conversation_id: null,
    started_at: now - 4000,
    ended_at: now - 3998,
  },
  {
    ...base('error-1', 'root'),
    type: 'error',
    text: 'OpenCode SSE stream dropped with ECONNRESET. Reconnecting…',
    recoverable: true,
  },
  {
    ...base('text-1', 'root'),
    type: 'text',
    text: 'The UI now branches only on public part types and features.',
    format: 'markdown',
    language: null,
  },
];
/**
 * Content picked to overflow, for `?view=chat&stress=1`.
 *
 * Everything here is an unbroken run of characters with no space to wrap at — a path, a URL, a
 * command, a base64 blob — which is what a real transcript is full of and what the ordinary fixture
 * has none of. A chat window that does not scroll sideways on this one does not scroll sideways.
 */
const LONG_PATH =
  '/home/you/projects/crook/apps/gateway/src/agents/ownership/reconciliation/very-long-directory-name/another-extremely-long-segment/file-with-a-really-long-name.integration.test.ts';
const LONG_URL =
  'https://example.invalid/api/v3/organizations/8f3c1d9e-4b2a-11ee-be56-0242ac120002/workspaces/42/conversations?include=parts,permissions,questions&cursor=eyJvZmZzZXQiOjEyMzQ1LCJkaXJlY3Rpb24iOiJmb3J3YXJkIn0';
const LONG_TOKEN = `sk-ant-${'x9K2mQ7pL4nR8vT1wY6zB3cD5fG0hJ'.repeat(4)}`;
const WIDE_CODE = [
  '```ts',
  'export const reconcile = (previous: ConversationsState, next: ConversationsState, options: { authoritative: boolean; epoch: string }): ConversationsState => merge(previous, next, options);',
  '```',
].join('\n');

const stressParts: ChatPart[] = [
  {
    ...base('stress-user', 'root', 'user'),
    type: 'text',
    text: `why is ${LONG_PATH} failing`,
    format: 'plain',
    language: null,
  },
  {
    ...base('stress-md', 'root'),
    type: 'text',
    text: `Look at \`${LONG_PATH}\` and then fetch ${LONG_URL}\n\n${WIDE_CODE}\n\n| conversation | owner | pane | provider | status | cursor | truncated_before_seq |\n| --- | --- | --- | --- | --- | --- | --- |\n| c_6J5LMgo0WCzxWobEQ2Smz0xf | crook | w1:p49 | claude | working | 4211 | null |`,
    format: 'markdown',
    language: null,
  },
  {
    ...base('stress-tool', 'root'),
    type: 'tool',
    call_id: 'stress-call',
    tool: 'bash',
    title: `Run the full suite against ${LONG_PATH}`,
    status: 'error',
    input: {
      command: `pnpm vitest run ${LONG_PATH} --reporter=verbose --no-coverage --pool=forks --poolOptions.forks.singleFork=true`,
      cwd: '/home/you/projects/crook',
    },
    output: null,
    error: `AssertionError: expected undefined to equal 'crook' at ${LONG_PATH}:412:19`,
    spawned_conversation_id: null,
    started_at: now - 900,
    ended_at: now - 100,
  },
  {
    ...base('stress-edit', 'root'),
    type: 'tool',
    call_id: 'stress-edit-call',
    tool: 'edit',
    title: 'Patch a file with lines nothing can wrap',
    status: 'completed',
    input: {
      path: LONG_PATH,
      old_string: `const authorization = await this.client.request('pane.report_agent', { pane_id: fence.authorization.paneId, agent: provider, session_id: sessionId });`,
      new_string: `const authorization = await this.client.request('pane.report_agent', { pane_id: fence.authorization.paneId, agent: provider, session_id: sessionId, bypass_permissions: bypassPermissions });`,
      replace_all: false,
    },
    output: 'Edited 1 file.',
    error: null,
    spawned_conversation_id: null,
    started_at: now - 800,
    ended_at: now - 700,
  },
  {
    ...base('stress-code', 'root'),
    type: 'text',
    text: `${LONG_TOKEN}`,
    format: 'code',
    language: 'text',
  },
  {
    ...base('stress-error', 'root'),
    type: 'error',
    text: `ECONNRESET while reading ${LONG_URL}`,
    recoverable: true,
  },
];

const permission = {
  ...base('permission-1', 'child'),
  type: 'permission' as const,
  permission_id: 'permission-1',
  prompt: 'Run the complete repository checks?',
  detail: 'pnpm test && pnpm typecheck',
  detail_format: 'code' as const,
  options: [
    { id: 'allow_once' as const, label: 'Run once', tone: 'affirm' as const },
    { id: 'deny' as const, label: 'Not now', tone: 'reject' as const },
  ],
  choices: [],
  state: 'pending' as const,
  answered_with: null,
  call_id: null,
  expires_at: null,
};
const childNode: ConversationNode = {
  conversation: childConversation,
  parts: [
    {
      ...base('child-text', 'child'),
      type: 'text',
      text: 'The legacy routes are ready to remove.',
      format: 'plain',
      language: null,
    },
    permission,
  ],
  pending_permissions: [permission],
  pending_questions: [],
  pending_prompts: [],
  permission_responses: {},
  cursor: 2,
  truncated_before_seq: null,
  children: [],
};
const tree: ConversationNode = {
  conversation: rootConversation,
  parts: params.get('stress') === '1' ? [...rootParts, ...stressParts] : rootParts,
  pending_permissions: [],
  pending_questions: [],
  pending_prompts: [],
  permission_responses: {},
  cursor: 4,
  truncated_before_seq: null,
  children: [childNode],
};
const rootPermission = {
  ...permission,
  ...base('root-permission', 'root'),
  permission_id: 'root-permission',
};
const permissionTree: ConversationNode = {
  ...tree,
  conversation: {
    ...rootConversation,
    status: 'blocked',
    attention: 'permission',
  },
  parts: [...rootParts, rootPermission],
  pending_permissions: [rootPermission],
  children: [],
};
const noop = async () => {};
const view = params.get('view');

createRoot(document.getElementById('root') as HTMLElement).render(
  view === 'chat' || view === 'permission' ? (
    <ChatScreen
      config={{ baseUrl: 'http://gateway.test', token: 'token' }}
      tree={view === 'permission' ? permissionTree : tree}
      selectedId="root"
      loading={false}
      error={null}
      showDiagnostics={params.get('diagnostics') === '1'}
      mutationsEnabled
      connection="connected"
      actions={{
        send: noop,
        retryPrompt: noop,
        dismissPrompt: noop,
        transferControl: noop,
        attachPane: noop,
        respondPermission: noop,
        answerQuestion: noop,
        interrupt: noop,
        loadEarlierHistory: noop,
        rename: noop,
        close: noop,
        refresh: noop,
        diagnostics: async id => ({
          conversation_id: id,
          source_id: 'managed:c_dev_root',
          fidelity: 'capture',
          source: 'herdr-observed',
          label: 'Claude via Herdr observation',
          detail: {
            provider: 'claude',
            preview: true,
          },
          observers: 1,
          part_count: 12,
          cursor: 42,
          truncated_before_seq: null,
          features: ['prompt.text', 'interrupt', 'close', 'subagents'],
        }),
      }}
      onDismiss={() => {}}
      onOpenConversation={id => {
        // eslint-disable-next-line no-console
        console.log('open conversation', id);
      }}
    />
  ) : (
    <div className="flex h-dvh flex-col bg-bg text-text">
      <AppHeader connection="connected" onSettings={() => {}} />
      <main className="flex-1 overflow-y-auto pb-[max(0.75rem,var(--safe-bottom))]">
        <ConversationList conversations={[rootConversation]} onOpen={() => {}} onClose={() => {}} />
      </main>
    </div>
  ),
);

if (params.get('safe') === '1') {
  for (const css of ['top:0;height:59px', 'bottom:0;height:34px']) {
    const element = document.createElement('div');
    element.setAttribute(
      'style',
      `position:fixed;left:0;right:0;z-index:9999;background:rgba(255,0,0,.28);pointer-events:none;${css}`,
    );
    document.body.appendChild(element);
  }
}
