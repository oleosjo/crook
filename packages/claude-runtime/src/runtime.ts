import { sdkRuntimeDependencies } from './sdk.ts';
import type {
  ClaudeCanUseToolOptions,
  ClaudeHistoryEntry,
  ClaudeInteractionAnswer,
  ClaudePermissionResult,
  ClaudePromptMessage,
  ClaudeQuery,
  ClaudeRuntime,
  ClaudeRuntimeConfig,
  ClaudeRuntimeDependencies,
  ClaudeRuntimeEvent,
} from './types.ts';

interface PendingInteraction {
  type: 'permission' | 'question';
  signal: AbortSignal;
  removeAbortListener: () => void;
  resolve: (result: ClaudePermissionResult) => void;
  permissionSuggestions?: unknown[] | undefined;
  questionInput?: Record<string, unknown> | undefined;
}

const DEFAULT_STARTUP_TIMEOUT_MS = 60_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 15_000;

export function createClaudeRuntime(
  config: ClaudeRuntimeConfig,
  dependencies: ClaudeRuntimeDependencies = sdkRuntimeDependencies,
): ClaudeRuntime {
  return new OwnedClaudeRuntime(config, dependencies);
}

/**
 * The environment the driven CLI runs in, with Herdr's markers taken out.
 *
 * The gateway usually runs inside a Herdr pane, so its own environment names that pane — and the
 * CLI Crook drives is a child of the gateway, not of any pane. Claude Code's Herdr integration
 * hook reads `HERDR_PANE_ID` and reports "this session lives in that pane", so an inherited marker
 * made every Crook-owned agent announce itself to Herdr as running in the *gateway's* pane. That
 * ghost outlives the takeover: when the agent's own session id later rotates — `/clear`, a
 * compaction, a resume — the gateway's pane is the only place Herdr still reports the bound
 * session, discovery repoints the binding onto it, and the conversation's terminal and observer
 * both follow it into a pane that has no agent at all.
 *
 * The same reasoning strips the same variables for the terminal's pty; see `childEnvironment` in
 * the gateway's `terminal/session.ts`.
 */
export function agentEnvironment(
  source: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(source)) {
    if (key.startsWith('HERDR_')) continue;
    env[key] = value;
  }
  return env;
}

class OwnedClaudeRuntime implements ClaudeRuntime {
  readonly sessionId: string;
  private canonicalCwd: string | null = null;
  private preflightPromise: Promise<void> | null = null;
  private adoptingUnstartedSession = false;
  private query: ClaudeQuery | null = null;
  private readonly prompts = new AsyncPromptQueue();
  private readonly interactions = new Map<string, PendingInteraction>();
  private emit: ((event: ClaudeRuntimeEvent) => void) | null = null;
  private consuming: Promise<void> | null = null;
  private started = false;
  private closing = false;

  constructor(
    private readonly config: ClaudeRuntimeConfig,
    private readonly dependencies: ClaudeRuntimeDependencies,
  ) {
    this.sessionId = config.sessionId ?? dependencies.createSessionId();
  }

  get cwd(): string {
    return this.canonicalCwd ?? this.config.cwd;
  }

  preflight(): Promise<void> {
    this.preflightPromise ??= this.performPreflight();
    return this.preflightPromise;
  }

  async history(): Promise<ClaudeHistoryEntry[]> {
    // A session Crook allocated itself has no prior transcript, and neither does one adopted from a
    // CLI that was never prompted. Both are decided by preflight, so run it first.
    await this.preflight();
    if (!this.config.sessionId || this.adoptingUnstartedSession) return [];
    return this.dependencies.getSessionHistory(this.config.sessionId, {
      cwd: this.cwd,
      ...(this.config.claudeConfigDir ? { claudeConfigDir: this.config.claudeConfigDir } : {}),
    });
  }

  async start(emit: (event: ClaudeRuntimeEvent) => void): Promise<void> {
    if (this.started) throw new Error('Claude runtime has already started');
    if (this.closing) throw new Error('Claude runtime is closed');
    this.started = true;
    this.emit = emit;
    await this.preflight();
    if (this.closing) throw new Error('Claude runtime is closed');

    let initializedResolve = () => {};
    let initializedReject = (_error: unknown) => {};
    const initialized = new Promise<void>((resolve, reject) => {
      initializedResolve = resolve;
      initializedReject = reject;
    });
    const env = agentEnvironment(this.config.env ?? process.env);
    if (this.config.claudeConfigDir) env.CLAUDE_CONFIG_DIR = this.config.claudeConfigDir;
    this.query = this.dependencies.query({
      prompt: this.prompts,
      options: {
        cwd: this.cwd,
        ...(this.config.sessionId && !this.adoptingUnstartedSession
          ? { resume: this.config.sessionId }
          : { sessionId: this.sessionId }),
        ...(this.config.model ? { model: this.config.model } : {}),
        // `canUseTool` stays wired either way: the CLI simply stops consulting it, so nothing has
        // to change about how interactions are surfaced when permissions are not bypassed.
        ...(this.config.bypassPermissions
          ? { permissionMode: 'bypassPermissions' as const, allowDangerouslySkipPermissions: true }
          : {}),
        ...(this.config.pathToClaudeCodeExecutable
          ? { pathToClaudeCodeExecutable: this.config.pathToClaudeCodeExecutable }
          : {}),
        ...(this.config.executable ? { executable: this.config.executable } : {}),
        ...(this.config.executableArgs ? { executableArgs: this.config.executableArgs } : {}),
        env,
        ...(this.config.settingSources ? { settingSources: this.config.settingSources } : {}),
        ...(this.config.settings ? { settings: this.config.settings } : {}),
        includePartialMessages: true,
        persistSession: true,
        canUseTool: (tool, input, options) => this.canUseTool(tool, input, options),
      },
    });
    // Nothing else awaits the consume loop until shutdown, and every path that throws out of it
    // has already emitted `runtime.error`, so swallow here rather than leaving an unhandled
    // rejection behind once startup stops being the thing that observes it.
    this.consuming = this.consume(initializedResolve, initializedReject).catch(() => {});
    // A rejection here is still delivered to the race below; the handler only marks it observed so
    // that a readiness win does not leave the loser looking unhandled.
    initialized.catch(() => {});
    const ready = this.query.ready?.() ?? initialized;
    ready.catch(() => {});
    try {
      await withTimeout(
        Promise.race([ready, initialized]),
        this.config.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS,
        'Claude runtime initialization timed out',
      );
    } catch (error) {
      await this.close().catch(() => {});
      throw error;
    }
  }

  async sendPrompt(text: string, id = this.dependencies.createSessionId()): Promise<void> {
    if (!this.started || !this.query) throw new Error('Claude runtime is not started');
    if (this.closing) throw new Error('Claude runtime is closed');
    if (!text.trim()) throw new Error('Claude prompt cannot be empty');
    await this.prompts.push({ id, text });
  }

  async answerInteraction(id: string, answer: ClaudeInteractionAnswer): Promise<void> {
    const pending = this.interactions.get(id);
    if (!pending) throw new Error(`Claude interaction not found: ${id}`);
    if (pending.type !== answer.type) throw new Error(`Claude interaction type mismatch: ${id}`);
    this.interactions.delete(id);
    pending.removeAbortListener();
    if (answer.type === 'permission') {
      if (answer.response === 'deny') {
        pending.resolve({ behavior: 'deny', message: 'Denied by user', interrupt: false });
      } else {
        pending.resolve({
          behavior: 'allow',
          ...(answer.response === 'allow_always' && pending.permissionSuggestions?.length
            ? { updatedPermissions: pending.permissionSuggestions }
            : {}),
        });
      }
      this.emit?.({
        type: 'interaction.resolved',
        id,
        outcome: 'answered',
        answer: answer.response,
      });
      return;
    }

    const questions = parseQuestions(pending.questionInput ?? {});
    const answers = Object.fromEntries(
      questions.map((question, index) => [
        question.prompt,
        (answer.answers[index] ?? [])
          .map(value => question.options.find(option => option.id === value)?.label ?? value)
          .join(', '),
      ]),
    );
    pending.resolve({
      behavior: 'allow',
      updatedInput: { ...pending.questionInput, answers },
    });
    this.emit?.({ type: 'interaction.resolved', id, outcome: 'answered', answer: null });
  }

  async interrupt(): Promise<void> {
    if (!this.query || this.closing) throw new Error('Claude runtime is not active');
    await this.query.interrupt();
  }

  async close(): Promise<void> {
    if (this.closing) {
      await this.verifyClosed();
      return;
    }
    this.closing = true;
    this.prompts.close(new Error('Claude runtime closed before prompt delivery'));
    for (const [id, pending] of this.interactions) {
      pending.removeAbortListener();
      pending.resolve({ behavior: 'deny', message: 'Claude runtime closed', interrupt: true });
      this.emit?.({ type: 'interaction.resolved', id, outcome: 'expired', answer: null });
    }
    this.interactions.clear();
    await this.verifyClosed();
  }

  private async verifyClosed(): Promise<void> {
    const query = this.query;
    query?.close();
    const shutdownTimeout = this.config.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
    if (this.consuming) {
      await withTimeout(
        this.consuming.catch(() => {}),
        shutdownTimeout,
        'Claude query did not close',
      );
    }
    if (query?.waitForExit) {
      await withTimeout(query.waitForExit(), shutdownTimeout, 'Claude process did not exit');
    }
  }

  private async performPreflight(): Promise<void> {
    this.canonicalCwd = await this.dependencies.canonicalize(this.config.cwd);
    if (!this.config.sessionId) return;
    const claudeConfigDir = this.config.claudeConfigDir ?? this.config.env?.CLAUDE_CONFIG_DIR;
    const configDirInput = claudeConfigDir ? { claudeConfigDir } : {};
    const info = await this.dependencies.getSessionInfo(this.config.sessionId, {
      cwd: this.canonicalCwd,
      ...configDirInput,
    });
    if (!info || info.sessionId !== this.config.sessionId) {
      // Claude writes a session transcript lazily, so a CLI that has not been prompted yet looks
      // identical to a session that never existed. Adopting it by ID is safe precisely because
      // there is no history to lose; a transcript filed under any other project means the session
      // is real and belongs elsewhere, and that still fails closed.
      if (this.config.adoptUnstartedSession) {
        const written = await this.dependencies.hasAnyTranscript(
          this.config.sessionId,
          configDirInput,
        );
        if (!written) {
          this.adoptingUnstartedSession = true;
          return;
        }
      }
      throw new Error(`Claude session not found: ${this.config.sessionId}`);
    }
    if (!info.cwd) throw new Error(`Claude session cwd is unavailable: ${this.config.sessionId}`);
    const sessionCwd = await this.dependencies.canonicalize(info.cwd);
    if (sessionCwd !== this.canonicalCwd) {
      throw new Error(
        `Claude session cwd mismatch: expected ${this.canonicalCwd}, received ${sessionCwd}`,
      );
    }
  }

  private async consume(
    onInitialized: () => void,
    onInitializationError: (error: unknown) => void,
  ) {
    const query = this.query;
    if (!query) return;
    let initialized = false;
    try {
      for await (const event of query) {
        if (event.type === 'session.started') {
          const eventCwd = await this.dependencies.canonicalize(event.cwd);
          if (event.sessionId !== this.sessionId) {
            throw new Error(
              `Claude started unexpected session: expected ${this.sessionId}, received ${event.sessionId}`,
            );
          }
          if (eventCwd !== this.cwd) {
            throw new Error(`Claude started in unexpected cwd: ${eventCwd}`);
          }
          initialized = true;
          onInitialized();
        }
        this.emit?.(event);
      }
      if (!initialized) {
        const error = new Error('Claude query exited before initialization');
        onInitializationError(error);
        if (!this.closing) {
          // Startup no longer waits for `session.started`, so an exit at this point can happen
          // after `start()` has already resolved. Report it the same way as any other runtime
          // failure rather than only rejecting a promise nobody is holding any more.
          this.emit?.({ type: 'runtime.error', message: error.message, recoverable: false });
          throw error;
        }
      }
    } catch (error) {
      if (!initialized) onInitializationError(error);
      if (!this.closing) {
        this.emit?.({ type: 'runtime.error', message: errorMessage(error), recoverable: false });
        throw error;
      }
    }
  }

  private canUseTool(
    toolName: string,
    input: Record<string, unknown>,
    options: ClaudeCanUseToolOptions,
  ): Promise<ClaudePermissionResult> {
    const id = options.requestId;
    if (this.closing) {
      return Promise.resolve({ behavior: 'deny', message: 'Claude runtime is closing' });
    }
    if (this.interactions.has(id)) {
      return Promise.resolve({ behavior: 'deny', message: 'Duplicate permission request' });
    }
    return new Promise(resolve => {
      const expire = () => {
        const pending = this.interactions.get(id);
        if (!pending) return;
        this.interactions.delete(id);
        pending.removeAbortListener();
        resolve({ behavior: 'deny', message: 'Permission request expired', interrupt: true });
        this.emit?.({ type: 'interaction.resolved', id, outcome: 'expired', answer: null });
      };
      options.signal.addEventListener('abort', expire, { once: true });
      const base = {
        signal: options.signal,
        removeAbortListener: () => options.signal.removeEventListener('abort', expire),
        resolve,
      };
      if (toolName === 'AskUserQuestion') {
        const questions = parseQuestions(input);
        if (questions.length === 0) {
          base.removeAbortListener();
          resolve({ behavior: 'deny', message: 'Invalid AskUserQuestion input' });
          return;
        }
        this.interactions.set(id, { ...base, type: 'question', questionInput: input });
        this.emit?.({
          type: 'interaction.opened',
          interaction: { id, type: 'question', toolUseId: options.toolUseID, questions },
        });
        return;
      }
      const suggestions = options.suggestions ?? [];
      this.interactions.set(id, {
        ...base,
        type: 'permission',
        permissionSuggestions: suggestions,
      });
      this.emit?.({
        type: 'interaction.opened',
        interaction: {
          id,
          type: 'permission',
          toolName,
          toolUseId: options.toolUseID,
          input,
          prompt:
            options.title ?? `${options.displayName ?? displayName(toolName)} requires permission`,
          description: options.description ?? null,
          canAllowAlways: suggestions.length > 0,
        },
      });
    });
  }
}

class AsyncPromptQueue implements AsyncIterable<ClaudePromptMessage> {
  private readonly values: Array<{
    value: ClaudePromptMessage;
    resolve: () => void;
    reject: (error: unknown) => void;
  }> = [];
  private readonly readers: Array<(value: IteratorResult<ClaudePromptMessage>) => void> = [];
  private closed = false;

  push(value: ClaudePromptMessage): Promise<void> {
    if (this.closed) return Promise.reject(new Error('Claude prompt queue is closed'));
    return new Promise((resolve, reject) => {
      const reader = this.readers.shift();
      if (reader) {
        reader({ done: false, value });
        resolve();
      } else {
        this.values.push({ value, resolve, reject });
      }
    });
  }

  close(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const value of this.values.splice(0)) value.reject(error);
    for (const reader of this.readers.splice(0)) reader({ done: true, value: undefined });
  }

  [Symbol.asyncIterator](): AsyncIterator<ClaudePromptMessage> {
    return {
      next: () => {
        const queued = this.values.shift();
        if (queued) {
          queued.resolve();
          return Promise.resolve({ done: false as const, value: queued.value });
        }
        if (this.closed) return Promise.resolve({ done: true as const, value: undefined });
        return new Promise(resolve => this.readers.push(resolve));
      },
    };
  }
}

function parseQuestions(input: Record<string, unknown>) {
  if (!Array.isArray(input.questions)) return [];
  return input.questions.flatMap((value, questionIndex) => {
    const question = record(value);
    if (!question || typeof question.question !== 'string') return [];
    const options = Array.isArray(question.options)
      ? question.options.flatMap((candidate, optionIndex) => {
          const option = record(candidate);
          return option && typeof option.label === 'string'
            ? [
                {
                  id: `${questionIndex}:${optionIndex}`,
                  label: option.label,
                  description: typeof option.description === 'string' ? option.description : null,
                },
              ]
            : [];
        })
      : [];
    return [
      {
        header: typeof question.header === 'string' ? question.header : 'Question',
        prompt: question.question,
        options,
        multiple: question.multiSelect === true,
      },
    ];
  });
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function displayName(value: string): string {
  return value.replace(/[_-]+/g, ' ').replace(/\b\w/g, character => character.toUpperCase());
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function withTimeout<T>(
  promise: Promise<T>,
  milliseconds: number,
  message: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), milliseconds);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
