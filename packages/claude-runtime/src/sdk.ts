import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  getSessionInfo,
  getSessionMessages,
  type PermissionResult,
  query,
  type SDKMessage,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import type {
  ClaudeContentBlock,
  ClaudeHistoryEntry,
  ClaudePromptMessage,
  ClaudeQuery,
  ClaudeRuntimeDependencies,
  ClaudeRuntimeEvent,
  ClaudeStreamDelta,
} from './types.ts';

let configDirectoryOperation = Promise.resolve();

export const sdkRuntimeDependencies: ClaudeRuntimeDependencies = {
  query(input) {
    let processExit: Promise<void> | undefined;
    const sdkQuery = query({
      prompt: sdkPrompts(input.prompt, input.options.sessionId ?? input.options.resume),
      options: {
        cwd: input.options.cwd,
        ...(input.options.sessionId ? { sessionId: input.options.sessionId } : {}),
        ...(input.options.resume ? { resume: input.options.resume } : {}),
        ...(input.options.model ? { model: input.options.model } : {}),
        ...(input.options.permissionMode ? { permissionMode: input.options.permissionMode } : {}),
        ...(input.options.allowDangerouslySkipPermissions
          ? { allowDangerouslySkipPermissions: true }
          : {}),
        ...(input.options.pathToClaudeCodeExecutable
          ? { pathToClaudeCodeExecutable: input.options.pathToClaudeCodeExecutable }
          : {}),
        ...(input.options.executable ? { executable: input.options.executable } : {}),
        ...(input.options.executableArgs ? { executableArgs: input.options.executableArgs } : {}),
        ...(input.options.env ? { env: input.options.env } : {}),
        ...(input.options.settingSources ? { settingSources: input.options.settingSources } : {}),
        ...(input.options.settings ? { settings: input.options.settings } : {}),
        includePartialMessages: true,
        persistSession: true,
        canUseTool: async (toolName, toolInput, options) =>
          (await input.options.canUseTool(toolName, toolInput, options)) as PermissionResult,
        spawnClaudeCodeProcess(options) {
          const child = spawn(options.command, options.args, {
            cwd: options.cwd,
            env: definedEnvironment(options.env),
            signal: options.signal,
            stdio: ['pipe', 'pipe', 'pipe'],
          });
          processExit = new Promise((resolve, reject) => {
            child.once('exit', () => resolve());
            child.once('error', error => {
              if (error.name === 'AbortError') resolve();
              else reject(error);
            });
          });
          return child;
        },
      },
    });
    return {
      async *[Symbol.asyncIterator]() {
        const streams: StreamMessages = new Map();
        for await (const message of sdkQuery) {
          for (const event of normalizeSdkMessage(message, streams)) yield event;
        }
      },
      async interrupt() {
        await sdkQuery.interrupt();
      },
      close() {
        sdkQuery.close();
      },
      async waitForExit() {
        await processExit;
      },
      async ready() {
        await sdkQuery.initializationResult();
      },
    } satisfies ClaudeQuery;
  },
  getSessionInfo(sessionId, input) {
    return withConfigDirectory(input.claudeConfigDir, async () => {
      const info = await getSessionInfo(sessionId, { dir: input.cwd });
      return info ? { sessionId: info.sessionId, cwd: info.cwd } : undefined;
    });
  },
  async hasAnyTranscript(sessionId, input) {
    const projects = join(
      input.claudeConfigDir ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'),
      'projects',
    );
    let entries: string[];
    try {
      entries = await readdir(projects);
    } catch {
      // Without a readable projects directory Crook cannot prove the session is unwritten, so
      // treat it as written and let the caller fail closed.
      return true;
    }
    for (const entry of entries) {
      const exists = await stat(join(projects, entry, `${sessionId}.jsonl`)).then(
        () => true,
        () => false,
      );
      if (exists) return true;
    }
    return false;
  },
  getSessionHistory(sessionId, input) {
    return withConfigDirectory(input.claudeConfigDir, async () => {
      let messages: Awaited<ReturnType<typeof getSessionMessages>>;
      try {
        messages = await getSessionMessages(sessionId, { dir: input.cwd });
      } catch {
        // A transcript Crook cannot read is a missing backfill, not a failed handoff. The agent
        // itself resumed fine and the live stream still works, so degrade to an empty history
        // rather than refusing to adopt the session.
        return [];
      }
      return messages.flatMap(message => historyEntries(message));
    });
  },
  canonicalize: realpath,
  createSessionId: randomUUID,
};

function historyEntries(message: {
  type: 'user' | 'assistant' | 'system';
  uuid: string;
  message: unknown;
  parent_tool_use_id: string | null;
}): ClaudeHistoryEntry[] {
  if (message.type === 'assistant') {
    const api = record(message.message);
    const content = api?.content;
    return [
      {
        type: 'assistant',
        event: {
          type: 'assistant.message',
          // The API message id, exactly as the live path reports it, so a replayed turn and a
          // streamed one resolve to the same parts. The record's own `uuid` is per transcript
          // line, and the CLI writes one line per content block, so it cannot identify the turn.
          id: typeof api?.id === 'string' ? api.id : String(message.uuid),
          parentToolUseId: message.parent_tool_use_id,
          blocks: Array.isArray(content) ? content.map(normalizeContentBlock) : [],
          error: null,
        },
      },
    ];
  }
  if (message.type !== 'user') return [];
  const content = record(message.message)?.content;
  const results = normalizeToolResults(content).filter(
    (event): event is Extract<ClaudeRuntimeEvent, { type: 'tool.result' }> =>
      event.type === 'tool.result',
  );
  // A user message carrying tool results is the transcript's way of closing out the assistant's
  // tool calls, not a turn the person typed. Only the text form is a real prompt.
  if (results.length > 0) return [{ type: 'tool_results', events: results }];
  const text = userText(content);
  if (!text) return [];
  return [
    {
      type: 'user',
      uuid: String(message.uuid),
      parentToolUseId: message.parent_tool_use_id,
      text,
    },
  ];
}

function userText(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .map(value => {
      const block = record(value);
      return block?.type === 'text' ? string(block.text) : '';
    })
    .join('')
    .trim();
}

async function* sdkPrompts(
  prompts: AsyncIterable<ClaudePromptMessage>,
  sessionId: string | undefined,
): AsyncIterable<SDKUserMessage> {
  for await (const prompt of prompts) {
    yield {
      type: 'user',
      message: { role: 'user', content: prompt.text },
      parent_tool_use_id: null,
      uuid: prompt.id as `${string}-${string}-${string}-${string}-${string}`,
      ...(sessionId ? { session_id: sessionId } : {}),
    };
  }
}

/**
 * The API message each in-flight assistant turn is streaming under, keyed by the subagent that owns
 * it so a main-thread turn and a concurrent subagent turn never share a slot.
 *
 * Every SDK message carries a `uuid`, but on a `stream_event` that uuid identifies the *event*, not
 * the message the event belongs to. Using it as the message identity gave each delta a fresh id, so
 * no delta ever found the block it was extending and the completed turn arrived as a second, empty
 * copy of every block. Only the API's own `msg_…` id is stable across a turn, and it is also what
 * the final message and the persisted transcript carry.
 */
type StreamMessages = Map<string, string>;

function normalizeSdkMessage(message: SDKMessage, streams: StreamMessages): ClaudeRuntimeEvent[] {
  if (message.type === 'assistant') {
    return [
      {
        type: 'assistant.message',
        id: message.message.id,
        parentToolUseId: message.parent_tool_use_id,
        blocks: message.message.content.map(normalizeContentBlock),
        error: message.error ?? null,
      },
    ];
  }
  if (message.type === 'stream_event') {
    const key = message.parent_tool_use_id ?? '';
    const raw = record(message.event);
    if (raw?.type === 'message_start') {
      const started = record(raw.message)?.id;
      if (typeof started === 'string') streams.set(key, started);
    }
    const event = normalizeStreamEvent(message.event);
    const messageId = streams.get(key);
    // A stream whose `message_start` was never seen cannot be attributed to a message, and a part
    // minted under a guessed id is worse than none: the completed message still delivers every
    // block, so dropping the partial only costs the incremental render of that one turn.
    return event && messageId
      ? [
          {
            type: 'assistant.stream',
            messageId,
            parentToolUseId: message.parent_tool_use_id,
            event,
          },
        ]
      : [];
  }
  if (message.type === 'user') return normalizeToolResults(message.message.content);
  if (message.type === 'result') {
    return [
      {
        type: 'result',
        success: message.subtype === 'success' && !message.is_error,
        errors: message.subtype === 'success' ? [] : message.errors,
        usage: {
          input: message.usage.input_tokens,
          output: message.usage.output_tokens,
          cacheRead: message.usage.cache_read_input_tokens ?? 0,
          cacheWrite: message.usage.cache_creation_input_tokens ?? 0,
          costUsd: message.total_cost_usd,
        },
      },
    ];
  }
  if (message.type === 'system' && message.subtype === 'init') {
    return [
      {
        type: 'session.started',
        sessionId: message.session_id,
        cwd: message.cwd,
        model: message.model || null,
      },
    ];
  }
  if (message.type === 'system' && message.subtype === 'session_state_changed') {
    return [{ type: 'status.changed', status: message.state }];
  }
  return [];
}

function normalizeContentBlock(value: unknown): ClaudeContentBlock {
  const block = record(value);
  if (block?.type === 'text') return { type: 'text', text: string(block.text) };
  if (block?.type === 'thinking') return { type: 'thinking', thinking: string(block.thinking) };
  if (block?.type === 'tool_use') {
    return {
      type: 'tool_use',
      id: string(block.id),
      name: string(block.name),
      input: record(block.input) ?? {},
    };
  }
  return { type: 'unknown', name: string(block?.type) || 'unknown', value };
}

function normalizeStreamEvent(
  value: unknown,
): Extract<ClaudeRuntimeEvent, { type: 'assistant.stream' }>['event'] | null {
  const event = record(value);
  if (event?.type === 'message_start') return { type: 'message_start' };
  const index = number(event?.index);
  if (index === null) return null;
  if (event?.type === 'content_block_start') {
    return { type: 'block_start', index, block: normalizeContentBlock(event.content_block) };
  }
  if (event?.type === 'content_block_stop') return { type: 'block_stop', index };
  if (event?.type !== 'content_block_delta') return null;
  return { type: 'block_delta', index, delta: normalizeDelta(event.delta) };
}

function normalizeDelta(value: unknown): ClaudeStreamDelta {
  const delta = record(value);
  if (delta?.type === 'text_delta') return { type: 'text', text: string(delta.text) };
  if (delta?.type === 'thinking_delta') return { type: 'thinking', text: string(delta.thinking) };
  if (delta?.type === 'input_json_delta') {
    return { type: 'input_json', partialJson: string(delta.partial_json) };
  }
  return { type: 'unknown', value };
}

function normalizeToolResults(content: unknown): ClaudeRuntimeEvent[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap(value => {
    const block = record(value);
    if (block?.type !== 'tool_result') return [];
    const output = outputText(block.content);
    return [
      {
        type: 'tool.result' as const,
        toolUseId: string(block.tool_use_id),
        output: block.is_error === true ? null : output,
        error: block.is_error === true ? output : null,
      },
    ];
  });
}

function outputText(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return value === undefined ? null : JSON.stringify(value);
  const text = value
    .map(item => {
      const block = record(item);
      return block?.type === 'text' ? string(block.text) : JSON.stringify(item);
    })
    .join('\n');
  return text || null;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function string(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function number(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) ? value : null;
}

function definedEnvironment(env: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

function withConfigDirectory<T>(
  directory: string | undefined,
  operation: () => Promise<T>,
): Promise<T> {
  const result = configDirectoryOperation.then(async () => {
    if (directory === undefined) return operation();
    const previous = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = directory;
    try {
      return await operation();
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = previous;
    }
  });
  configDirectoryOperation = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}
