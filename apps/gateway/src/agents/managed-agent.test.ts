import type { Conversation, PermissionPart, RequestParamsMap, ResultFor } from '@crook/shared';
import { describe, expect, it, vi } from 'vitest';
import { ChatRegistry } from '../chat/registry.ts';
import { ChatStore } from '../chat/store.ts';
import { ManagedAgentSource } from './managed-agent.ts';
import { FakeHerdrTransferClient } from './ownership/fake-herdr.ts';
import type { HerdrObserverClient, HerdrObserverMethod } from './ownership/herdr-clients.ts';
import { type HerdrObservation, HerdrObserver } from './ownership/herdr-observer.ts';
import { createDefaultAgentRuntimeRegistry } from './registry.ts';
import { FakeAgentDriver, FakeAgentSession } from './testing/fake-provider.ts';
import type { StopReason } from './types.ts';

describe('ManagedAgentSource', () => {
  it('hydrates a Herdr-owned projection without requiring a provider session', async () => {
    const store = new ChatStore();
    const registry = new ChatRegistry(store);
    const source = new ManagedAgentSource({
      sourceId: 'managed',
      provider: 'claude',
      conversation: conversation(),
      emit: registry.emitterFor('managed'),
    });

    await registry.registerSource(source);

    await expect(registry.hydrate('conversation')).resolves.toMatchObject({
      root_id: 'conversation',
    });

    source.projectHerdrObservation({
      paneId: 'pane-1',
      terminalId: 'terminal-1',
      provider: 'claude',
      label: 'Claude',
      title: 'Observed session',
      cwd: '/workspace',
      status: 'idle',
      preview: '$ claude\nWaiting for input',
      previewRevision: 1,
      previewTruncated: false,
      nativeSessionId: 'native-1',
      transferable: true,
      launchPending: false,
    });

    expect(store.get('conversation')?.terminal_preview).toBe('$ claude\nWaiting for input');
    expect(store.snapshot('conversation')?.parts).toEqual([]);

    // Reconciliation re-asserts Herdr ownership on every pass. Clearing the scrape there blanked
    // an open chat to "no conversation" until some later pane event repainted it.
    source.setControlMode('herdr');
    expect(store.get('conversation')?.terminal_preview).toBe('$ claude\nWaiting for input');

    // Taking control does drop it: a Crook-owned chat renders the transcript instead.
    source.setControlMode('crook');
    expect(store.get('conversation')?.terminal_preview).toBeNull();
  });

  it('drops the Crook transcript when the pane goes back to Herdr', async () => {
    const store = new ChatStore();
    const registry = new ChatRegistry(store);
    const session = new FakeAgentSession('native');
    const source = new ManagedAgentSource({
      sourceId: 'managed',
      provider: 'claude',
      conversation: conversation(),
      emit: registry.emitterFor('managed'),
      session,
    });
    await registry.registerSource(source);
    source.setControlMode('crook');
    session.emit({ type: 'part.upserted', part: textPart('projected', 'crook turn', false) });
    await source.settled();
    expect(store.snapshot('conversation')?.parts.map(part => part.id)).toEqual(['projected']);

    // Herdr owns the pane again, so the scrape is the transcript. A formatted transcript left
    // stacked above it — with a "load earlier" button paging a session nobody drives — is a state
    // the chat must never be in.
    source.setControlMode('herdr');
    await source.settled();

    expect(store.snapshot('conversation')?.parts).toEqual([]);
    expect(store.get('conversation')?.history_remaining).toBe(0);
  });

  it('offers to continue an interrupted turn until a prompt picks it back up', async () => {
    const store = new ChatStore();
    const registry = new ChatRegistry(store);
    const session = new FakeAgentSession('native');
    const source = new ManagedAgentSource({
      sourceId: 'managed',
      provider: 'claude',
      conversation: conversation(),
      emit: registry.emitterFor('managed'),
      session,
    });
    await registry.registerSource(source);
    source.setControlMode('crook');
    source.noteInterruptedTurn();
    await source.settled();
    expect(store.get('conversation')?.interrupted_turn).toBe(true);

    // Providers rebuild the whole conversation on `session.started`, which knows nothing about a
    // prompt cancelled before Crook ever held the session.
    session.emit({ type: 'conversation.upserted', conversation: conversationUpsert() });
    await source.settled();
    expect(store.get('conversation')?.interrupted_turn).toBe(true);

    await registry.prompt('conversation', {
      client_prompt_id: '00000000-0000-4000-8000-000000000001',
      text: 'Continue.',
    });
    await source.settled();
    expect(store.get('conversation')?.interrupted_turn).toBe(false);
  });

  it('offers to attach a pane without taking anything away from a Crook-owned session', async () => {
    const store = new ChatStore();
    const registry = new ChatRegistry(store);
    const session = new FakeAgentSession('native');
    const source = new ManagedAgentSource({
      sourceId: 'managed',
      provider: 'claude',
      conversation: conversation(),
      emit: registry.emitterFor('managed'),
      session,
      crookFeatures: ['prompt.text', 'interrupt'],
    });
    await registry.registerSource(source);
    source.setControlMode('crook');
    await source.settled();
    expect(store.get('conversation')?.features).not.toContain('control.attach_pane');

    // Losing the pane is not losing the agent: the runtime is untouched, so every capability
    // survives and the conversation simply gains somewhere to get a terminal back.
    source.setPaneAttached(false);
    await source.settled();
    const detached = store.get('conversation');
    expect(detached?.features).toContain('control.attach_pane');
    expect(detached?.features).toEqual(expect.arrayContaining(['prompt.text', 'interrupt']));
    expect(detached?.control?.state).toBe('active');

    // A provider rebuilding the conversation on `session.started` must not drop the offer.
    session.emit({ type: 'conversation.upserted', conversation: conversationUpsert() });
    await source.settled();
    expect(store.get('conversation')?.features).toContain('control.attach_pane');

    // And a fresh pane withdraws it again.
    source.setPaneAttached(true);
    await source.settled();
    expect(store.get('conversation')?.features).not.toContain('control.attach_pane');
  });

  it('stops an observed pane without taking control of it', async () => {
    const store = new ChatStore();
    const registry = new ChatRegistry(store);
    const interruptPane = vi.fn(async (_paneId: string, _provider: 'claude' | 'opencode') => {});
    const source = new ManagedAgentSource({
      sourceId: 'managed',
      provider: 'claude',
      conversation: conversation(),
      emit: registry.emitterFor('managed'),
      interruptPane,
    });
    await registry.registerSource(source);

    // Nothing to stop until a pane is actually being watched.
    source.setControlMode('herdr');
    await source.settled();
    expect(store.get('conversation')?.features).not.toContain('interrupt');

    await source.attachObserver(observerFor(source));
    source.projectHerdrObservation(observation({ status: 'working' }));
    await source.settled();
    expect(store.get('conversation')?.features).toContain('interrupt');

    await registry.interrupt('conversation');
    // The provider rides along because the key that interrupts a turn differs between them.
    expect(interruptPane).toHaveBeenCalledWith('pane-1', 'claude');
    // Stopping the pane is not a claim on it: the conversation is still Herdr's afterwards.
    expect(store.get('conversation')?.terminal_preview).not.toBeNull();
  });

  // Reconciliation asks `observesPane` before it attaches anything, so a source that claims a pane
  // it failed to start reading is a source nothing will ever retry — the conversation keeps
  // whatever answer it had, silently, for as long as the gateway runs.
  it('claims no pane when the observer fails to start', async () => {
    const store = new ChatStore();
    const registry = new ChatRegistry(store);
    const source = new ManagedAgentSource({
      sourceId: 'managed',
      provider: 'claude',
      conversation: conversation(),
      emit: registry.emitterFor('managed'),
    });
    await registry.registerSource(source);

    const failing = new HerdrObserver(
      {
        request: () => Promise.reject(new Error('pane read failed')),
        subscribe: () => Promise.reject(new Error('subscription refused')),
        onEvent: () => () => {},
      },
      { paneId: 'pane-1', provider: 'claude' },
    );

    await expect(source.attachObserver(failing)).rejects.toThrow('subscription refused');
    expect(source.observesPane('pane-1')).toBe(false);

    // Which is what lets the next pass succeed.
    await source.attachObserver(observerFor(source));
    expect(source.observesPane('pane-1')).toBe(true);
  });

  // Hydration turns the preview on, which reads the pane. A pane that cannot answer — one whose
  // agent has gone, or one the binding was pointed at wrongly — then made opening the chat fail
  // outright, in front of a transcript Crook was already holding.
  it('still hydrates when the observed pane has stopped answering', async () => {
    const store = new ChatStore();
    const registry = new ChatRegistry(store);
    const source = new ManagedAgentSource({
      sourceId: 'managed',
      provider: 'claude',
      conversation: conversation(),
      emit: registry.emitterFor('managed'),
    });
    await registry.registerSource(source);
    const herdr = new FakeHerdrTransferClient();
    let paneAnswers = true;
    const observer = new HerdrObserver(
      {
        request<TMethod extends HerdrObserverMethod>(
          method: TMethod,
          params: RequestParamsMap[TMethod],
        ): Promise<ResultFor<TMethod>> {
          if (!paneAnswers) return Promise.reject(new Error('agent target pane-1 not found'));
          return herdr.request(method, params) as Promise<ResultFor<TMethod>>;
        },
        async subscribe() {},
        onEvent: () => () => {},
      },
      { paneId: 'pane-1', provider: 'claude' },
    );
    await source.attachObserver(observer);

    paneAnswers = false;
    await expect(registry.hydrate('conversation')).resolves.toMatchObject({
      root_id: 'conversation',
    });
    observer.stop();
  });

  it('does not wait on a pane read to hydrate a chat whose scrape it already has', async () => {
    const store = new ChatStore();
    const registry = new ChatRegistry(store);
    const source = new ManagedAgentSource({
      sourceId: 'managed',
      provider: 'claude',
      conversation: conversation(),
      emit: registry.emitterFor('managed'),
    });
    const herdr = new FakeHerdrTransferClient();
    let reads = 0;
    const observer = new HerdrObserver(
      {
        request<TMethod extends HerdrObserverMethod>(
          method: TMethod,
          params: RequestParamsMap[TMethod],
        ): Promise<ResultFor<TMethod>> {
          if (method === 'pane.read') {
            reads += 1;
            // Herdr goes quiet after the first read. A chat that already has a scrape must open
            // anyway: the read it started is for the *next* screen, not for this one.
            if (reads > 1) return new Promise(() => {});
            return Promise.resolve({
              type: 'pane_read',
              read: {
                pane_id: 'pane-1',
                workspace_id: 'workspace-1',
                tab_id: 'tab-1',
                source: 'visible',
                format: 'text',
                text: 'visible terminal preview',
                revision: 1,
                truncated: false,
              },
            } as ResultFor<TMethod>);
          }
          return herdr.request(method, params) as Promise<ResultFor<TMethod>>;
        },
        async subscribe() {},
        onEvent: () => () => {},
      },
      {
        paneId: 'pane-1',
        provider: 'claude',
        minRefreshIntervalMs: 0,
        onObservation: observation => source.projectHerdrObservation(observation),
      },
    );

    await registry.registerSource(source);
    await source.attachObserver(observer);
    await registry.hydrate('conversation');

    const reopened = await registry.hydrate('conversation');

    expect(reopened.nodes[0]?.conversation.terminal_preview).toBe('visible terminal preview');
    expect(reads).toBeGreaterThan(1);
    observer.stop();
  });

  it('captures terminal preview during Herdr-owned HTTP hydration', async () => {
    const store = new ChatStore();
    const registry = new ChatRegistry(store);
    const source = new ManagedAgentSource({
      sourceId: 'managed',
      provider: 'claude',
      conversation: conversation(),
      emit: registry.emitterFor('managed'),
    });
    const herdr = new FakeHerdrTransferClient();
    const observerClient: HerdrObserverClient = {
      async request<TMethod extends HerdrObserverMethod>(
        method: TMethod,
        params: RequestParamsMap[TMethod],
      ): Promise<ResultFor<TMethod>> {
        if (method === 'pane.read') {
          return {
            type: 'pane_read',
            read: {
              pane_id: 'pane-1',
              workspace_id: 'workspace-1',
              tab_id: 'tab-1',
              source: 'visible',
              format: 'text',
              text: 'visible terminal preview',
              revision: 1,
              truncated: false,
            },
          } as ResultFor<TMethod>;
        }
        return herdr.request(method, params) as Promise<ResultFor<TMethod>>;
      },
      async subscribe() {},
      onEvent() {
        return () => {};
      },
    };
    const observer = new HerdrObserver(observerClient, {
      paneId: 'pane-1',
      provider: 'claude',
      onObservation: observation => source.projectHerdrObservation(observation),
    });

    await registry.registerSource(source);
    await source.attachObserver(observer);
    const hydrated = await registry.hydrate('conversation');

    expect(hydrated.nodes[0]?.conversation.terminal_preview).toBe('visible terminal preview');
    expect(store.snapshot('conversation')?.parts).toEqual([]);
    observer.stop();
  });

  it('switches provider sessions without replacing its public conversation', async () => {
    const store = new ChatStore();
    const registry = new ChatRegistry(store);
    const first = new FakeAgentSession('native-first', { version: 1, value: { offset: 1 } });
    const cursorWriter = { setProviderCursor: vi.fn() };
    const source = new ManagedAgentSource({
      sourceId: 'managed',
      provider: 'claude',
      conversation: conversation(),
      emit: registry.emitterFor('managed'),
      session: first,
      cursorWriter,
    });
    await registry.registerSource(source);

    first.emit({ type: 'status.changed', status: 'working' });
    first.emit({ type: 'part.upserted', part: textPart('stream', 'partial', true) });
    first.emit({ type: 'part.upserted', part: textPart('stream', 'partial', true) });
    first.emit({ type: 'part.upserted', part: textPart('stream', 'complete', false) });
    await source.settled();
    const cursorBeforeDuplicate = store.snapshot('conversation')?.cursor;
    first.emit({ type: 'part.upserted', part: textPart('stream', 'complete', false) });
    await source.settled();

    expect(store.get('conversation')).toMatchObject({ id: 'conversation', status: 'working' });
    expect(store.getPart('conversation', 'stream')).toMatchObject({
      text: 'complete',
      streaming: false,
    });
    expect(store.snapshot('conversation')?.cursor).toBe(cursorBeforeDuplicate);
    expect(cursorWriter.setProviderCursor).toHaveBeenCalledWith('conversation', 'claude', 1, {
      offset: 1,
    });

    const second = new FakeAgentSession('native-second', { version: 2, value: { offset: 9 } });
    await source.activateSession(second);
    first.emit({ type: 'status.changed', status: 'error' });
    second.emit({ type: 'status.changed', status: 'idle' });
    await source.settled();
    await registry.prompt('conversation', {
      client_prompt_id: '00000000-0000-4000-8000-000000000001',
      text: 'Continue',
    });

    expect(first.stopReasons).toEqual(['handoff']);
    expect(first.prompts).toEqual([]);
    expect(second.prompts).toEqual([
      {
        conversationId: 'conversation',
        client_prompt_id: '00000000-0000-4000-8000-000000000001',
        text: 'Continue',
      },
    ]);
    expect(store.list(true).map(item => item.id)).toEqual(['conversation']);
    expect(store.get('conversation')?.status).toBe('idle');
  });

  it('projects interactions and resolves them only after a provider event', async () => {
    const store = new ChatStore();
    const registry = new ChatRegistry(store);
    const session = new FakeAgentSession('native');
    const source = new ManagedAgentSource({
      sourceId: 'managed',
      provider: 'opencode',
      conversation: conversation(),
      emit: registry.emitterFor('managed'),
      session,
    });
    await registry.registerSource(source);
    const part = permissionPart();
    session.emit({
      type: 'interaction.opened',
      interaction: {
        id: 'permission-native',
        conversationId: 'conversation',
        type: 'permission',
        part,
      },
    });
    await source.settled();

    await registry.answerPermission('conversation', 'permission-native', {
      response: 'allow_once',
    });
    expect(store.snapshot('conversation')?.pending_permissions).toHaveLength(1);
    expect(session.answers).toEqual([
      {
        id: 'permission-native',
        answer: { type: 'permission', response: 'allow_once' },
      },
    ]);

    session.emit({
      type: 'interaction.resolved',
      id: 'permission-native',
      outcome: { state: 'answered', answeredWith: 'allow_once' },
    });
    await source.settled();
    expect(store.getPart('conversation', part.id)).toMatchObject({
      state: 'answered',
      answered_with: 'allow_once',
    });
    expect(store.snapshot('conversation')?.pending_permissions).toEqual([]);

    session.emit({
      type: 'interaction.opened',
      interaction: {
        id: 'question-native',
        conversationId: 'conversation',
        type: 'question',
        questions: [
          {
            header: 'Choice',
            prompt: 'Which option?',
            options: [{ id: 'one', label: 'One' }],
            multiple: false,
            custom: false,
          },
        ],
      },
    });
    expect(store.get('conversation')?.attention).toBe('question');
    expect(store.getPart('conversation', 'question:question-native')).toMatchObject({
      type: 'question',
      question_id: 'question-native',
      state: 'pending',
      answers: null,
    });
    expect((await registry.hydrate('conversation')).nodes[0]?.pending_questions).toMatchObject([
      { question_id: 'question-native', state: 'pending' },
    ]);
    await registry.answerQuestion('conversation', 'question-native', { answers: [['one']] });
    expect(session.answers.at(-1)).toEqual({
      id: 'question-native',
      answer: { type: 'question', answers: [['one']] },
    });
    session.emit({
      type: 'interaction.resolved',
      id: 'question-native',
      outcome: { state: 'answered', answers: [['one']] },
    });
    expect(store.get('conversation')?.attention).toBeNull();
    expect(store.getPart('conversation', 'question:question-native')).toMatchObject({
      state: 'answered',
      answers: [['one']],
    });
  });

  it('applies authoritative provider part resets and conversation removals', async () => {
    const store = new ChatStore();
    const registry = new ChatRegistry(store);
    const session = new FakeAgentSession('native');
    const source = new ManagedAgentSource({
      sourceId: 'managed',
      provider: 'opencode',
      conversation: conversation(),
      emit: registry.emitterFor('managed'),
      session,
    });
    await registry.registerSource(source);
    session.emit({ type: 'part.upserted', part: textPart('keep', 'keep', false) });
    session.emit({ type: 'part.upserted', part: textPart('remove', 'remove', false) });

    session.emit({ type: 'part.removed', conversationId: 'conversation', partId: 'remove' });
    expect(store.snapshot('conversation')?.parts.map(part => part.id)).toEqual(['keep']);

    session.emit({
      type: 'conversation.upserted',
      conversation: {
        ...conversationUpsert('child'),
        parent_id: 'conversation',
        root_id: 'conversation',
        depth: 1,
      },
    });
    session.emit({
      type: 'part.upserted',
      part: { ...textPart('child-part', 'child', false), conversation_id: 'child' },
    });
    session.emit({ type: 'conversation.removed', conversationId: 'child', reason: 'gone' });
    expect(store.get('child')).toBeNull();

    session.emit({ type: 'conversation.reset', conversationId: 'conversation' });
    expect(store.snapshot('conversation')?.parts).toEqual([]);
  });

  it('preserves projected metadata and buffers parts until their child exists', async () => {
    const store = new ChatStore();
    const registry = new ChatRegistry(store);
    const first = new FakeAgentSession('first');
    const source = new ManagedAgentSource({
      sourceId: 'managed',
      provider: 'claude',
      conversation: conversation(),
      emit: registry.emitterFor('managed'),
      session: first,
    });
    await registry.registerSource(source);
    first.emit({
      type: 'conversation.upserted',
      conversation: {
        ...conversationUpsert(),
        title: 'Provider title',
        model: 'model-latest',
        features: ['close'],
      },
    });
    first.emit({
      type: 'part.upserted',
      part: { ...textPart('child-part', 'child text', false), conversation_id: 'child' },
    });
    first.emit({
      type: 'conversation.upserted',
      conversation: {
        ...conversationUpsert('child'),
        parent_id: 'conversation',
        root_id: 'conversation',
        depth: 1,
      },
    });

    const second = new FakeAgentSession('second');
    await source.activateSession(second);

    expect(store.get('conversation')).toMatchObject({
      title: 'Provider title',
      model: 'model-latest',
      features: ['prompt.text', 'interrupt', 'close'],
    });
    expect(store.getPart('child', 'child-part')).toMatchObject({ text: 'child text' });
  });

  it('waits for an in-progress replacement before shutdown completes', async () => {
    let releaseStop = () => {};
    const stopGate = new Promise<void>(resolve => {
      releaseStop = resolve;
    });
    class DelayedStopSession extends FakeAgentSession {
      override async stop(reason: StopReason): Promise<void> {
        this.stopReasons.push(reason);
        await stopGate;
      }
    }

    const registry = new ChatRegistry(new ChatStore());
    const first = new DelayedStopSession('first');
    const source = new ManagedAgentSource({
      sourceId: 'managed',
      provider: 'claude',
      conversation: conversation(),
      emit: registry.emitterFor('managed'),
      session: first,
    });
    await registry.registerSource(source);
    const second = new FakeAgentSession('second');
    const replacement = source.activateSession(second);
    await vi.waitFor(() => expect(first.stopReasons).toEqual(['handoff']));
    const stopping = source.stop('shutdown');
    let stopped = false;
    void stopping.then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);

    releaseStop();
    await Promise.all([replacement, stopping]);
    expect(second.startCount).toBe(0);
    expect(second.stopReasons).toEqual(['shutdown']);
  });

  it('uses stop to cancel provider startup before awaiting the transition', async () => {
    let releaseStart = () => {};
    const startGate = new Promise<void>(resolve => {
      releaseStart = resolve;
    });
    class BlockingStartSession extends FakeAgentSession {
      override async start(): Promise<void> {
        this.startCount += 1;
        await startGate;
      }

      override async stop(reason: StopReason): Promise<void> {
        this.stopReasons.push(reason);
        releaseStart();
      }
    }

    const registry = new ChatRegistry(new ChatStore());
    const source = new ManagedAgentSource({
      sourceId: 'managed',
      provider: 'opencode',
      conversation: conversation(),
      emit: registry.emitterFor('managed'),
    });
    await registry.registerSource(source);
    const session = new BlockingStartSession('starting');
    const activation = source.activateSession(session);
    await vi.waitFor(() => expect(session.startCount).toBe(1));

    await Promise.all([source.stop('shutdown'), activation]);
    expect(session.stopReasons).toEqual(['shutdown']);
  });

  it('retains a session handle when stop fails so shutdown can retry cleanup', async () => {
    class FlakyStopSession extends FakeAgentSession {
      private attempts = 0;

      override async stop(reason: StopReason): Promise<void> {
        this.stopReasons.push(reason);
        this.attempts += 1;
        if (this.attempts === 1) throw new Error('still running');
      }
    }

    const registry = new ChatRegistry(new ChatStore());
    const session = new FlakyStopSession('native');
    const source = new ManagedAgentSource({
      sourceId: 'managed',
      provider: 'opencode',
      conversation: conversation(),
      emit: registry.emitterFor('managed'),
      session,
    });
    await registry.registerSource(source);

    await expect(source.deactivateSession()).rejects.toThrow('still running');
    await source.stop('shutdown');
    expect(session.stopReasons).toEqual(['handoff', 'shutdown']);
    await expect(source.sendPrompt('conversation', { text: 'blocked' })).rejects.toThrow('stopped');
  });

  it('fails closed while inactive and stops an active session only once', async () => {
    const store = new ChatStore();
    const registry = new ChatRegistry(store);
    const source = new ManagedAgentSource({
      sourceId: 'managed',
      provider: 'claude',
      conversation: conversation(),
      emit: registry.emitterFor('managed'),
    });
    await registry.registerSource(source);

    // `close` is Crook's own bookkeeping and stays available; nothing that needs a live runtime is.
    expect(store.get('conversation')?.features).toEqual(['close']);
    await expect(source.sendPrompt('conversation', { text: 'blocked' })).rejects.toThrow(
      'read-only',
    );

    const session = new FakeAgentSession('native');
    await source.activateSession(session);
    await Promise.all([source.stop('shutdown'), source.stop('shutdown')]);
    session.emit({ type: 'status.changed', status: 'error' });
    await source.settled();

    expect(session.stopReasons).toEqual(['shutdown']);
    expect(store.get('conversation')?.status).toBe('starting');
    await expect(source.interrupt('conversation')).rejects.toThrow('stopped');
  });

  it('cleans up a session that fails during startup', async () => {
    class FailingSession extends FakeAgentSession {
      override async start(): Promise<void> {
        throw new Error('provider failed');
      }
    }

    const registry = new ChatRegistry(new ChatStore());
    const session = new FailingSession('broken');
    const source = new ManagedAgentSource({
      sourceId: 'managed',
      provider: 'claude',
      conversation: conversation(),
      emit: registry.emitterFor('managed'),
      session,
    });

    await expect(registry.registerSource(source)).rejects.toThrow('provider failed');
    expect(session.stopReasons).toEqual(['error']);
    expect(registry.list()).toEqual([]);
  });
});

describe('AgentRuntimeRegistry', () => {
  it('creates one named default instance for both supported providers', () => {
    const claude = new FakeAgentDriver('claude');
    const opencode = new FakeAgentDriver('opencode');
    const registry = createDefaultAgentRuntimeRegistry({
      claude: { driver: claude, config: { id: 'default' } },
      opencode: { driver: opencode, config: { id: 'default' } },
    });

    expect(registry.instance('claude')).toBe(claude.instances[0]);
    expect(registry.instance('opencode')).toBe(opencode.instances[0]);
    expect(() => registry.registerDriver(claude)).toThrow('already registered');
  });
});

function conversation(): Conversation {
  return {
    id: 'conversation',
    parent_id: null,
    root_id: 'conversation',
    depth: 0,
    presentation: { label: 'Managed', icon: null },
    title: 'Managed conversation',
    subtitle: null,
    agent: null,
    cwd: '/workspace',
    status: 'idle',
    attention: null,
    model: null,
    tokens: null,
    features: ['prompt.text', 'interrupt'],
    created_at: 1,
    updated_at: 1,
    seq: 1,
  };
}

function observation(overrides: Partial<HerdrObservation> = {}): HerdrObservation {
  return {
    paneId: 'pane-1',
    terminalId: 'terminal-1',
    provider: 'claude',
    label: 'Claude',
    title: 'Observed session',
    cwd: '/workspace',
    status: 'idle',
    preview: '$ claude\nWaiting for input',
    previewRevision: 1,
    previewTruncated: false,
    nativeSessionId: 'native-1',
    transferable: true,
    launchPending: false,
    ...overrides,
  };
}

function observerFor(source: ManagedAgentSource): HerdrObserver {
  const herdr = new FakeHerdrTransferClient();
  const client: HerdrObserverClient = {
    request: (method, params) => herdr.request(method, params),
    async subscribe() {},
    onEvent() {
      return () => {};
    },
  };
  return new HerdrObserver(client, {
    paneId: 'pane-1',
    provider: 'claude',
    onObservation: value => source.projectHerdrObservation(value),
  });
}

function conversationUpsert(id = 'conversation') {
  const { seq: _seq, updated_at: _updatedAt, ...value } = conversation();
  return { ...value, id, root_id: id, title: id };
}

function textPart(id: string, text: string, streaming: boolean) {
  return {
    id,
    conversation_id: 'conversation',
    message_id: 'message',
    role: 'assistant' as const,
    streaming,
    type: 'text' as const,
    text,
    format: 'markdown' as const,
    language: null,
  };
}

function permissionPart(): Omit<PermissionPart, 'seq' | 'created_at' | 'updated_at'> {
  return {
    id: 'permission-part',
    conversation_id: 'conversation',
    message_id: 'message',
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
}
