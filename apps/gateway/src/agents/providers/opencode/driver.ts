import type {
  AgentDriver,
  AgentInstance,
  AgentSession,
  SessionResume,
  SessionStart,
} from '../../types.ts';
import {
  defaultOpenCodeDependencies,
  OpenCodeSession,
  type OpenCodeSessionDependencies,
} from './session.ts';

export interface OpenCodeDriverConfig {
  id?: string | undefined;
  continuationKey?: string | undefined;
  bin?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  dependencies?: Partial<OpenCodeSessionDependencies> | undefined;
}

export class OpenCodeDriver implements AgentDriver {
  readonly kind = 'opencode' as const;

  createInstance(config: unknown): AgentInstance {
    const value = parseConfig(config);
    return new OpenCodeInstance(value);
  }
}

export class OpenCodeInstance implements AgentInstance {
  readonly id: string;
  readonly continuationKey: string;

  private readonly bin: string;
  private readonly env: NodeJS.ProcessEnv | undefined;
  private readonly dependencies: OpenCodeSessionDependencies;

  constructor(config: OpenCodeDriverConfig = {}) {
    this.id = config.id?.trim() || 'default';
    this.continuationKey = config.continuationKey?.trim() || 'opencode-session';
    this.bin = config.bin?.trim() || process.env.OPENCODE_BIN || 'opencode';
    this.env = config.env;
    this.dependencies = { ...defaultOpenCodeDependencies(), ...config.dependencies };
  }

  createSession(input: SessionStart): Promise<AgentSession> {
    return OpenCodeSession.open({
      ...input,
      bin: this.bin,
      env: this.env,
      dependencies: this.dependencies,
    });
  }

  resumeSession(input: SessionResume): Promise<AgentSession> {
    return OpenCodeSession.open({
      ...input,
      bin: this.bin,
      env: this.env,
      dependencies: this.dependencies,
    });
  }
}

function parseConfig(config: unknown): OpenCodeDriverConfig {
  if (config === undefined || config === null) return {};
  if (typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('OpenCode driver config must be an object');
  }
  return config as OpenCodeDriverConfig;
}
