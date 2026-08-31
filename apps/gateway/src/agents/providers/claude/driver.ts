import {
  type ClaudeRuntime,
  type ClaudeRuntimeConfig,
  createClaudeRuntime,
} from '@crook/claude-runtime';
import type {
  AgentDriver,
  AgentInstance,
  AgentSession,
  SessionResume,
  SessionStart,
} from '../../types.ts';
import { ClaudeAgentSession } from './session.ts';

export interface ClaudeAgentInstanceConfig
  extends Omit<ClaudeRuntimeConfig, 'cwd' | 'sessionId' | 'model'> {
  id?: string | undefined;
  continuationKey?: string | undefined;
}

export type ClaudeRuntimeFactory = (config: ClaudeRuntimeConfig) => ClaudeRuntime;

export class ClaudeAgentDriver implements AgentDriver {
  readonly kind = 'claude' as const;

  constructor(private readonly runtimeFactory: ClaudeRuntimeFactory = createClaudeRuntime) {}

  createInstance(config: unknown): AgentInstance {
    return new ClaudeAgentInstance(parseConfig(config), this.runtimeFactory);
  }
}

class ClaudeAgentInstance implements AgentInstance {
  readonly id: string;
  readonly continuationKey: string;

  constructor(
    private readonly config: ClaudeAgentInstanceConfig,
    private readonly runtimeFactory: ClaudeRuntimeFactory,
  ) {
    this.id = config.id ?? 'default';
    this.continuationKey = config.continuationKey ?? 'claude-session-id';
  }

  async createSession(input: SessionStart): Promise<AgentSession> {
    const runtime = this.runtimeFactory(this.runtimeConfig(input));
    await runtime.preflight();
    return new ClaudeAgentSession(runtime, input);
  }

  async resumeSession(input: SessionResume): Promise<AgentSession> {
    const runtime = this.runtimeFactory({
      ...this.runtimeConfig(input),
      sessionId: input.nativeSessionId,
      // Adoption follows a Herdr-owned CLI that Crook has already fenced by pane, PID, and argv.
      // A CLI the user never prompted has no transcript to resume, and refusing it made a plain
      // "open Claude, move it to the phone" handoff fail.
      adoptUnstartedSession: true,
    });
    await runtime.preflight();
    return new ClaudeAgentSession(runtime, input);
  }

  private runtimeConfig(input: SessionStart): ClaudeRuntimeConfig {
    const { id: _id, continuationKey: _continuationKey, ...runtime } = this.config;
    return {
      ...runtime,
      cwd: input.cwd,
      ...(input.model ? { model: input.model } : {}),
      ...(input.bypassPermissions ? { bypassPermissions: true } : {}),
    };
  }
}

function parseConfig(config: unknown): ClaudeAgentInstanceConfig {
  if (config === undefined) return {};
  if (typeof config !== 'object' || config === null || Array.isArray(config)) {
    throw new Error('Claude agent instance config must be an object');
  }
  return config as ClaudeAgentInstanceConfig;
}
