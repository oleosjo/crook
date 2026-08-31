export type ClaudeSettingSource = 'user' | 'project' | 'local';

export interface ClaudeRuntimeConfig {
  cwd: string;
  sessionId?: string | undefined;
  /**
   * Permits adopting a native session that Claude has not written a transcript for yet. Claude
   * only persists a session once it carries a message, so a freshly started CLI is unresumable
   * even though it is the exact process Crook just took over from. Adoption then starts the same
   * session ID instead of resuming it, which loses nothing because there is nothing to resume.
   */
  adoptUnstartedSession?: boolean | undefined;
  model?: string | undefined;
  /**
   * Runs the session with every permission check bypassed, the way `--dangerously-skip-permissions`
   * does for the CLI. Crook never decides this for itself: it is carried across a handoff so a
   * session the user deliberately started unattended keeps behaving that way on the phone, and is
   * handed back to the terminal with the same flag it arrived with.
   */
  bypassPermissions?: boolean | undefined;
  pathToClaudeCodeExecutable?: string | undefined;
  executable?: 'bun' | 'deno' | 'node' | undefined;
  executableArgs?: string[] | undefined;
  env?: Record<string, string | undefined> | undefined;
  claudeConfigDir?: string | undefined;
  settingSources?: ClaudeSettingSource[] | undefined;
  settings?: string | Record<string, unknown> | undefined;
  startupTimeoutMs?: number | undefined;
  shutdownTimeoutMs?: number | undefined;
}

export interface ClaudeSessionInfo {
  sessionId: string;
  cwd?: string | undefined;
}

/**
 * One turn read back from a session's persisted transcript.
 *
 * Resuming a Claude session restores the model's context but replays nothing, so a conversation
 * Crook adopts starts with an empty transcript even though the agent remembers all of it. History
 * entries are deliberately shaped as the events the live stream would have produced, so a single
 * normalizer covers both and a backfilled part is indistinguishable from one that arrived live.
 * User turns are the exception: live prompts are echoed by the chat store, never by the provider,
 * so they have no streaming counterpart and carry their text directly.
 */
export type ClaudeHistoryEntry =
  | { type: 'user'; uuid: string; parentToolUseId: string | null; text: string }
  | { type: 'assistant'; event: Extract<ClaudeRuntimeEvent, { type: 'assistant.message' }> }
  | { type: 'tool_results'; events: Array<Extract<ClaudeRuntimeEvent, { type: 'tool.result' }>> };

export type ClaudeContentBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'unknown'; name: string; value: unknown };

export type ClaudeStreamDelta =
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'input_json'; partialJson: string }
  | { type: 'unknown'; value: unknown };

export type ClaudeRuntimeEvent =
  | { type: 'session.started'; sessionId: string; cwd: string; model: string | null }
  | { type: 'status.changed'; status: 'idle' | 'running' | 'requires_action' }
  | {
      type: 'assistant.message';
      id: string;
      parentToolUseId: string | null;
      blocks: ClaudeContentBlock[];
      error: string | null;
    }
  | {
      type: 'assistant.stream';
      messageId: string;
      parentToolUseId: string | null;
      event:
        | { type: 'message_start' }
        | { type: 'block_start'; index: number; block: ClaudeContentBlock }
        | { type: 'block_delta'; index: number; delta: ClaudeStreamDelta }
        | { type: 'block_stop'; index: number };
    }
  | { type: 'tool.result'; toolUseId: string; output: string | null; error: string | null }
  | {
      type: 'result';
      success: boolean;
      errors: string[];
      usage: {
        input: number;
        output: number;
        cacheRead: number;
        cacheWrite: number;
        costUsd: number;
      };
    }
  | { type: 'interaction.opened'; interaction: ClaudeRuntimeInteraction }
  | {
      type: 'interaction.resolved';
      id: string;
      outcome: 'answered' | 'expired';
      answer: 'allow_once' | 'allow_always' | 'deny' | null;
    }
  | { type: 'runtime.error'; message: string; recoverable: boolean };

export interface ClaudePermissionInteraction {
  id: string;
  type: 'permission';
  toolName: string;
  toolUseId: string;
  input: Record<string, unknown>;
  prompt: string;
  description: string | null;
  canAllowAlways: boolean;
}

export interface ClaudeQuestionInteraction {
  id: string;
  type: 'question';
  toolUseId: string;
  questions: Array<{
    header: string;
    prompt: string;
    options: Array<{ id: string; label: string; description: string | null }>;
    multiple: boolean;
  }>;
}

export type ClaudeRuntimeInteraction = ClaudePermissionInteraction | ClaudeQuestionInteraction;

export type ClaudeInteractionAnswer =
  | { type: 'permission'; response: 'allow_once' | 'allow_always' | 'deny' }
  | { type: 'question'; answers: string[][] };

export interface ClaudePromptMessage {
  id: string;
  text: string;
}

export type ClaudePermissionResult =
  | {
      behavior: 'allow';
      updatedInput?: Record<string, unknown> | undefined;
      updatedPermissions?: unknown[] | undefined;
    }
  | { behavior: 'deny'; message: string; interrupt?: boolean | undefined };

export interface ClaudeCanUseToolOptions {
  signal: AbortSignal;
  suggestions?: unknown[] | undefined;
  toolUseID: string;
  requestId: string;
  title?: string | undefined;
  displayName?: string | undefined;
  description?: string | undefined;
}

export interface ClaudeQueryOptions {
  cwd: string;
  sessionId?: string | undefined;
  resume?: string | undefined;
  model?: string | undefined;
  permissionMode?: 'bypassPermissions' | undefined;
  /** The SDK's deliberate second signature on `permissionMode: 'bypassPermissions'`. */
  allowDangerouslySkipPermissions?: boolean | undefined;
  pathToClaudeCodeExecutable?: string | undefined;
  executable?: 'bun' | 'deno' | 'node' | undefined;
  executableArgs?: string[] | undefined;
  env?: Record<string, string | undefined> | undefined;
  settingSources?: ClaudeSettingSource[] | undefined;
  settings?: string | Record<string, unknown> | undefined;
  includePartialMessages: true;
  persistSession: true;
  canUseTool(
    toolName: string,
    input: Record<string, unknown>,
    options: ClaudeCanUseToolOptions,
  ): Promise<ClaudePermissionResult>;
}

export interface ClaudeQuery extends AsyncIterable<ClaudeRuntimeEvent> {
  interrupt(): Promise<void>;
  close(): void;
  waitForExit?(): Promise<void>;
  /**
   * Resolves once the CLI has completed its control-protocol handshake.
   *
   * Claude only emits the `init` message after it receives its first user message, so a runtime
   * that waits for `session.started` to call itself started never starts at all until somebody
   * prompts it. Adoption and launch both need a runtime that is ready *before* the first prompt,
   * so readiness is taken from the handshake and `session.started` is left to validate identity
   * whenever it does arrive.
   */
  ready?(): Promise<void>;
}

export interface ClaudeRuntimeDependencies {
  query(input: {
    prompt: AsyncIterable<ClaudePromptMessage>;
    options: ClaudeQueryOptions;
  }): ClaudeQuery;
  getSessionInfo(
    sessionId: string,
    input: {
      cwd: string;
      claudeConfigDir?: string | undefined;
    },
  ): Promise<ClaudeSessionInfo | undefined>;
  /**
   * Reports whether any project under the Claude home already holds a transcript for the session.
   * It separates "this session has never been written" from "this session belongs to a different
   * working directory", so only the first case may be adopted.
   */
  hasAnyTranscript(
    sessionId: string,
    input: { claudeConfigDir?: string | undefined },
  ): Promise<boolean>;
  /**
   * Reads a session's persisted transcript in chronological order. Returns an empty list when the
   * session has no transcript yet, which is the normal state for a CLI nobody has prompted.
   */
  getSessionHistory(
    sessionId: string,
    input: { cwd: string; claudeConfigDir?: string | undefined },
  ): Promise<ClaudeHistoryEntry[]>;
  canonicalize(path: string): Promise<string>;
  createSessionId(): string;
}

export interface ClaudeRuntime {
  readonly sessionId: string;
  readonly cwd: string;
  preflight(): Promise<void>;
  /** Reads the resumed session's persisted transcript. Empty for a session Crook started itself. */
  history(): Promise<ClaudeHistoryEntry[]>;
  start(emit: (event: ClaudeRuntimeEvent) => void): Promise<void>;
  sendPrompt(text: string, id?: string): Promise<void>;
  answerInteraction(id: string, answer: ClaudeInteractionAnswer): Promise<void>;
  interrupt(): Promise<void>;
  close(): Promise<void>;
}
