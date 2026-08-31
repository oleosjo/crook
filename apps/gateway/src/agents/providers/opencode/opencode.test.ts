import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { ReconnectingSseOptions } from '../../../process/sse.ts';
import type { ProviderEvent } from '../../types.ts';
import { OpenCodeInstance } from './driver.ts';
import type {
  OpenCodeEventStream,
  OpenCodeOwnedProcess,
  OpenCodeSessionDependencies,
} from './session.ts';

class FakeProcess implements OpenCodeOwnedProcess {
  readonly events = new EventEmitter();
  readonly process = this.events as unknown as Pick<ChildProcess, 'once' | 'off'>;
  readonly waitUntilHealthy = vi.fn(async (check: () => Promise<boolean>) => check());
  readonly diagnostic = vi.fn(() => '');
  readonly stop = vi.fn(async () => {
    this.order.push('process.stop');
    this.processExited = true;
  });
  processExited = false;

  constructor(private readonly order: string[]) {}
}

class FakeSse implements OpenCodeEventStream {
  readonly start = vi.fn(async () => {
    this.options.onConnected?.();
  });
  readonly stop = vi.fn(async () => {
    this.order.push('sse.stop');
  });

  constructor(
    readonly options: ReconnectingSseOptions,
    private readonly order: string[],
  ) {}

  async emit(type: string, properties: Record<string, unknown>, id = 'event-1'): Promise<void> {
    this.options.onMessage({
      event: null,
      id,
      data: JSON.stringify({ id, type, properties }),
    });
    await settle();
  }

  async reconnect(): Promise<void> {
    this.options.onConnected?.();
    await settle();
  }
}

const root = {
  id: 'native-root',
  directory: '/workspace',
  title: 'Root',
  agent: 'build',
  model: { providerID: 'anthropic', id: 'claude-sonnet' },
  time: { created: 10, updated: 20 },
};

const childSession = {
  id: 'native-child',
  parentID: 'native-root',
  directory: '/workspace',
  title: 'Explore',
  agent: 'explore',
  time: { created: 11, updated: 19 },
};

interface RequestRecord {
  path: string;
  method: string;
  body: unknown;
  authorization: string | null;
  directory: string | null;
}

function fixture(options: { rootDirectory?: string; failExact?: boolean } = {}) {
  const order: string[] = [];
  const process = new FakeProcess(order);
  let stream: FakeSse | undefined;
  let permissions: Record<string, unknown>[] = [
    {
      id: 'permission-1',
      sessionID: 'native-child',
      permission: 'bash',
      patterns: ['pnpm test'],
      always: ['pnpm test'],
      metadata: { command: 'pnpm test' },
    },
  ];
  let questions: Record<string, unknown>[] = [
    {
      id: 'question-1',
      sessionID: 'native-root',
      questions: [
        {
          header: 'Approach',
          question: 'Which approach?',
          options: [{ label: 'Minimal', description: 'Small change' }],
          custom: true,
        },
      ],
    },
  ];
  const requests: RequestRecord[] = [];
  const processInputs: Array<{
    command: string;
    args: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
  }> = [];
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    requests.push({
      path: url.pathname,
      method,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
      authorization: headers.get('authorization'),
      directory: url.searchParams.get('directory'),
    });
    if (url.pathname === '/global/health') return Response.json({ healthy: true });
    if (url.pathname === '/session' && method === 'POST') {
      return Response.json({ ...root, directory: options.rootDirectory ?? root.directory });
    }
    if (url.pathname === '/session/native-root') {
      if (options.failExact) return Response.json({ error: 'missing' }, { status: 404 });
      return Response.json({ ...root, directory: options.rootDirectory ?? root.directory });
    }
    if (url.pathname === '/session') return Response.json([childSession, root]);
    if (url.pathname === '/session/status') {
      return Response.json({ 'native-root': { type: 'busy' }, 'native-child': { type: 'idle' } });
    }
    if (url.pathname === '/permission') return Response.json(permissions);
    if (url.pathname === '/question') return Response.json(questions);
    if (url.pathname === '/session/native-root/message') {
      return Response.json([
        {
          info: {
            id: 'message-root',
            sessionID: 'native-root',
            role: 'assistant',
            time: { created: 30, completed: 40 },
          },
          parts: [
            {
              id: 'text-root',
              sessionID: 'native-root',
              messageID: 'message-root',
              type: 'text',
              text: 'Finished',
              time: { start: 30, end: 40 },
            },
          ],
        },
      ]);
    }
    if (url.pathname === '/session/native-child/message') return Response.json([]);
    if (url.pathname === '/permission/permission-1/reply') {
      permissions = [];
      return Response.json(true);
    }
    if (url.pathname === '/question/question-1/reply') {
      questions = [];
      return Response.json(true);
    }
    if (url.pathname.endsWith('/prompt_async') || url.pathname.endsWith('/abort')) {
      return new Response(null, { status: 204 });
    }
    return Response.json({ error: 'not found' }, { status: 404 });
  });
  const dependencies: Partial<OpenCodeSessionDependencies> = {
    fetcher,
    allocatePort: async () => 4321,
    createProcess: input => {
      processInputs.push(input);
      return process;
    },
    createSse: input => {
      stream = new FakeSse(input, order);
      return stream;
    },
    randomPassword: () => 'random-test-password',
    newMessageId: () => 'msg_test-prompt',
    now: () => 1_000,
  };
  const instance = new OpenCodeInstance({ bin: '/bin/opencode', dependencies });
  return {
    instance,
    process,
    get stream() {
      if (!stream) throw new Error('stream has not been created');
      return stream;
    },
    requests,
    processInputs,
    order,
  };
}

describe('OpenCode owned provider', () => {
  it('spawns an authenticated loopback server and hydrates the complete owned tree', async () => {
    const setup = fixture();
    const session = await setup.instance.createSession({
      conversationId: 'conversation-1',
      cwd: '/workspace',
      title: 'Requested title',
      model: 'anthropic/claude-sonnet',
    });
    const events: ProviderEvent[] = [];
    await session.start(event => events.push(event));
    await session.hydrate();

    expect(session.id).toBe('native-root');
    expect(setup.processInputs).toEqual([
      expect.objectContaining({
        command: '/bin/opencode',
        args: ['serve', '--hostname', '127.0.0.1', '--port', '4321'],
        cwd: '/workspace',
        env: expect.objectContaining({
          OPENCODE_SERVER_USERNAME: 'opencode',
          OPENCODE_SERVER_PASSWORD: 'random-test-password',
        }),
      }),
    ]);
    expect(setup.requests.every(request => request.authorization?.startsWith('Basic '))).toBe(true);
    expect(setup.requests.every(request => request.directory === '/workspace')).toBe(true);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'conversation.upserted',
        conversation: expect.objectContaining({ id: 'conversation-1', status: 'blocked' }),
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'conversation.upserted',
        conversation: expect.objectContaining({ parent_id: 'conversation-1', title: 'Explore' }),
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'part.upserted',
        part: expect.objectContaining({ id: 'text-root', text: 'Finished' }),
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'interaction.opened',
        interaction: expect.objectContaining({ id: 'permission-1', type: 'permission' }),
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'interaction.opened',
        interaction: expect.objectContaining({ id: 'question-1', type: 'question' }),
      }),
    );
    await session.stop('shutdown');
    expect(setup.order).toEqual(['sse.stop', 'process.stop']);
  });

  it('strictly resumes the exact native session and never creates or forks', async () => {
    const setup = fixture();
    const session = await setup.instance.resumeSession({
      conversationId: 'conversation-1',
      cwd: '/workspace',
      nativeSessionId: 'native-root',
      cursor: {
        version: 1,
        value: { nativeSessionId: 'native-root', eventId: 'prior-event' },
      },
    });
    expect(session.resumeCursor()).toEqual({
      version: 1,
      value: { nativeSessionId: 'native-root', eventId: 'prior-event' },
    });
    expect(setup.requests).toContainEqual(
      expect.objectContaining({ path: '/session/native-root', method: 'GET' }),
    );
    expect(setup.requests.some(request => request.method === 'POST')).toBe(false);
    await session.stop('handoff');

    const missing = fixture({ failExact: true });
    await expect(
      missing.instance.resumeSession({
        conversationId: 'conversation-1',
        cwd: '/workspace',
        nativeSessionId: 'native-root',
      }),
    ).rejects.toThrow('404');
    expect(
      missing.requests.some(request => request.path === '/session' && request.method === 'POST'),
    ).toBe(false);
    expect(missing.process.stop).toHaveBeenCalledOnce();

    const mismatch = fixture({ rootDirectory: '/other' });
    await expect(
      mismatch.instance.resumeSession({
        conversationId: 'conversation-1',
        cwd: '/workspace',
        nativeSessionId: 'native-root',
      }),
    ).rejects.toThrow('cwd mismatch');
    expect(mismatch.process.stop).toHaveBeenCalledOnce();
  });

  it('uses promptAsync, abort, and native permission and question replies', async () => {
    const setup = fixture();
    const session = await setup.instance.resumeSession({
      conversationId: 'conversation-1',
      cwd: '/workspace',
      nativeSessionId: 'native-root',
    });
    const events: ProviderEvent[] = [];
    await session.start(event => events.push(event));
    await session.hydrate();
    await session.sendPrompt({
      conversationId: 'conversation-1',
      text: 'Continue',
      attachments: [{ name: 'notes.txt', media_type: 'text/plain', url: 'data:text/plain,notes' }],
    });
    await session.interrupt();
    await session.answerInteraction('permission-1', {
      type: 'permission',
      response: 'allow_always',
    });
    await session.answerInteraction('question-1', {
      type: 'question',
      answers: [['Minimal']],
    });

    expect(setup.requests).toContainEqual(
      expect.objectContaining({
        path: '/session/native-root/prompt_async',
        method: 'POST',
        body: {
          messageID: 'msg_test-prompt',
          parts: [
            { type: 'text', text: 'Continue' },
            {
              type: 'file',
              mime: 'text/plain',
              filename: 'notes.txt',
              url: 'data:text/plain,notes',
            },
          ],
        },
      }),
    );
    expect(setup.requests).toContainEqual(
      expect.objectContaining({ path: '/session/native-root/abort', method: 'POST' }),
    );
    expect(setup.requests).toContainEqual(
      expect.objectContaining({
        path: '/permission/permission-1/reply',
        body: { reply: 'always' },
      }),
    );
    expect(setup.requests).toContainEqual(
      expect.objectContaining({
        path: '/question/question-1/reply',
        body: { answers: [['Minimal']] },
      }),
    );
    expect(events).toContainEqual({
      type: 'interaction.resolved',
      id: 'permission-1',
      outcome: { state: 'answered', answeredWith: 'allow_always' },
    });
    expect(events).toContainEqual({
      type: 'interaction.resolved',
      id: 'question-1',
      outcome: { state: 'answered' },
    });
    await session.stop('shutdown');
  });

  it('normalizes SSE updates, persists a cursor, and fully rehydrates after reconnect', async () => {
    const setup = fixture();
    const session = await setup.instance.resumeSession({
      conversationId: 'conversation-1',
      cwd: '/workspace',
      nativeSessionId: 'native-root',
    });
    const events: ProviderEvent[] = [];
    await session.start(event => events.push(event));
    await session.hydrate();
    const listRequests = () => setup.requests.filter(request => request.path === '/session').length;
    const beforeReconnect = listRequests();

    await setup.stream.emit(
      'session.status',
      { sessionID: 'native-root', status: { type: 'busy' } },
      'cursor-2',
    );
    expect(session.resumeCursor()).toEqual({
      version: 1,
      value: { nativeSessionId: 'native-root', eventId: 'cursor-2' },
    });
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'resume.updated', cursor: session.resumeCursor() }),
    );

    await setup.stream.reconnect();
    await vi.waitFor(() => {
      expect(listRequests()).toBeGreaterThan(beforeReconnect);
      expect(
        setup.requests.filter(request => request.path === '/permission').length,
      ).toBeGreaterThan(1);
      expect(setup.requests.filter(request => request.path === '/question').length).toBeGreaterThan(
        1,
      );
      expect(
        setup.requests.filter(request => request.path === '/session/native-root/message').length,
      ).toBeGreaterThan(1);
    });
    await session.stop('shutdown');
  });

  it('does not stop the process group until SSE shutdown succeeds', async () => {
    const setup = fixture();
    const session = await setup.instance.resumeSession({
      conversationId: 'conversation-1',
      cwd: '/workspace',
      nativeSessionId: 'native-root',
    });
    await session.start(() => {});
    setup.stream.stop.mockRejectedValueOnce(new Error('stream still active'));

    await expect(session.stop('shutdown')).rejects.toThrow('stream still active');
    expect(setup.process.stop).not.toHaveBeenCalled();
    await session.stop('shutdown');
    expect(setup.order).toEqual(['sse.stop', 'process.stop']);
  });

  it('drops OpenCode’s echo of a Crook prompt but keeps a subagent task prompt', async () => {
    const setup = fixture();
    const session = await setup.instance.createSession({
      conversationId: 'conversation-1',
      cwd: '/workspace',
    });
    const events: ProviderEvent[] = [];
    await session.start(event => events.push(event));
    await session.hydrate();
    await session.sendPrompt({ conversationId: 'conversation-1', text: 'Continue' });

    // The store already holds the authoritative echo of this turn, so OpenCode replaying it back
    // over SSE must not reach the projection.
    await setup.stream.emit('message.updated', {
      info: {
        id: 'msg_test-prompt',
        sessionID: 'native-root',
        role: 'user',
        time: { created: 50 },
      },
    });
    await setup.stream.emit('message.part.updated', {
      part: {
        id: 'prt-echo',
        sessionID: 'native-root',
        messageID: 'msg_test-prompt',
        type: 'text',
        text: 'Continue',
      },
    });

    // A parent agent handing a subagent its task is also a user message, and does have to render.
    await setup.stream.emit('message.updated', {
      info: {
        id: 'msg_subagent-task',
        sessionID: 'native-child',
        role: 'user',
        time: { created: 51 },
      },
    });
    await setup.stream.emit('message.part.updated', {
      part: {
        id: 'prt-task',
        sessionID: 'native-child',
        messageID: 'msg_subagent-task',
        type: 'text',
        text: 'Explore the repo',
      },
    });

    const parts = events.flatMap(event => (event.type === 'part.upserted' ? [event.part] : []));
    expect(parts.map(part => part.id)).not.toContain('prt-echo');
    expect(parts).toContainEqual(
      expect.objectContaining({ id: 'prt-task', text: 'Explore the repo' }),
    );
  });

  it('reports a retrying provider once instead of working forever', async () => {
    const setup = fixture();
    const session = await setup.instance.createSession({
      conversationId: 'conversation-1',
      cwd: '/workspace',
    });
    const events: ProviderEvent[] = [];
    await session.start(event => events.push(event));
    await session.hydrate();

    const retry = {
      type: 'retry',
      attempt: 1,
      message: 'weekly usage limit reached. It will reset in 5 days',
      next: 1_000,
    };
    await setup.stream.emit('session.status', { sessionID: 'native-root', status: retry });
    // OpenCode repeats the status while it backs off; the reason is worth saying once.
    await setup.stream.emit('session.status', { sessionID: 'native-root', status: retry });

    const errors = events.filter(event => event.type === 'runtime.error');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      message: 'OpenCode is retrying: weekly usage limit reached. It will reset in 5 days',
      recoverable: true,
    });

    // Recovering clears the memo, so a later distinct stall is reported again.
    await setup.stream.emit('session.status', {
      sessionID: 'native-root',
      status: { type: 'busy' },
    });
    await setup.stream.emit('session.status', { sessionID: 'native-root', status: retry });
    expect(events.filter(event => event.type === 'runtime.error')).toHaveLength(2);
  });

  it('surfaces a session error but ignores an aborted message', async () => {
    const setup = fixture();
    const session = await setup.instance.createSession({
      conversationId: 'conversation-1',
      cwd: '/workspace',
    });
    const events: ProviderEvent[] = [];
    await session.start(event => events.push(event));
    await session.hydrate();

    await setup.stream.emit('session.error', {
      sessionID: 'native-root',
      error: { name: 'MessageAbortedError', data: { message: 'aborted' } },
    });
    expect(events.filter(event => event.type === 'runtime.error')).toHaveLength(0);

    await setup.stream.emit('session.error', {
      sessionID: 'native-root',
      error: { name: 'ProviderAuthError', data: { providerID: 'anthropic', message: 'no auth' } },
    });
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'runtime.error', message: 'no auth' }),
    );
  });

  it('reports the model that answered the last turn, and no step boundaries', async () => {
    const setup = fixture();
    const session = await setup.instance.createSession({
      conversationId: 'conversation-1',
      cwd: '/workspace',
    });
    const events: ProviderEvent[] = [];
    await session.start(event => events.push(event));
    await session.hydrate();
    events.length = 0;

    // OpenCode puts no model on the session — it is on the assistant message, which is what makes
    // the reported one current rather than merely configured.
    await setup.stream.emit('message.updated', {
      info: {
        id: 'message-model',
        sessionID: 'native-root',
        role: 'assistant',
        providerID: 'opencode',
        modelID: 'deepseek-v4-flash-free',
        time: { created: 30 },
      },
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'conversation.upserted',
        conversation: expect.objectContaining({
          id: 'conversation-1',
          model: 'opencode/deepseek-v4-flash-free',
        }),
      }),
    );

    events.length = 0;
    for (const part of [
      { id: 'step-a', type: 'step-start' },
      { id: 'step-b', type: 'step-finish', reason: 'tool-calls' },
    ]) {
      await setup.stream.emit('message.part.updated', {
        part: { ...part, sessionID: 'native-root', messageID: 'message-model' },
      });
    }

    // "step", "tool-calls", "stop" are the shape of a turn, not something to read in one.
    expect(events.filter(event => event.type === 'part.upserted')).toEqual([]);
  });
});

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}
