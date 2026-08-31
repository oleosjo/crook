import type { ProviderKind } from '../ownership/process-fence.ts';
import type {
  AgentDriver,
  AgentInstance,
  AgentSession,
  InteractionAnswer,
  ProviderEvent,
  ProviderPromptInput,
  ProviderResumeCursor,
  SessionResume,
  SessionStart,
  StopReason,
} from '../types.ts';

export class FakeAgentSession implements AgentSession {
  readonly prompts: ProviderPromptInput[] = [];
  readonly answers: Array<{ id: string; answer: InteractionAnswer }> = [];
  readonly stopReasons: StopReason[] = [];
  startCount = 0;
  hydrateCount = 0;
  interruptCount = 0;
  private emitter: ((event: ProviderEvent) => void) | undefined;

  constructor(
    readonly id: string,
    private cursor: ProviderResumeCursor = { version: 1, value: null },
  ) {}

  async start(emit: (event: ProviderEvent) => void): Promise<void> {
    this.startCount += 1;
    this.emitter = emit;
  }

  async hydrate(): Promise<void> {
    this.hydrateCount += 1;
  }

  async sendPrompt(input: ProviderPromptInput): Promise<void> {
    this.prompts.push(structuredClone(input));
  }

  async answerInteraction(id: string, answer: InteractionAnswer): Promise<void> {
    this.answers.push({ id, answer: structuredClone(answer) });
  }

  async interrupt(): Promise<void> {
    this.interruptCount += 1;
  }

  async stop(reason: StopReason): Promise<void> {
    this.stopReasons.push(reason);
  }

  resumeCursor(): ProviderResumeCursor {
    return structuredClone(this.cursor);
  }

  setCursor(cursor: ProviderResumeCursor): void {
    this.cursor = structuredClone(cursor);
    this.emit({ type: 'resume.updated', cursor });
  }

  emit(event: ProviderEvent): void {
    if (!this.emitter) throw new Error('fake session has not started');
    this.emitter(structuredClone(event));
  }
}

class FakeAgentInstance implements AgentInstance {
  readonly created: SessionStart[] = [];
  readonly resumed: SessionResume[] = [];
  private readonly sessions: FakeAgentSession[] = [];

  constructor(
    readonly id = 'default',
    readonly continuationKey = 'fake-session',
  ) {}

  enqueue(session: FakeAgentSession): void {
    this.sessions.push(session);
  }

  async createSession(input: SessionStart): Promise<AgentSession> {
    this.created.push(structuredClone(input));
    return this.takeSession();
  }

  async resumeSession(input: SessionResume): Promise<AgentSession> {
    this.resumed.push(structuredClone(input));
    return this.takeSession();
  }

  private takeSession(): FakeAgentSession {
    const session = this.sessions.shift();
    if (!session) throw new Error('no fake provider session queued');
    return session;
  }
}

export class FakeAgentDriver implements AgentDriver {
  readonly instances: FakeAgentInstance[] = [];

  constructor(readonly kind: ProviderKind) {}

  createInstance(config: unknown): AgentInstance {
    const value = config as { id?: string; continuationKey?: string } | undefined;
    const instance = new FakeAgentInstance(value?.id, value?.continuationKey);
    this.instances.push(instance);
    return instance;
  }
}
