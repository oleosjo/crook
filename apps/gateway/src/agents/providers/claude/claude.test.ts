import type {
  ClaudeInteractionAnswer,
  ClaudeRuntime,
  ClaudeRuntimeConfig,
  ClaudeRuntimeEvent,
} from '@crook/claude-runtime';
import { describe, expect, it, vi } from 'vitest';
import { ClaudeAgentDriver } from './driver.ts';
import { contextLimitForModel } from './normalize.ts';

class FakeRuntime implements ClaudeRuntime {
  readonly preflight = vi.fn(async () => {});
  readonly history = vi.fn(async () => []);
  readonly prompts: Array<{ text: string; id?: string | undefined }> = [];
  readonly answers: Array<{ id: string; answer: ClaudeInteractionAnswer }> = [];
  readonly interrupt = vi.fn(async () => {});
  readonly close = vi.fn(async () => {});
  private emit: ((event: ClaudeRuntimeEvent) => void) | null = null;

  constructor(
    readonly sessionId: string,
    readonly cwd: string,
  ) {}

  async start(emit: (event: ClaudeRuntimeEvent) => void): Promise<void> {
    this.emit = emit;
  }

  async sendPrompt(text: string, id?: string): Promise<void> {
    this.prompts.push({ text, id });
  }

  async answerInteraction(id: string, answer: ClaudeInteractionAnswer): Promise<void> {
    this.answers.push({ id, answer });
  }

  event(event: ClaudeRuntimeEvent): void {
    if (!this.emit) throw new Error('not started');
    this.emit(event);
  }
}

function fixture() {
  const configs: ClaudeRuntimeConfig[] = [];
  const runtimes: FakeRuntime[] = [];
  const driver = new ClaudeAgentDriver(config => {
    configs.push(structuredClone(config));
    const runtime = new FakeRuntime(
      config.sessionId ?? '00000000-0000-4000-8000-000000000001',
      config.cwd,
    );
    runtimes.push(runtime);
    return runtime;
  });
  const instance = driver.createInstance({
    id: 'default',
    claudeConfigDir: '/native/.claude',
    pathToClaudeCodeExecutable: '/native/bin/claude',
    settingSources: ['user', 'project', 'local'],
  });
  return { configs, runtimes, instance };
}

describe('Claude provider', () => {
  it('creates and strictly preflights resumed runtimes with native configuration', async () => {
    const test = fixture();
    const session = await test.instance.resumeSession({
      conversationId: 'conversation',
      cwd: '/workspace',
      nativeSessionId: 'native-session',
      model: 'claude-test',
    });

    expect(test.configs[0]).toEqual({
      cwd: '/workspace',
      sessionId: 'native-session',
      model: 'claude-test',
      claudeConfigDir: '/native/.claude',
      pathToClaudeCodeExecutable: '/native/bin/claude',
      settingSources: ['user', 'project', 'local'],
      // Adoption follows a CLI Crook has already fenced, so a never-prompted session is allowed.
      adoptUnstartedSession: true,
    });
    expect(test.runtimes[0]?.preflight).toHaveBeenCalledOnce();
    expect(session.id).toBe('native-session');
    expect(session.resumeCursor()).toEqual({
      version: 1,
      value: { sessionId: 'native-session' },
    });
  });

  it('adopts the permission posture the resumed session was started under', async () => {
    const test = fixture();
    await test.instance.resumeSession({
      conversationId: 'conversation',
      cwd: '/workspace',
      nativeSessionId: 'native-session',
      bypassPermissions: true,
    });

    expect(test.configs[0]).toMatchObject({ bypassPermissions: true });
  });

  it('reports idle once the runtime starts, before Claude has been prompted', async () => {
    const test = fixture();
    const session = await test.instance.resumeSession({
      conversationId: 'conversation',
      cwd: '/workspace',
      nativeSessionId: 'native-session',
    });
    const events: unknown[] = [];
    await session.start(event => events.push(event));

    // Claude withholds its `init` message until the first prompt arrives, so a session adopted or
    // restored by Crook would otherwise sit at `starting` forever with no way to speak to it.
    expect(events).toContainEqual({ type: 'status.changed', status: 'idle' });
  });

  it('folds a message split across per-block completions onto its streamed parts', async () => {
    const test = fixture();
    const session = await test.instance.createSession({
      conversationId: 'conversation',
      cwd: '/workspace',
      title: 'Owned Claude',
    });
    const events: unknown[] = [];
    await session.start(event => events.push(event));
    const runtime = test.runtimes[0];
    for (const event of [
      {
        type: 'block_start' as const,
        index: 0,
        block: { type: 'thinking' as const, thinking: '' },
      },
      {
        type: 'block_start' as const,
        index: 1,
        block: { type: 'tool_use' as const, id: 'tool-1', name: 'Bash', input: {} },
      },
    ]) {
      runtime?.event({
        type: 'assistant.stream',
        messageId: 'msg_1',
        parentToolUseId: null,
        event,
      });
    }
    // The CLI reports one API message as a completed message per content block, each carrying its
    // block at index 0. Numbering them against the message rather than the record is what keeps
    // them on top of the streamed parts instead of beside them.
    runtime?.event({
      type: 'assistant.message',
      id: 'msg_1',
      parentToolUseId: null,
      error: null,
      blocks: [{ type: 'thinking', thinking: 'considering' }],
    });
    runtime?.event({
      type: 'assistant.message',
      id: 'msg_1',
      parentToolUseId: null,
      error: null,
      blocks: [{ type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'pwd' } }],
    });
    runtime?.event({ type: 'tool.result', toolUseId: 'tool-1', output: '/workspace', error: null });

    const parts = partsById(events);
    expect([...parts.keys()]).toEqual(['msg_1:0', 'msg_1:1']);
    expect(parts.get('msg_1:0')).toMatchObject({ type: 'thinking', text: 'considering' });
    expect(parts.get('msg_1:1')).toMatchObject({
      type: 'tool',
      status: 'completed',
      output: '/workspace',
    });
    // A ghost left mid-stream is how the duplicate showed itself: a tool card that never finished.
    expect([...parts.values()].filter(part => part.streaming)).toEqual([]);
  });

  it('matches completed blocks to the stream by identity rather than arrival order', async () => {
    const test = fixture();
    const session = await test.instance.createSession({
      conversationId: 'conversation',
      cwd: '/workspace',
      title: 'Owned Claude',
    });
    const events: unknown[] = [];
    await session.start(event => events.push(event));
    const runtime = test.runtimes[0];
    for (const event of [
      { type: 'block_start' as const, index: 0, block: { type: 'text' as const, text: '' } },
      {
        type: 'block_start' as const,
        index: 1,
        block: { type: 'tool_use' as const, id: 'tool-a', name: 'Bash', input: {} },
      },
      {
        type: 'block_start' as const,
        index: 2,
        block: { type: 'tool_use' as const, id: 'tool-b', name: 'Read', input: {} },
      },
    ]) {
      runtime?.event({
        type: 'assistant.stream',
        messageId: 'msg_1',
        parentToolUseId: null,
        event,
      });
    }
    // Deliberately out of order, and with the text block's completion never arriving at all. A
    // positional count would slide both tools one slot left and land `tool-b` on the text part.
    runtime?.event({
      type: 'assistant.message',
      id: 'msg_1',
      parentToolUseId: null,
      error: null,
      blocks: [{ type: 'tool_use', id: 'tool-b', name: 'Read', input: { file_path: '/a' } }],
    });
    runtime?.event({
      type: 'assistant.message',
      id: 'msg_1',
      parentToolUseId: null,
      error: null,
      blocks: [{ type: 'tool_use', id: 'tool-a', name: 'Bash', input: { command: 'pwd' } }],
    });

    const parts = partsById(events);
    expect([...parts.keys()]).toEqual(['msg_1:0', 'msg_1:1', 'msg_1:2']);
    expect(parts.get('msg_1:0')).toMatchObject({ type: 'text' });
    expect(parts.get('msg_1:1')).toMatchObject({ type: 'tool', call_id: 'tool-a' });
    expect(parts.get('msg_1:2')).toMatchObject({ type: 'tool', call_id: 'tool-b' });
  });

  it('gives a block that matches no streamed block its own part', async () => {
    const test = fixture();
    const session = await test.instance.createSession({
      conversationId: 'conversation',
      cwd: '/workspace',
      title: 'Owned Claude',
    });
    const events: unknown[] = [];
    await session.start(event => events.push(event));
    const runtime = test.runtimes[0];
    runtime?.event({
      type: 'assistant.stream',
      messageId: 'msg_1',
      parentToolUseId: null,
      event: { type: 'block_start', index: 0, block: { type: 'thinking', thinking: '' } },
    });
    runtime?.event({
      type: 'assistant.message',
      id: 'msg_1',
      parentToolUseId: null,
      error: null,
      blocks: [{ type: 'thinking', thinking: 'considering' }],
    });
    // Nothing streamed this one. Showing it as its own part is a cosmetic duplicate at worst;
    // dropping it onto the thinking block above would silently rewrite what the model said.
    runtime?.event({
      type: 'assistant.message',
      id: 'msg_1',
      parentToolUseId: null,
      error: null,
      blocks: [{ type: 'text', text: 'unstreamed answer' }],
    });

    const parts = partsById(events);
    expect(parts.get('msg_1:0')).toMatchObject({ type: 'thinking', text: 'considering' });
    expect(parts.get('msg_1:1')).toMatchObject({ type: 'text', text: 'unstreamed answer' });
  });

  it('normalizes streaming messages, tools, permissions, questions, and resume state', async () => {
    const test = fixture();
    const session = await test.instance.createSession({
      conversationId: 'conversation',
      cwd: '/workspace',
      title: 'Owned Claude',
    });
    const events: unknown[] = [];
    await session.start(event => events.push(event));
    const runtime = test.runtimes[0];
    runtime?.event({
      type: 'session.started',
      sessionId: runtime.sessionId,
      cwd: '/workspace',
      model: 'claude-test',
    });
    runtime?.event({
      type: 'assistant.stream',
      messageId: 'message-1',
      parentToolUseId: null,
      event: { type: 'block_start', index: 0, block: { type: 'text', text: '' } },
    });
    runtime?.event({
      type: 'assistant.stream',
      messageId: 'message-1',
      parentToolUseId: null,
      event: { type: 'block_delta', index: 0, delta: { type: 'text', text: 'Hello' } },
    });
    runtime?.event({
      type: 'assistant.message',
      id: 'message-1',
      parentToolUseId: null,
      error: null,
      blocks: [
        { type: 'text', text: 'Hello world' },
        { type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'pwd' } },
      ],
    });
    runtime?.event({ type: 'tool.result', toolUseId: 'tool-1', output: '/workspace', error: null });
    runtime?.event({
      type: 'interaction.opened',
      interaction: {
        id: 'permission-1',
        type: 'permission',
        toolName: 'Bash',
        toolUseId: 'tool-2',
        input: { command: 'pnpm test' },
        prompt: 'Run tests?',
        description: null,
        canAllowAlways: true,
      },
    });
    runtime?.event({
      type: 'interaction.opened',
      interaction: {
        id: 'question-1',
        type: 'question',
        toolUseId: 'tool-3',
        questions: [
          {
            header: 'Runner',
            prompt: 'Which runner?',
            options: [{ id: '0:0', label: 'Vitest', description: null }],
            multiple: false,
          },
        ],
      },
    });

    expect(events).toEqual(
      expect.arrayContaining([
        {
          type: 'resume.updated',
          cursor: { version: 1, value: { sessionId: runtime?.sessionId } },
        },
        expect.objectContaining({
          type: 'part.upserted',
          part: expect.objectContaining({ id: 'message-1:0', text: 'Hello world' }),
        }),
        expect.objectContaining({
          type: 'part.upserted',
          part: expect.objectContaining({
            id: 'message-1:1',
            type: 'tool',
            status: 'completed',
            output: '/workspace',
          }),
        }),
        expect.objectContaining({
          type: 'interaction.opened',
          interaction: expect.objectContaining({ id: 'permission-1', type: 'permission' }),
        }),
        expect.objectContaining({
          type: 'interaction.opened',
          interaction: expect.objectContaining({ id: 'question-1', type: 'question' }),
        }),
      ]),
    );

    await session.sendPrompt({
      conversationId: 'conversation',
      client_prompt_id: '00000000-0000-4000-8000-000000000002',
      text: 'Continue',
    });
    await session.answerInteraction('question-1', {
      type: 'question',
      answers: [['0:0']],
    });
    await session.interrupt();
    await session.stop('handoff');
    expect(runtime?.prompts).toEqual([
      { text: 'Continue', id: '00000000-0000-4000-8000-000000000002' },
    ]);
    expect(runtime?.answers).toEqual([
      { id: 'question-1', answer: { type: 'question', answers: [['0:0']] } },
    ]);
    expect(runtime?.interrupt).toHaveBeenCalledOnce();
    expect(runtime?.close).toHaveBeenCalledOnce();
  });

  it('keeps the reported usage on the conversation once a run has finished', async () => {
    const test = fixture();
    const session = await test.instance.createSession({
      conversationId: 'conversation',
      cwd: '/workspace',
      title: 'Owned Claude',
    });
    const events: unknown[] = [];
    await session.start(event => events.push(event));
    const runtime = test.runtimes[0];
    runtime?.event({
      type: 'session.started',
      sessionId: runtime.sessionId,
      cwd: '/workspace',
      model: 'claude-sonnet-4-5-20250929',
    });
    runtime?.event({
      type: 'result',
      success: true,
      errors: [],
      usage: { input: 1000, output: 200, cacheRead: 5000, cacheWrite: 100, costUsd: 0.42 },
    });
    // Anything that upserts the conversation again — a resumed session, a status change carrying
    // the whole record — used to hand back `tokens: null` and blank the gauge mid-conversation.
    runtime?.event({
      type: 'session.started',
      sessionId: runtime.sessionId,
      cwd: '/workspace',
      model: 'claude-sonnet-4-5-20250929',
    });

    const tokens = {
      input: 1000,
      output: 200,
      cache_read: 5000,
      cache_write: 100,
      context_used: 6100,
      context_limit: 200_000,
      cost_usd: 0.42,
    };
    const upserts = conversationUpserts(events);
    expect(upserts.at(-2)).toMatchObject({ id: 'conversation', tokens });
    expect(upserts.at(-1)).toMatchObject({ id: 'conversation', tokens });
  });
});

describe('contextLimitForModel', () => {
  it('sizes the window for the families whose window is known', () => {
    expect(contextLimitForModel('claude-sonnet-4-5-20250929')).toBe(200_000);
    expect(contextLimitForModel('claude-opus-4-5-20251101')).toBe(200_000);
    expect(contextLimitForModel('claude-haiku-4-5-20251001')).toBe(200_000);
    expect(contextLimitForModel('claude-opus-5[1m]')).toBe(1_000_000);
  });

  it('offers no window for a model it does not recognise', () => {
    expect(contextLimitForModel(null)).toBeNull();
    expect(contextLimitForModel('')).toBeNull();
    expect(contextLimitForModel('gpt-5-codex')).toBeNull();
    expect(contextLimitForModel('some-future-model')).toBeNull();
  });
});

function conversationUpserts(events: unknown[]): Array<Record<string, unknown>> {
  const upserts: Array<Record<string, unknown>> = [];
  for (const event of events) {
    const value = event as { type: string; conversation?: Record<string, unknown> };
    if (value.type === 'conversation.upserted' && value.conversation) {
      upserts.push(value.conversation);
    }
  }
  return upserts;
}

function partsById(events: unknown[]): Map<string, Record<string, unknown> & { type: string }> {
  const parts = new Map<string, Record<string, unknown> & { type: string }>();
  for (const event of events) {
    const value = event as { type: string; part?: { id: string; type: string } };
    if (value.type === 'part.upserted' && value.part) {
      parts.set(value.part.id, value.part as never);
    }
  }
  return parts;
}
