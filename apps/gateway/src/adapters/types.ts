import type {
  Attachment,
  ChatPart,
  Conversation,
  ConversationId,
  LaunchProfile,
  PermissionResponse,
  QuestionAnswerBody,
  SourceDiagnostics,
} from '@crook/shared';

type StoreManagedFields = 'seq' | 'created_at' | 'updated_at';
type WithoutStoreFields<T> = T extends unknown ? Omit<T, StoreManagedFields> : never;

export type ConversationUpsert = Omit<Conversation, StoreManagedFields> & {
  created_at?: number | undefined;
};

export type PartUpsert = WithoutStoreFields<ChatPart> & {
  created_at?: number | undefined;
};

export interface PromptInput {
  client_prompt_id?: string | undefined;
  text: string;
  attachments?: Attachment[] | undefined;
}

export class PromptDeliveryError extends Error {
  readonly delivery: 'not_sent' | 'unknown';

  constructor(message: string, delivery: 'not_sent' | 'unknown') {
    super(message);
    this.name = 'PromptDeliveryError';
    this.delivery = delivery;
  }
}

export type PromptCommit = () => void;

export interface PermissionAnswer {
  response: PermissionResponse;
  text?: string | undefined;
  choice_id?: string | undefined;
}

export type QuestionAnswer = Pick<QuestionAnswerBody, 'answers'>;

export interface AdapterEmitter {
  conversation(info: ConversationUpsert): void;
  parts(id: ConversationId, parts: PartUpsert[]): void;
  removed(id: ConversationId, reason: 'closed' | 'gone'): void;
  reset(id: ConversationId): void;
}

export interface AgentSource {
  readonly sourceId: string;
  start(): Promise<void>;
  stop(reason: 'shutdown' | 'gone' | 'user'): Promise<void>;
  conversations(): Conversation[];
  hydrate(id: ConversationId): Promise<void>;
  setObserved(id: ConversationId, observed: boolean): void;
  // A source may return a finalizer when native echo suppression must outlive submission.
  // biome-ignore lint/suspicious/noConfusingVoidType: void preserves simple source implementations
  sendPrompt(id: ConversationId, input: PromptInput): Promise<void | PromptCommit>;
  answerPermission(
    id: ConversationId,
    permissionId: string,
    answer: PermissionAnswer,
  ): Promise<void>;
  // Optional until legacy adapters are removed; managed sources always implement this method.
  answerQuestion?(id: ConversationId, questionId: string, answer: QuestionAnswer): Promise<void>;
  interrupt(id: ConversationId): Promise<void>;
  // Projects an older page of the provider's transcript. Returns the turns still unread.
  loadEarlierHistory?(id: ConversationId): Promise<number>;
  rename?(id: ConversationId, title: string): Promise<void>;
  closeConversation?(id: ConversationId): Promise<void>;
  // Developer-facing only. Nothing in the public conversation contract may derive from this.
  diagnostics?(id: ConversationId): SourceDiagnostics;
}

export interface LaunchSourceContext {
  readonly sourceId: string;
  readonly conversationId: ConversationId;
  readonly emit: AdapterEmitter;
}

export interface LaunchProfileRegistration {
  readonly profile: LaunchProfile;
  readonly loadModels?: (() => string[]) | undefined;
  launch(
    input: { cwd: string; title?: string | undefined; model?: string | undefined },
    context: LaunchSourceContext,
  ): Promise<AgentSource> | AgentSource;
}
