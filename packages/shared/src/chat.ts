export type ConversationId = string;

export type ControlOwner = 'herdr' | 'crook';

export interface ConversationControl {
  owner: ControlOwner;
  state: 'active' | 'transferring' | 'recovery_required';
  target: ControlOwner | null;
  available_targets: ControlOwner[];
  /**
   * Why control is not usable, when that is the state. The ownership layer already records a
   * diagnostic for every way a handoff can fail; without somewhere to carry it the UI could only
   * say "recovery required", which names the state and withholds the one thing that explains it.
   */
  reason?: string | null | undefined;
  /**
   * Whether a Herdr pane is currently bound. Ownership is the `ownership` row, not the pane, so a
   * Crook-owned conversation with no pane stays driveable — this only drives presentation and the
   * "Attach pane" affordance. Optional so projections written before the decoupling restore.
   */
  pane_attached?: boolean | undefined;
}

export type ChatStatus = 'starting' | 'idle' | 'working' | 'blocked' | 'done' | 'error' | 'unknown';

export type ConversationFeature =
  | 'prompt.text'
  | 'prompt.attachments'
  | 'interrupt'
  | 'rename'
  | 'close'
  | 'control.transfer'
  /** Crook owns the session but no pane is showing it; offering to open a fresh one. */
  | 'control.attach_pane'
  | 'subagents'
  | 'model'
  | 'usage';

export interface TokenUsage {
  input: number | null;
  output: number | null;
  cache_read: number | null;
  cache_write: number | null;
  context_used: number | null;
  context_limit: number | null;
  cost_usd: number | null;
}

export interface ConversationPresentation {
  label: string;
  icon: string | null;
}

export interface Conversation {
  id: ConversationId;
  parent_id: ConversationId | null;
  root_id: ConversationId;
  depth: number;
  presentation: ConversationPresentation;
  title: string;
  subtitle: string | null;
  agent: string | null;
  cwd: string | null;
  status: ChatStatus;
  attention: 'permission' | 'question' | 'error' | null;
  model: string | null;
  tokens: TokenUsage | null;
  features: ConversationFeature[];
  // Optional only so projections written before ownership support can still be restored.
  control?: ConversationControl | undefined;
  terminal_preview?: string | null | undefined;
  /** Turns of provider transcript not yet projected, for the "load earlier" affordance. */
  history_remaining?: number | undefined;
  /**
   * Taking control cancelled a prompt the agent was waiting on, ending that turn. Set until the
   * next prompt, so the chat can offer to pick the turn back up in one tap.
   */
  interrupted_turn?: boolean | undefined;
  created_at: number;
  updated_at: number;
  seq: number;
}

export type ChatRole = 'user' | 'assistant' | 'system';

export interface PartBase {
  id: string;
  conversation_id: ConversationId;
  message_id: string | null;
  role: ChatRole;
  seq: number;
  created_at: number;
  updated_at: number;
  streaming: boolean;
}

export interface TextPart extends PartBase {
  type: 'text';
  text: string;
  format: 'markdown' | 'plain' | 'code';
  language: string | null;
  client_prompt_id?: string | undefined;
}

export interface ThinkingPart extends PartBase {
  type: 'thinking';
  text: string;
}

export type ToolStatus = 'pending' | 'running' | 'completed' | 'error';

export interface ToolPart extends PartBase {
  type: 'tool';
  call_id: string | null;
  tool: string;
  title: string;
  status: ToolStatus;
  input: Record<string, unknown> | null;
  output: string | null;
  error: string | null;
  spawned_conversation_id: ConversationId | null;
  started_at: number | null;
  ended_at: number | null;
}

export type PermissionResponse = 'allow_once' | 'allow_always' | 'deny' | 'reply';

export interface PermissionOption {
  id: PermissionResponse;
  label: string;
  tone: 'affirm' | 'secondary' | 'reject' | 'input';
}

export interface PermissionChoice {
  id: string;
  label: string;
}

export interface PermissionPart extends PartBase {
  type: 'permission';
  permission_id: string;
  prompt: string;
  detail: string | null;
  detail_format: 'code' | 'text';
  options: PermissionOption[];
  choices: PermissionChoice[];
  state: 'pending' | 'answered' | 'expired' | 'answered_elsewhere';
  answered_with: PermissionResponse | null;
  call_id: string | null;
  expires_at: number | null;
}

export interface QuestionOption {
  id: string;
  label: string;
}

export interface Question {
  header: string;
  prompt: string;
  options: QuestionOption[];
  multiple: boolean;
  custom: boolean;
}

export interface QuestionPart extends PartBase {
  type: 'question';
  question_id: string;
  questions: Question[];
  state: 'pending' | 'answered' | 'expired' | 'answered_elsewhere';
  answers: string[][] | null;
}

export interface StatusPart extends PartBase {
  type: 'status';
  event: string;
  text: string | null;
}

export interface ErrorPart extends PartBase {
  type: 'error';
  text: string;
  recoverable: boolean;
}

export interface UnknownPart extends PartBase {
  type: 'unknown';
  label: string;
  text: string | null;
}

export type ChatPart =
  | TextPart
  | ThinkingPart
  | ToolPart
  | PermissionPart
  | QuestionPart
  | StatusPart
  | ErrorPart
  | UnknownPart;

export interface LaunchProfile {
  id: string;
  label: string;
  icon: string | null;
  models?: string[] | undefined;
}

export interface ConversationSnapshot {
  conversation: Conversation;
  parts: ChatPart[];
  pending_permissions: PermissionPart[];
  pending_questions?: QuestionPart[] | undefined;
  cursor: number;
  truncated_before_seq: number | null;
}

export interface ChatTreeSnapshot {
  root_id: ConversationId;
  nodes: ConversationSnapshot[];
}

export interface Attachment {
  name: string;
  media_type: string;
  url: string;
}

export interface CreateConversationBody {
  profile_id: string;
  cwd: string;
  title?: string | undefined;
  model?: string | undefined;
}

export interface PromptBody {
  client_prompt_id: string;
  text: string;
  attachments?: Attachment[] | undefined;
}

export interface PermissionBody {
  permission_id: string;
  response: PermissionResponse;
  text?: string | undefined;
  choice_id?: string | undefined;
}

export interface QuestionAnswerBody {
  question_id: string;
  /** One array of selected option IDs or custom responses for each question, in order. */
  answers: string[][];
}

export interface ControlTransferBody {
  target: ControlOwner;
}

export interface RenameConversationBody {
  title: string;
}

export interface ActionResult {
  ok: true;
}

export interface PromptResult extends ActionResult {
  echo_part_id: string;
}

export interface UnsupportedFeatureError {
  error: {
    code: 'unsupported';
    feature: ConversationFeature;
  };
}

export type PublicChatErrorCode =
  | 'invalid'
  | 'not_found'
  | 'read_only'
  | 'busy'
  | 'conflict'
  | 'recovery_required';

export interface PublicChatError {
  error: {
    code: PublicChatErrorCode;
    message: string;
  };
}

export type ChatFrame =
  | { type: 'gateway.hello'; protocol: number; features: string[]; epoch: string }
  | { type: 'gateway.chat.list'; conversations: Conversation[] }
  | { type: 'gateway.chat.conversation'; conversation: Conversation }
  | {
      type: 'gateway.chat.removed';
      conversation_id: ConversationId;
      reason: 'closed' | 'gone';
    }
  | {
      type: 'gateway.chat.parts';
      conversation_id: ConversationId;
      cursor: number;
      parts: ChatPart[];
    }
  | { type: 'gateway.chat.reset'; conversation_id: ConversationId }
  | {
      type: 'gateway.chat.synced';
      request_id: string;
      root_id: ConversationId;
      epoch: string;
      cursors: Record<ConversationId, number>;
    };

export type ClientFrame =
  | {
      type: 'chat.subscribe';
      request_id: string;
      epoch: string;
      root_id: ConversationId;
      cursors: Record<ConversationId, number>;
    }
  | { type: 'chat.unsubscribe'; root_id: ConversationId }
  | { type: 'ping' };

/**
 * Diagnostics are a developer surface served from a dedicated route. They are never part of
 * `Conversation` or `ChatPart`, and no client behavior may branch on them — the UI only
 * displays them so a human can tell how faithfully a conversation is being observed.
 */
export type SourceFidelity = 'native' | 'capture' | 'unknown';

export type DiagnosticValue = string | number | boolean | null;

export interface SourceDiagnostics {
  fidelity: SourceFidelity;
  source: string;
  label: string;
  detail: Record<string, DiagnosticValue>;
}

export interface ConversationDiagnostics extends SourceDiagnostics {
  conversation_id: ConversationId;
  source_id: string | null;
  observers: number;
  part_count: number;
  cursor: number;
  truncated_before_seq: number | null;
  features: ConversationFeature[];
}
