import type {
  ChatFrame,
  Conversation,
  ConversationControl,
  PermissionPart,
  QuestionPart,
} from '@crook/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AdapterEmitter,
  AgentSource,
  PermissionAnswer,
  PromptCommit,
  PromptInput,
  QuestionAnswer,
} from '../adapters/types';
import { PromptDeliveryError } from '../adapters/types';
import { CrookDatabase } from '../storage/database';
import {
  ChatRegistry,
  type ChatRegistryError,
  type ControlTransferResult,
  type ConversationControlService,
} from './registry';
import { ChatStore } from './store';

class FakeSource implements AgentSource {
  readonly sourceId: string;
  readonly emit: AdapterEmitter;
  readonly start = vi.fn(async () => {});
  readonly stop = vi.fn(async () => {});
  readonly hydrate = vi.fn(async (_id: string) => {});
  readonly setObserved = vi.fn((_id: string, _observed: boolean) => {});
  readonly sendPrompt = vi.fn(
    async (_id: string, _input: PromptInput): Promise<undefined | PromptCommit> => undefined,
  );
  readonly answerPermission = vi.fn(
    async (_id: string, _permissionId: string, _answer: PermissionAnswer) => {},
  );
  readonly answerQuestion = vi.fn(
    async (_id: string, _questionId: string, _answer: QuestionAnswer) => {},
  );
  readonly interrupt = vi.fn(async (_id: string) => {});
  readonly rename = vi.fn(async (_id: string, _title: string) => {});
  readonly closeConversation = vi.fn(async (_id: string) => {});

  constructor(sourceId: string, emit: AdapterEmitter) {
    this.sourceId = sourceId;
    this.emit = emit;
  }

  conversations(): Conversation[] {
    return [];
  }
}

class FakeControlService implements ConversationControlService {
  readonly transfer = vi.fn(
    async (_id: string, _target: 'herdr' | 'crook'): Promise<ControlTransferResult> => {
      if (this.current) return { ok: true, control: structuredClone(this.current) };
      return { ok: false, code: 'recovery_required', message: 'ownership record missing' };
    },
  );

  constructor(public current: ConversationControl | null) {}

  control(): ConversationControl | null {
    return this.current ? structuredClone(this.current) : null;
  }
}

async function controlledRegistry(control: ConversationControl | null, store = new ChatStore()) {
  const service = new FakeControlService(control);
  const registry = new ChatRegistry(store, service);
  const source = new FakeSource('controlled', registry.emitterFor('controlled'));
  await registry.registerSource(source);
  source.emit.conversation(conversation('root'));
  return { store, service, registry, source };
}

function conversation(
  id: string,
  parentId: string | null = null,
  rootId = id,
  depth = 0,
  features: Conversation['features'] = ['prompt.text', 'interrupt', 'rename', 'close', 'subagents'],
) {
  return {
    id,
    parent_id: parentId,
    root_id: rootId,
    depth,
    presentation: { label: 'Fake', icon: null },
    title: id,
    subtitle: null,
    agent: null,
    cwd: '/workspace',
    status: 'idle' as const,
    attention: null,
    model: null,
    tokens: null,
    features,
  };
}

function textPart(id: string, conversationId = 'root') {
  return {
    id,
    conversation_id: conversationId,
    message_id: null,
    role: 'assistant' as const,
    streaming: false,
    type: 'text' as const,
    text: id,
    format: 'plain' as const,
    language: null,
  };
}

function questionPart(): Omit<QuestionPart, 'seq' | 'created_at' | 'updated_at'> {
  return {
    id: 'question-part',
    conversation_id: 'root',
    message_id: null,
    role: 'assistant',
    streaming: false,
    type: 'question',
    question_id: 'native-question',
    questions: [
      {
        header: 'Options',
        prompt: 'Select values',
        options: [
          { id: 'one', label: 'One' },
          { id: 'two', label: 'Two' },
        ],
        multiple: true,
        custom: false,
      },
      {
        header: 'Explanation',
        prompt: 'Explain the choice',
        options: [],
        multiple: false,
        custom: true,
      },
    ],
    state: 'pending',
    answers: null,
  };
}

describe('ChatRegistry', () => {
  let store: ChatStore;
  let registry: ChatRegistry;
  let source: FakeSource;

  beforeEach(async () => {
    store = new ChatStore();
    registry = new ChatRegistry(store);
    source = new FakeSource('fake', registry.emitterFor('fake'));
    await registry.registerSource(source);
    source.emit.conversation(conversation('root'));
  });

  it('routes actions through a private source and synthesizes one accepted user part', async () => {
    const echoPartId = await registry.prompt('root', { text: 'Hello' });
    await registry.interrupt('root');
    await registry.rename('root', 'Renamed');

    expect(source.sendPrompt).toHaveBeenCalledWith(
      'root',
      expect.objectContaining({ text: 'Hello', client_prompt_id: expect.any(String) }),
    );
    expect(source.interrupt).toHaveBeenCalledWith('root');
    expect(source.rename).toHaveBeenCalledWith('root', 'Renamed');
    expect(store.getPart('root', echoPartId)).toMatchObject({
      role: 'user',
      type: 'text',
      text: 'Hello',
    });
    expect(store.snapshot('root')?.parts.filter(part => part.role === 'user')).toHaveLength(1);
    expect(store.get('root')?.title).toBe('Renamed');
  });

  it('persists a prompt before delivery and deduplicates repeated client IDs', async () => {
    source.sendPrompt.mockImplementation(async () => {
      expect(store.getPart('root', 'missing')).toBeNull();
      const command = store.promptCommand('root', '00000000-0000-4000-8000-000000000001');
      expect(command?.state).toBe('submitting');
      expect(store.getPart('root', command?.echo_part_id ?? '')).toMatchObject({ text: 'Once' });
      return undefined;
    });
    const input = {
      client_prompt_id: '00000000-0000-4000-8000-000000000001',
      text: 'Once',
    };

    const first = await registry.prompt('root', input);
    const second = await registry.prompt('root', input);

    expect(second).toBe(first);
    expect(source.sendPrompt).toHaveBeenCalledTimes(1);
    expect(source.sendPrompt).toHaveBeenCalledWith('root', input);
    expect(store.promptCommand('root', input.client_prompt_id)?.state).toBe('accepted');
    await expect(
      registry.prompt('root', { ...input, text: 'Different content' }),
    ).rejects.toMatchObject({ code: 'conflict', status: 409 });
  });

  it('marks a prompt failed when a source proves it was not delivered', async () => {
    const clientPromptId = '00000000-0000-4000-8000-000000000002';
    source.sendPrompt.mockRejectedValue(new PromptDeliveryError('runtime unavailable', 'not_sent'));

    await expect(
      registry.prompt('root', { client_prompt_id: clientPromptId, text: 'Not sent' }),
    ).rejects.toThrow('runtime unavailable');

    expect(store.promptCommand('root', clientPromptId)).toMatchObject({
      state: 'failed',
      last_error: 'runtime unavailable',
    });
  });

  it('keeps an accepted prompt authoritative when local finalization fails', async () => {
    const clientPromptId = '00000000-0000-4000-8000-000000000003';
    source.sendPrompt.mockResolvedValue(() => {
      throw new Error('local cleanup failed');
    });

    await expect(
      registry.prompt('root', { client_prompt_id: clientPromptId, text: 'Delivered' }),
    ).resolves.toMatch(/^p_/);
    expect(store.promptCommand('root', clientPromptId)?.state).toBe('accepted');
  });

  it('retains a source whose shutdown fails so cleanup can be retried', async () => {
    source.stop.mockRejectedValueOnce(new Error('still running'));

    await expect(registry.closeAll()).rejects.toThrow('failed to stop');
    source.stop.mockResolvedValueOnce(undefined);
    await expect(registry.closeAll()).resolves.toBeUndefined();
    expect(source.stop).toHaveBeenCalledTimes(2);
  });

  it('rejects unavailable features with the public unsupported error', async () => {
    source.emit.conversation(conversation('limited', null, 'limited', 0, []));

    await expect(registry.interrupt('limited')).rejects.toMatchObject({
      status: 409,
      code: 'unsupported',
      feature: 'interrupt',
    } satisfies Partial<ChatRegistryError>);
  });

  it('routes only an option offered by a pending permission without resolving it', async () => {
    const permission: Omit<PermissionPart, 'seq' | 'created_at' | 'updated_at'> = {
      id: 'permission-part',
      conversation_id: 'root',
      message_id: null,
      role: 'assistant',
      streaming: false,
      type: 'permission',
      permission_id: 'native-permission',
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
    source.emit.parts('root', [permission]);

    await registry.answerPermission('root', 'native-permission', { response: 'allow_once' });
    expect(source.answerPermission).toHaveBeenCalledOnce();
    expect(store.snapshot('root')?.pending_permissions).toHaveLength(1);
    await expect(
      registry.answerPermission('root', 'native-permission', { response: 'deny' }),
    ).rejects.toMatchObject({ code: 'invalid' });
    await expect(
      registry.answerPermission('root', 'native-permission', {
        response: 'allow_once',
        choice_id: 'unavailable',
      }),
    ).rejects.toMatchObject({ code: 'invalid' });
  });

  it('routes complete multi-question answers without resolving provider state locally', async () => {
    source.emit.parts('root', [questionPart()]);

    await registry.answerQuestion('root', 'native-question', {
      answers: [['one', 'two'], ['Custom explanation']],
    });

    expect(source.answerQuestion).toHaveBeenCalledWith('root', 'native-question', {
      answers: [['one', 'two'], ['Custom explanation']],
    });
    expect(store.snapshot('root')?.parts.find(part => part.type === 'question')).toMatchObject({
      state: 'pending',
      answers: null,
    });
    await expect(
      registry.answerQuestion('root', 'native-question', { answers: [['one']] }),
    ).rejects.toMatchObject({ code: 'invalid' });
    await expect(
      registry.answerQuestion('root', 'native-question', {
        answers: [['unavailable'], ['Custom explanation']],
      }),
    ).rejects.toMatchObject({ code: 'invalid' });
  });

  it.each([
    ['prompt', (value: ChatRegistry) => value.prompt('root', { text: 'blocked' })],
    [
      'permission',
      (value: ChatRegistry) =>
        value.answerPermission('root', 'missing', { response: 'allow_once' }),
    ],
    [
      'question',
      (value: ChatRegistry) => value.answerQuestion('root', 'missing', { answers: [['answer']] }),
    ],
    ['rename', (value: ChatRegistry) => value.rename('root', 'blocked')],
  ])('centrally rejects %s while Herdr owns control', async (_name, mutate) => {
    const controlled = await controlledRegistry({
      owner: 'herdr',
      state: 'active',
      target: null,
      available_targets: ['crook'],
    });

    await expect(mutate(controlled.registry)).rejects.toMatchObject({
      code: 'read_only',
      status: 409,
    });
    expect(controlled.source.stop).not.toHaveBeenCalled();
  });

  it('interrupts a root Herdr owns, because stopping a turn is not a claim on it', async () => {
    const controlled = await controlledRegistry({
      owner: 'herdr',
      state: 'active',
      target: null,
      available_targets: ['crook'],
    });

    await expect(controlled.registry.interrupt('root')).resolves.toBeUndefined();
    expect(controlled.source.interrupt).toHaveBeenCalledWith('root');
  });

  it.each([
    ['transferring', 'busy'],
    ['recovery_required', 'recovery_required'],
  ] as const)('still refuses to interrupt in the %s control state', async (state, code) => {
    const controlled = await controlledRegistry({
      owner: 'herdr',
      state,
      target: state === 'transferring' ? 'crook' : null,
      available_targets: [],
    });

    await expect(controlled.registry.interrupt('root')).rejects.toMatchObject({
      code,
      status: 409,
    });
    expect(controlled.source.interrupt).not.toHaveBeenCalled();
  });

  it.each([
    ['herdr', 'active'],
    ['crook', 'recovery_required'],
    ['crook', 'transferring'],
  ] as const)('closes a root owned by %s in the %s control state', async (owner, state) => {
    const controlled = await controlledRegistry({
      owner,
      state,
      target: null,
      available_targets: [],
    });

    await expect(controlled.registry.close('root')).resolves.toBeUndefined();
    expect(controlled.source.stop).toHaveBeenCalledWith('user');
    expect(controlled.store.get('root')).toBeNull();
  });

  it.each([
    ['transferring', 'busy'],
    ['recovery_required', 'recovery_required'],
  ] as const)('fails mutations in the %s control state', async (state, code) => {
    const controlled = await controlledRegistry({
      owner: 'crook',
      state,
      target: state === 'transferring' ? 'herdr' : null,
      available_targets: [],
    });

    await expect(controlled.registry.prompt('root', { text: 'blocked' })).rejects.toMatchObject({
      code,
      status: 409,
    });
  });

  it('persists projected control and invokes the control service as the sole Herdr mutation', async () => {
    const controlled = await controlledRegistry({
      owner: 'herdr',
      state: 'active',
      target: null,
      available_targets: ['crook'],
    });
    controlled.service.transfer.mockImplementation(async (_id, target) => {
      controlled.service.current = {
        owner: target,
        state: 'active',
        target: null,
        available_targets: ['herdr'],
      };
      return { ok: true, control: controlled.service.current };
    });

    await controlled.registry.transferControl('root', 'crook');

    expect(controlled.service.transfer).toHaveBeenCalledExactlyOnceWith('root', 'crook');
    expect(controlled.source.sendPrompt).not.toHaveBeenCalled();
    expect(controlled.store.get('root')).toMatchObject({
      control: { owner: 'crook', state: 'active', target: null },
      features: expect.arrayContaining(['control.transfer']),
    });
    await expect(controlled.registry.prompt('root', { text: 'now writable' })).resolves.toMatch(
      /^p_/,
    );
  });

  it('writes projected control into the durable conversation payload', async () => {
    const database = new CrookDatabase(':memory:');
    const controlled = await controlledRegistry(
      {
        owner: 'herdr',
        state: 'active',
        target: null,
        available_targets: ['crook'],
      },
      new ChatStore({ database }),
    );

    const row = database.handle
      .prepare('SELECT payload FROM conversations WHERE conversation_id = ?')
      .get('root') as { payload: string };
    expect(JSON.parse(row.payload)).toMatchObject({
      control: {
        owner: 'herdr',
        state: 'active',
        target: null,
        available_targets: ['crook'],
      },
    });
    database.close();
    await controlled.registry.closeAll();
  });

  it('restores authoritative control after a transfer service exception', async () => {
    const controlled = await controlledRegistry({
      owner: 'herdr',
      state: 'active',
      target: null,
      available_targets: ['crook'],
    });
    controlled.service.transfer.mockRejectedValue(new Error('coordinator unavailable'));

    await expect(controlled.registry.transferControl('root', 'crook')).rejects.toThrow(
      'coordinator unavailable',
    );
    expect(controlled.store.get('root')?.control).toEqual(controlled.service.current);
  });

  it.each(['busy', 'conflict', 'recovery_required'] as const)(
    'publishes the control service %s error',
    async code => {
      const controlled = await controlledRegistry({
        owner: 'herdr',
        state: 'active',
        target: null,
        available_targets: ['crook'],
      });
      controlled.service.transfer.mockResolvedValue({
        ok: false,
        code,
        message: `transfer ${code}`,
        control: controlled.service.current ?? undefined,
      });

      await expect(controlled.registry.transferControl('root', 'crook')).rejects.toMatchObject({
        code,
        status: 409,
      });
      expect(controlled.store.get('root')?.control).toEqual(controlled.service.current);
    },
  );

  it('fails closed when the configured control service has no ownership record', async () => {
    const controlled = await controlledRegistry(null);

    expect(controlled.store.get('root')?.control).toMatchObject({
      state: 'recovery_required',
    });
    await expect(controlled.registry.interrupt('root')).rejects.toMatchObject({
      code: 'recovery_required',
    });
  });

  it('continues atomically from snapshot cursors with only latest retained state', () => {
    source.emit.parts('root', [textPart('part')]);
    const cursor = store.snapshot('root')?.cursor ?? 0;
    source.emit.parts('root', [{ ...textPart('part'), text: 'latest' }]);
    const frames: ChatFrame[] = [];
    const socket = {};
    registry.attachSocket(socket, frame => frames.push(frame));
    frames.length = 0;

    registry.handleClientFrame(socket, {
      type: 'chat.subscribe',
      request_id: 'request',
      epoch: 'memory',
      root_id: 'root',
      cursors: { root: cursor },
    });

    expect(frames).toEqual([
      {
        type: 'gateway.chat.parts',
        conversation_id: 'root',
        cursor: cursor + 1,
        parts: [expect.objectContaining({ id: 'part', text: 'latest' })],
      },
      {
        type: 'gateway.chat.synced',
        request_id: 'request',
        root_id: 'root',
        epoch: 'memory',
        cursors: { root: cursor + 1 },
      },
    ]);
  });

  it('requests reset when a cursor predates retained parts', () => {
    store = new ChatStore({ partWindow: 1 });
    registry = new ChatRegistry(store);
    source = new FakeSource('retained', registry.emitterFor('retained'));
    return registry.registerSource(source).then(() => {
      source.emit.conversation(conversation('retained-root'));
      source.emit.parts('retained-root', [
        textPart('one', 'retained-root'),
        textPart('two', 'retained-root'),
      ]);
      const frames: ChatFrame[] = [];
      const socket = {};
      registry.attachSocket(socket, frame => frames.push(frame));
      frames.length = 0;

      registry.handleClientFrame(socket, {
        type: 'chat.subscribe',
        request_id: 'request',
        epoch: 'memory',
        root_id: 'retained-root',
        cursors: { 'retained-root': 0 },
      });
      expect(frames).toEqual([{ type: 'gateway.chat.reset', conversation_id: 'retained-root' }]);
    });
  });

  it('resets a root when a snapshotted child disappears before subscribe', () => {
    source.emit.conversation(conversation('child', 'root', 'root', 1));
    const cursors = Object.fromEntries(
      (store.treeSnapshot('root')?.nodes ?? []).map(node => [node.conversation.id, node.cursor]),
    );
    source.emit.removed('child', 'gone');
    const frames: ChatFrame[] = [];
    const socket = {};
    registry.attachSocket(socket, frame => frames.push(frame));
    frames.length = 0;

    registry.handleClientFrame(socket, {
      type: 'chat.subscribe',
      request_id: 'request',
      epoch: 'memory',
      root_id: 'root',
      cursors,
    });

    expect(frames).toEqual([{ type: 'gateway.chat.reset', conversation_id: 'root' }]);
  });

  it('rejects cursors from a different gateway epoch before observation starts', () => {
    const frames: ChatFrame[] = [];
    const socket = {};
    registry.attachSocket(socket, frame => frames.push(frame));
    frames.length = 0;

    registry.handleClientFrame(socket, {
      type: 'chat.subscribe',
      request_id: 'stale-request',
      epoch: 'previous-gateway',
      root_id: 'root',
      cursors: { root: store.snapshot('root')?.cursor ?? 0 },
    });

    expect(frames).toEqual([{ type: 'gateway.chat.reset', conversation_id: 'root' }]);
    expect(registry.observationCount('root')).toBe(0);
  });

  it('notifies a source only on first observation and final socket cleanup', () => {
    const socketA = {};
    const socketB = {};
    registry.attachSocket(socketA, vi.fn());
    registry.attachSocket(socketB, vi.fn());
    registry.handleClientFrame(socketA, {
      type: 'chat.subscribe',
      request_id: 'request-a',
      epoch: 'memory',
      root_id: 'root',
      cursors: {},
    });
    registry.handleClientFrame(socketB, {
      type: 'chat.subscribe',
      request_id: 'request-b',
      epoch: 'memory',
      root_id: 'root',
      cursors: {},
    });

    expect(source.setObserved).toHaveBeenCalledTimes(1);
    expect(source.setObserved).toHaveBeenLastCalledWith('root', true);
    expect(registry.observationCount('root')).toBe(2);
    registry.detachSocket(socketA);
    expect(source.setObserved).toHaveBeenCalledTimes(1);
    registry.detachSocket(socketB);
    expect(source.setObserved).toHaveBeenLastCalledWith('root', false);
    expect(registry.observationCount('root')).toBe(0);
  });

  it('finishes continuation before observation can synchronously emit new state', () => {
    const cursor = store.snapshot('root')?.cursor ?? 0;
    source.setObserved.mockImplementation((id, observed) => {
      if (id === 'root' && observed) source.emit.parts('root', [textPart('captured')]);
    });
    const frames: ChatFrame[] = [];
    const socket = {};
    registry.attachSocket(socket, frame => frames.push(frame));
    frames.length = 0;

    registry.handleClientFrame(socket, {
      type: 'chat.subscribe',
      request_id: 'request',
      epoch: 'memory',
      root_id: 'root',
      cursors: { root: cursor },
    });

    expect(frames).toEqual([
      {
        type: 'gateway.chat.synced',
        request_id: 'request',
        root_id: 'root',
        epoch: 'memory',
        cursors: { root: cursor },
      },
      expect.objectContaining({
        type: 'gateway.chat.parts',
        conversation_id: 'root',
        parts: [expect.objectContaining({ id: 'captured' })],
      }),
    ]);
  });

  it('automatically observes children added below a subscribed root', () => {
    const socket = {};
    registry.attachSocket(socket, vi.fn());
    registry.handleClientFrame(socket, {
      type: 'chat.subscribe',
      request_id: 'request',
      epoch: 'memory',
      root_id: 'root',
      cursors: {},
    });
    source.setObserved.mockClear();

    source.emit.conversation(conversation('child', 'root', 'root', 1));

    expect(source.setObserved).toHaveBeenCalledExactlyOnceWith('child', true);
    expect(registry.observationCount('child')).toBe(1);
  });

  it('rolls back conversations emitted by a source that fails to start', async () => {
    const failedRegistry = new ChatRegistry();
    const failed = new FakeSource('failed', failedRegistry.emitterFor('failed'));
    failed.start.mockImplementation(async () => {
      failed.emit.conversation(conversation('orphan'));
      throw new Error('start failed');
    });

    await expect(failedRegistry.registerSource(failed)).rejects.toThrow('start failed');
    expect(failedRegistry.list()).toEqual([]);
    expect(failed.stop).toHaveBeenCalledWith('shutdown');
  });

  it('does not replace a valid source when a promoting source fails to start', async () => {
    const failed = new FakeSource('failed-promotion', registry.emitterFor('failed-promotion'));
    failed.start.mockImplementation(async () => {
      failed.emit.conversation({ ...conversation('root'), title: 'uncommitted promotion' });
      throw new Error('promotion failed');
    });

    await expect(registry.registerSource(failed)).rejects.toThrow('promotion failed');

    expect(store.get('root')?.title).toBe('root');
    expect(source.stop).not.toHaveBeenCalled();
    await registry.prompt('root', { text: 'old source remains' });
    expect(source.sendPrompt).toHaveBeenCalledWith(
      'root',
      expect.objectContaining({ text: 'old source remains' }),
    );
  });

  it('rolls back all buffered startup events when replay validation fails', async () => {
    const failed = new FakeSource('invalid-promotion', registry.emitterFor('invalid-promotion'));
    failed.start.mockImplementation(async () => {
      failed.emit.conversation({ ...conversation('root'), title: 'temporary owner' });
      failed.emit.parts('root', [
        { ...textPart('invalid'), adapter: 'private' } as unknown as Parameters<
          AdapterEmitter['parts']
        >[1][number],
      ]);
    });

    await expect(registry.registerSource(failed)).rejects.toThrow();

    expect(store.get('root')?.title).toBe('root');
    expect(store.snapshot('root')?.parts).toEqual([]);
    expect(source.stop).not.toHaveBeenCalled();
    await registry.prompt('root', { text: 'still owned' });
    expect(source.sendPrompt).toHaveBeenCalledWith(
      'root',
      expect.objectContaining({ text: 'still owned' }),
    );
  });

  it('does not retire subtree sources when buffered removal rolls back', async () => {
    const child = new FakeSource('child-source', registry.emitterFor('child-source'));
    await registry.registerSource(child);
    child.emit.conversation(conversation('child', 'root', 'root', 1));
    const failed = new FakeSource('failed-removal', registry.emitterFor('failed-removal'));
    failed.start.mockImplementation(async () => {
      failed.emit.conversation(conversation('root'));
      failed.emit.removed('root', 'gone');
      failed.emit.conversation(conversation('invalid-child', 'missing', 'root', 1));
    });

    await expect(registry.registerSource(failed)).rejects.toThrow();

    expect(store.treeSnapshot('root')?.nodes.map(node => node.conversation.id)).toEqual([
      'root',
      'child',
    ]);
    expect(source.stop).not.toHaveBeenCalled();
    expect(child.stop).not.toHaveBeenCalled();
  });

  it('isolates a failed socket sink from store and source ownership', async () => {
    const socket = {};
    let sends = 0;
    registry.attachSocket(socket, () => {
      sends += 1;
      if (sends > 2) throw new Error('socket closed');
    });

    source.emit.conversation({ ...conversation('root'), status: 'working' });

    await expect(registry.prompt('root', { text: 'still routed' })).resolves.toMatch(/^p_/);
    expect(source.sendPrompt).toHaveBeenCalledWith(
      'root',
      expect.objectContaining({ text: 'still routed' }),
    );
  });

  it('preserves concurrent source updates while applying a rename', async () => {
    source.rename.mockImplementation(async () => {
      source.emit.conversation({ ...conversation('root'), status: 'working' });
    });

    await registry.rename('root', 'New title');

    expect(store.get('root')).toMatchObject({ title: 'New title', status: 'working' });
  });

  it('hydrates children discovered from another source before returning the tree', async () => {
    const child = new FakeSource('child-source', registry.emitterFor('child-source'));
    await registry.registerSource(child);
    source.hydrate.mockImplementation(async id => {
      if (id === 'root') child.emit.conversation(conversation('child', 'root', 'root', 1));
    });

    const snapshot = await registry.hydrate('root');

    expect(snapshot.nodes.map(node => node.conversation.id)).toEqual(['root', 'child']);
    expect(child.hydrate).toHaveBeenCalledExactlyOnceWith('child');
  });

  it('retires descendant sources when their root is closed', async () => {
    const child = new FakeSource('child-source', registry.emitterFor('child-source'));
    await registry.registerSource(child);
    child.emit.conversation(conversation('child', 'root', 'root', 1));

    await registry.close('root');

    expect(source.stop).toHaveBeenCalledWith('user');
    expect(child.stop).toHaveBeenCalledWith('user');
    expect(registry.list()).toEqual([]);
  });

  it('does not revive a removed root subscription when its ID is reconstructed', async () => {
    const socket = {};
    registry.attachSocket(socket, vi.fn());
    registry.handleClientFrame(socket, {
      type: 'chat.subscribe',
      request_id: 'request',
      epoch: 'memory',
      root_id: 'root',
      cursors: {},
    });
    source.emit.removed('root', 'gone');

    const replacement = new FakeSource('replacement', registry.emitterFor('replacement'));
    await registry.registerSource(replacement);
    replacement.emit.conversation(conversation('root'));

    expect(registry.observationCount('root')).toBe(0);
    expect(replacement.setObserved).not.toHaveBeenCalled();
  });

  it('publishes opaque profiles and creates a root through a launch registration', async () => {
    const launchRegistry = new ChatRegistry();
    launchRegistry.registerLaunchProfile({
      profile: { id: 'opaque-profile', label: 'Test agent', icon: null },
      launch: (_input, context) => {
        const launched = new FakeSource(context.sourceId, context.emit);
        launched.start.mockImplementation(async () => {
          launched.emit.conversation(conversation('launched-root'));
        });
        return launched;
      },
    });

    expect(launchRegistry.listProfiles()).toEqual([
      { id: 'opaque-profile', label: 'Test agent', icon: null },
    ]);
    await expect(
      launchRegistry.launch('opaque-profile', { cwd: '/workspace' }),
    ).resolves.toMatchObject({ id: 'launched-root' });
  });
});
