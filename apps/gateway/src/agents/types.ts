import type { ChatStatus, ConversationId, PermissionResponse } from '@crook/shared';
import type {
  ConversationUpsert,
  PartUpsert,
  PermissionAnswer,
  PromptInput,
} from '../adapters/types.ts';
import type { ProviderKind } from './ownership/process-fence.ts';

export interface ProviderResumeCursor {
  version: number;
  value: unknown;
}

export interface SessionStart {
  conversationId: ConversationId;
  cwd: string;
  title?: string | undefined;
  model?: string | undefined;
  /**
   * Runs the agent with permission checks bypassed. Only ever set from the posture the native CLI
   * was already running under, so a handoff does not change what the agent is allowed to do.
   */
  bypassPermissions?: boolean | undefined;
}

export interface SessionResume extends SessionStart {
  nativeSessionId: string;
  cursor?: ProviderResumeCursor | undefined;
}

export interface ProviderPromptInput extends PromptInput {
  conversationId: ConversationId;
}

export type InteractionAnswer =
  | ({ type: 'permission' } & PermissionAnswer)
  | { type: 'question'; answers: string[][] };

type PermissionUpsert = Extract<PartUpsert, { type: 'permission' }>;

export interface ProviderPermissionInteraction {
  id: string;
  conversationId: ConversationId;
  type: 'permission';
  part: PermissionUpsert;
}

export interface ProviderQuestionInteraction {
  id: string;
  conversationId: ConversationId;
  type: 'question';
  questions: Array<{
    header: string;
    prompt: string;
    options: Array<{ id: string; label: string }>;
    multiple: boolean;
    custom: boolean;
  }>;
}

export type ProviderInteraction = ProviderPermissionInteraction | ProviderQuestionInteraction;

export interface InteractionOutcome {
  state: 'answered' | 'expired' | 'answered_elsewhere';
  answeredWith?: PermissionResponse | null | undefined;
  answers?: string[][] | null | undefined;
}

export type ProviderEvent =
  | { type: 'status.changed'; status: ChatStatus }
  | { type: 'part.upserted'; part: PartUpsert }
  | { type: 'part.removed'; conversationId: ConversationId; partId: string }
  | { type: 'conversation.upserted'; conversation: ConversationUpsert }
  | {
      type: 'conversation.removed';
      conversationId: ConversationId;
      reason: 'closed' | 'gone';
    }
  | { type: 'conversation.reset'; conversationId: ConversationId }
  | { type: 'interaction.opened'; interaction: ProviderInteraction }
  | { type: 'interaction.resolved'; id: string; outcome: InteractionOutcome }
  | { type: 'resume.updated'; cursor: ProviderResumeCursor }
  | { type: 'runtime.error'; message: string; recoverable: boolean };

export type StopReason = 'shutdown' | 'handoff' | 'gone' | 'user' | 'error';

/**
 * A page of transcript backfill: the events to project, and how many older turns are still unread.
 */
export interface HistoryPage {
  events: ProviderEvent[];
  remaining: number;
}

export interface AgentSession {
  readonly id: string;
  start(emit: (event: ProviderEvent) => void): Promise<void>;
  hydrate(): Promise<void>;
  /**
   * Optional until every provider can read back its own transcript. A session that does not
   * implement these simply opens on whatever the live stream produces, as before.
   */
  initialHistory?(): Promise<HistoryPage>;
  earlierHistory?(): Promise<HistoryPage>;
  sendPrompt(input: ProviderPromptInput): Promise<void>;
  answerInteraction(id: string, answer: InteractionAnswer): Promise<void>;
  interrupt(): Promise<void>;
  stop(reason: StopReason): Promise<void>;
  resumeCursor(): ProviderResumeCursor;
}

export interface AgentInstance {
  readonly id: string;
  readonly continuationKey: string;
  createSession(input: SessionStart): Promise<AgentSession>;
  resumeSession(input: SessionResume): Promise<AgentSession>;
}

export interface AgentDriver {
  readonly kind: ProviderKind;
  createInstance(config: unknown): AgentInstance;
}

export interface ProviderCursorWriter {
  setProviderCursor(
    conversationId: string,
    provider: ProviderKind,
    version: number,
    cursor: unknown,
  ): void;
}
