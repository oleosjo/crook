import { describe, expect, it, vi } from 'vitest';
import { createClaudeRuntime } from './runtime.ts';
import type {
  ClaudeCanUseToolOptions,
  ClaudeHistoryEntry,
  ClaudePromptMessage,
  ClaudeQuery,
  ClaudeQueryOptions,
  ClaudeRuntimeDependencies,
  ClaudeRuntimeEvent,
} from './types.ts';

class FakeQuery implements ClaudeQuery {
  readonly interrupt = vi.fn(async () => {});
  readonly waitForExit = vi.fn(async () => {});
  readonly close = vi.fn(() => this.finish());
  private readonly events: ClaudeRuntimeEvent[] = [];
  private readonly readers: Array<(result: IteratorResult<ClaudeRuntimeEvent>) => void> = [];
  private done = false;

  push(event: ClaudeRuntimeEvent): void {
    const reader = this.readers.shift();
    if (reader) reader({ done: false, value: event });
    else this.events.push(event);
  }

  finish(): void {
    this.done = true;
    for (const reader of this.readers.splice(0)) reader({ done: true, value: undefined });
  }

  [Symbol.asyncIterator](): AsyncIterator<ClaudeRuntimeEvent> {
    return {
      next: () => {
        const event = this.events.shift();
        if (event) return Promise.resolve({ done: false as const, value: event });
        if (this.done) return Promise.resolve({ done: true as const, value: undefined });
        return new Promise(resolve => this.readers.push(resolve));
      },
    };
  }
}

function fixture(input?: {
  info?: { sessionId: string; cwd?: string | undefined } | undefined;
  canonical?: Record<string, string>;
  anyTranscript?: boolean;
  history?: ClaudeHistoryEntry[];
}) {
  const query = new FakeQuery();
  let queryInput:
    | { prompt: AsyncIterable<ClaudePromptMessage>; options: ClaudeQueryOptions }
    | undefined;
  const dependencies: ClaudeRuntimeDependencies = {
    query(value) {
      queryInput = value;
      return query;
    },
    getSessionInfo: vi.fn(async () => input?.info),
    hasAnyTranscript: vi.fn(async () => input?.anyTranscript ?? false),
    getSessionHistory: vi.fn(async () => input?.history ?? []),
    canonicalize: vi.fn(async path => input?.canonical?.[path] ?? path),
    createSessionId: vi.fn(() => '00000000-0000-4000-8000-000000000001'),
  };
  return { dependencies, query, queryInput: () => queryInput };
}

async function startRuntime(
  runtime: ReturnType<typeof createClaudeRuntime>,
  test: ReturnType<typeof fixture>,
  emit: (event: ClaudeRuntimeEvent) => void = () => {},
) {
  const starting = runtime.start(emit);
  await vi.waitFor(() => expect(test.queryInput()).toBeDefined());
  test.query.push({
    type: 'session.started',
    sessionId: runtime.sessionId,
    cwd: runtime.cwd,
    model: 'claude-test',
  });
  await starting;
}

describe('Claude runtime', () => {
  it('keeps Herdr pane markers out of the driven CLI', async () => {
    const test = fixture();
    const runtime = createClaudeRuntime(
      {
        cwd: '/workspace',
        env: {
          PATH: '/native/bin',
          HERDR_PANE_ID: 'w6:p3',
          HERDR_SESSION: 'work',
          HERDR_SOCKET_PATH: '/tmp/herdr.sock',
        },
      },
      test.dependencies,
    );
    await startRuntime(runtime, test);
    // Left in, the integration hook reports this session as living in the gateway's own pane, and
    // discovery follows the binding there the moment the session id rotates.
    expect(test.queryInput()?.options.env).toEqual({ PATH: '/native/bin' });
  });

  it('uses one streaming query and delivers prompts through its async queue', async () => {
    const test = fixture();
    const runtime = createClaudeRuntime(
      {
        cwd: '/workspace',
        claudeConfigDir: '/native/.claude',
        pathToClaudeCodeExecutable: '/native/bin/claude',
        settingSources: ['user', 'project', 'local'],
        env: { PATH: '/native/bin' },
      },
      test.dependencies,
    );
    await startRuntime(runtime, test);
    expect(test.queryInput()?.options).toMatchObject({
      cwd: '/workspace',
      sessionId: runtime.sessionId,
      includePartialMessages: true,
      persistSession: true,
      pathToClaudeCodeExecutable: '/native/bin/claude',
      settingSources: ['user', 'project', 'local'],
      env: { PATH: '/native/bin', CLAUDE_CONFIG_DIR: '/native/.claude' },
    });

    const sending = runtime.sendPrompt('first', '00000000-0000-4000-8000-000000000002');
    const iterator = test.queryInput()?.prompt[Symbol.asyncIterator]();
    await expect(iterator?.next()).resolves.toEqual({
      done: false,
      value: { id: '00000000-0000-4000-8000-000000000002', text: 'first' },
    });
    await sending;
    expect(test.queryInput()).toBeDefined();

    await runtime.interrupt();
    expect(test.query.interrupt).toHaveBeenCalledOnce();
    await runtime.close();
    expect(test.query.close).toHaveBeenCalledOnce();
    expect(test.query.waitForExit).toHaveBeenCalledOnce();
  });

  it('bypasses permission checks only when the session was started that way', async () => {
    const plain = fixture();
    await startRuntime(createClaudeRuntime({ cwd: '/workspace' }, plain.dependencies), plain);
    expect(plain.queryInput()?.options.permissionMode).toBeUndefined();
    expect(plain.queryInput()?.options.allowDangerouslySkipPermissions).toBeUndefined();

    const bypassing = fixture();
    await startRuntime(
      createClaudeRuntime({ cwd: '/workspace', bypassPermissions: true }, bypassing.dependencies),
      bypassing,
    );
    expect(bypassing.queryInput()?.options).toMatchObject({
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
    });
  });

  it('fails resume before creating a query when the native cwd does not match canonically', async () => {
    const test = fixture({
      info: { sessionId: 'native-session', cwd: '/other-link' },
      canonical: { '/workspace-link': '/workspace', '/other-link': '/other' },
    });
    const runtime = createClaudeRuntime(
      { cwd: '/workspace-link', sessionId: 'native-session' },
      test.dependencies,
    );

    await expect(runtime.preflight()).rejects.toThrow('cwd mismatch');
    expect(test.queryInput()).toBeUndefined();
  });

  it('refuses an unresumable native session unless adoption is explicitly allowed', async () => {
    const test = fixture({ info: undefined });
    const runtime = createClaudeRuntime(
      { cwd: '/workspace', sessionId: 'native-session' },
      test.dependencies,
    );

    await expect(runtime.preflight()).rejects.toThrow('Claude session not found: native-session');
    expect(test.queryInput()).toBeUndefined();
  });

  it('adopts a native session that has never written a transcript by starting its exact id', async () => {
    const test = fixture({ info: undefined, anyTranscript: false });
    const runtime = createClaudeRuntime(
      { cwd: '/workspace', sessionId: 'native-session', adoptUnstartedSession: true },
      test.dependencies,
    );
    await startRuntime(runtime, test);

    expect(runtime.sessionId).toBe('native-session');
    expect(test.queryInput()?.options.sessionId).toBe('native-session');
    expect(test.queryInput()?.options.resume).toBeUndefined();
  });

  it('still fails closed when the missing session has a transcript under another project', async () => {
    const test = fixture({ info: undefined, anyTranscript: true });
    const runtime = createClaudeRuntime(
      { cwd: '/workspace', sessionId: 'native-session', adoptUnstartedSession: true },
      test.dependencies,
    );

    await expect(runtime.preflight()).rejects.toThrow('Claude session not found: native-session');
    expect(test.queryInput()).toBeUndefined();
  });

  it('defers permissions and AskUserQuestion until the matching answer arrives', async () => {
    const test = fixture();
    const events: ClaudeRuntimeEvent[] = [];
    const runtime = createClaudeRuntime({ cwd: '/workspace' }, test.dependencies);
    await startRuntime(runtime, test, event => events.push(event));
    const canUseTool = test.queryInput()?.options.canUseTool;
    expect(canUseTool).toBeDefined();
    const controller = new AbortController();
    const options: ClaudeCanUseToolOptions = {
      signal: controller.signal,
      suggestions: [{ type: 'addRules' }],
      toolUseID: 'tool-1',
      requestId: 'permission-1',
      title: 'Run tests?',
    };
    const permission = canUseTool?.('Bash', { command: 'pnpm test' }, options);
    expect(events.at(-1)).toMatchObject({
      type: 'interaction.opened',
      interaction: { id: 'permission-1', type: 'permission', canAllowAlways: true },
    });
    await runtime.answerInteraction('permission-1', {
      type: 'permission',
      response: 'allow_always',
    });
    await expect(permission).resolves.toEqual({
      behavior: 'allow',
      updatedPermissions: [{ type: 'addRules' }],
    });

    const question = canUseTool?.(
      'AskUserQuestion',
      {
        questions: [
          {
            header: 'Runner',
            question: 'Which runner?',
            options: [
              { label: 'Vitest', description: 'Fast' },
              { label: 'Jest', description: 'Established' },
            ],
            multiSelect: false,
          },
        ],
      },
      { ...options, suggestions: undefined, toolUseID: 'tool-2', requestId: 'question-1' },
    );
    expect(events.at(-1)).toMatchObject({
      type: 'interaction.opened',
      interaction: {
        id: 'question-1',
        type: 'question',
        questions: expect.arrayContaining([
          expect.objectContaining({
            options: expect.arrayContaining([{ id: '0:0', label: 'Vitest', description: 'Fast' }]),
          }),
        ]),
      },
    });
    await runtime.answerInteraction('question-1', { type: 'question', answers: [['0:0']] });
    await expect(question).resolves.toMatchObject({
      behavior: 'allow',
      updatedInput: { answers: { 'Which runner?': 'Vitest' } },
    });
    await runtime.close();
  });

  it('expires a pending permission when the SDK aborts it', async () => {
    const test = fixture();
    const events: ClaudeRuntimeEvent[] = [];
    const runtime = createClaudeRuntime({ cwd: '/workspace' }, test.dependencies);
    await startRuntime(runtime, test, event => events.push(event));
    const controller = new AbortController();
    const result = test.queryInput()?.options.canUseTool(
      'Write',
      { file_path: '/tmp/a' },
      {
        signal: controller.signal,
        toolUseID: 'tool',
        requestId: 'permission',
      },
    );
    controller.abort();
    await expect(result).resolves.toMatchObject({ behavior: 'deny' });
    expect(events.at(-1)).toEqual({
      type: 'interaction.resolved',
      id: 'permission',
      outcome: 'expired',
      answer: null,
    });
    await runtime.close();
  });
});
