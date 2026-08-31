import {
  type Conversation,
  type ConversationControl,
  conversationDiagnosticsSchema,
} from '@crook/shared';
import { describe, expect, it, vi } from 'vitest';
import type { AdapterEmitter, AgentSource, PermissionAnswer, PromptInput } from '../adapters/types';
import { ChatRegistry, type ConversationControlService } from './registry';
import { createChatRoutes } from './routes';
import { ChatStore } from './store';

class RouteSource implements AgentSource {
  readonly sourceId: string;
  readonly emit: AdapterEmitter;
  readonly setObserved = vi.fn();
  readonly stop = vi.fn(async () => {});
  readonly sendPrompt = vi.fn(async (_id: string, _input: PromptInput) => {});
  readonly answerPermission = vi.fn(
    async (_id: string, _permissionId: string, _answer: PermissionAnswer) => {},
  );
  readonly answerQuestion = vi.fn(async () => {});
  readonly interrupt = vi.fn(async () => {});
  readonly rename = vi.fn(async () => {});

  constructor(sourceId: string, emit: AdapterEmitter) {
    this.sourceId = sourceId;
    this.emit = emit;
  }

  async start(): Promise<void> {
    this.emit.conversation(conversation('root'));
  }

  async hydrate(): Promise<void> {}

  conversations(): Conversation[] {
    return [];
  }
}

function conversation(id: string, features: Conversation['features'] = ['prompt.text']) {
  return {
    id,
    parent_id: null,
    root_id: id,
    depth: 0,
    presentation: { label: 'Route source', icon: null },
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

function paneService(
  control: Pick<ConversationControl, 'owner'> & { pane_attached: boolean },
  attachPane: NonNullable<ConversationControlService['attachPane']>,
): ConversationControlService {
  const resolved: ConversationControl = {
    ...control,
    state: 'active',
    target: null,
    available_targets: control.owner === 'crook' ? ['herdr'] : ['crook'],
  };
  return { control: () => resolved, transfer: vi.fn(), attachPane };
}

async function createRoot(app: Awaited<ReturnType<typeof setup>>['app']) {
  await app.request('/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ profile_id: 'profile', cwd: '/workspace' }),
  });
}

async function setup(controlService?: ConversationControlService) {
  const registry = new ChatRegistry(new ChatStore(), controlService);
  registry.registerLaunchProfile({
    profile: { id: 'profile', label: 'Route source', icon: null },
    launch: (_input, context) => new RouteSource(context.sourceId, context.emit),
  });
  return { registry, app: createChatRoutes(registry) };
}

describe('chat routes', () => {
  it('lists profiles and creates, lists, and snapshots a conversation', async () => {
    const { app } = await setup();
    expect(await (await app.request('/profiles')).json()).toEqual([
      { id: 'profile', label: 'Route source', icon: null },
    ]);

    const created = await app.request('/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profile_id: 'profile', cwd: '/workspace' }),
    });
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({ id: 'root' });
    expect(await (await app.request('/?root=1')).json()).toHaveLength(1);
    expect(await (await app.request('/root')).json()).toMatchObject({
      root_id: 'root',
      nodes: [{ conversation: { id: 'root' } }],
    });
  });

  it('routes prompts and returns the normalized echo ID', async () => {
    const { app } = await setup();
    await app.request('/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profile_id: 'profile', cwd: '/workspace' }),
    });

    const response = await app.request('/root/prompt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_prompt_id: '00000000-0000-4000-8000-000000000001',
        text: 'Hello',
      }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, echo_part_id: expect.any(String) });
  });

  it('validates and routes multi-question answers and control transfers', async () => {
    const { registry, app } = await setup();
    const question = vi.spyOn(registry, 'answerQuestion').mockResolvedValue();
    const transfer = vi.spyOn(registry, 'transferControl').mockResolvedValue();

    const questionResponse = await app.request('/root/question', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        question_id: 'question-1',
        answers: [['one', 'two'], ['custom answer']],
      }),
    });
    expect(questionResponse.status).toBe(200);
    expect(question).toHaveBeenCalledWith('root', 'question-1', {
      answers: [['one', 'two'], ['custom answer']],
    });

    const controlResponse = await app.request('/root/control', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'crook' }),
    });
    expect(controlResponse.status).toBe(200);
    expect(transfer).toHaveBeenCalledWith('root', 'crook');

    const invalid = await app.request('/root/question', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question_id: 'question-1', answers: [['one'], []] }),
    });
    expect(invalid.status).toBe(400);
  });

  it('returns the public read-only ownership error', async () => {
    const control: ConversationControl = {
      owner: 'herdr',
      state: 'active',
      target: null,
      available_targets: ['crook'],
    };
    const service: ConversationControlService = {
      control: () => control,
      transfer: vi.fn(async () => ({ ok: true as const, control })),
    };
    const { app } = await setup(service);
    await app.request('/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profile_id: 'profile', cwd: '/workspace' }),
    });

    const response = await app.request('/root/prompt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_prompt_id: '00000000-0000-4000-8000-000000000001',
        text: 'blocked',
      }),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: { code: 'read_only', message: 'conversation is read-only while Herdr owns it' },
    });
  });

  it('opens a pane for a Crook-owned conversation that has lost one', async () => {
    const attachPane = vi.fn(async () => ({ ok: true as const }));
    const { app } = await setup(paneService({ owner: 'crook', pane_attached: false }, attachPane));
    await createRoot(app);

    const response = await app.request('/root/pane', { method: 'POST' });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(attachPane).toHaveBeenCalledWith('root');
  });

  it('refuses to put a standby pane where Herdr is driving', async () => {
    // A pane comes with a standby process in it, and Crook may only start one on a session it owns.
    const attachPane = vi.fn(async () => ({ ok: true as const }));
    const { app } = await setup(paneService({ owner: 'herdr', pane_attached: false }, attachPane));
    await createRoot(app);

    const response = await app.request('/root/pane', { method: 'POST' });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: 'read_only' } });
    expect(attachPane).not.toHaveBeenCalled();
  });

  it('refuses a second pane, because that is a second process on one session', async () => {
    const attachPane = vi.fn(async () => ({ ok: true as const }));
    const { app } = await setup(paneService({ owner: 'crook', pane_attached: true }, attachPane));
    await createRoot(app);

    const response = await app.request('/root/pane', { method: 'POST' });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: { code: 'conflict', message: 'conversation already has a pane' },
    });
    expect(attachPane).not.toHaveBeenCalled();
  });

  it('reports the runtime’s own refusal to open a pane', async () => {
    const attachPane = vi.fn(async () => ({
      ok: false as const,
      code: 'busy' as const,
      message: 'Ownership of this conversation is in motion',
    }));
    const { app } = await setup(paneService({ owner: 'crook', pane_attached: false }, attachPane));
    await createRoot(app);

    const response = await app.request('/root/pane', { method: 'POST' });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: { code: 'busy', message: 'Ownership of this conversation is in motion' },
    });
  });

  it('returns exact unsupported and not-found errors', async () => {
    const { app } = await setup();
    await app.request('/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profile_id: 'profile', cwd: '/workspace' }),
    });

    const unsupported = await app.request('/root/interrupt', { method: 'POST' });
    expect(unsupported.status).toBe(409);
    expect(await unsupported.json()).toEqual({
      error: { code: 'unsupported', feature: 'interrupt' },
    });
    const missing = await app.request('/missing');
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: { code: 'not_found' } });
  });

  it('serves source diagnostics without leaking them into the conversation contract', async () => {
    const { app } = await setup();
    await app.request('/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profile_id: 'profile', cwd: '/workspace' }),
    });

    const response = await app.request('/root/diagnostics');
    expect(response.status).toBe(200);
    expect(conversationDiagnosticsSchema.parse(await response.json())).toMatchObject({
      conversation_id: 'root',
      // A source with no diagnostics() still reports a well-formed record.
      fidelity: 'unknown',
      source: 'crook-owned',
      observers: 0,
      features: ['prompt.text', 'close'],
    });

    const conversation = await (await app.request('/?root=1')).json();
    expect(JSON.stringify(conversation)).not.toContain('fidelity');

    const missing = await app.request('/missing/diagnostics');
    expect(missing.status).toBe(404);
  });

  it('rejects source-specific request fields', async () => {
    const { app } = await setup();
    const response = await app.request('/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profile_id: 'profile', cwd: '/workspace', adapter: 'private' }),
    });

    expect(response.status).toBe(400);
  });
});
