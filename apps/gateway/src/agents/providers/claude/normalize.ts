import type {
  ClaudeContentBlock,
  ClaudeHistoryEntry,
  ClaudeRuntimeEvent,
} from '@crook/claude-runtime';
import type { ConversationId, TokenUsage } from '@crook/shared';
import type { ConversationUpsert, PartUpsert } from '../../../adapters/types.ts';
import type { ProviderEvent } from '../../types.ts';

interface ClaudeNormalizerOptions {
  conversationId: ConversationId;
  cwd: string;
  title?: string | undefined;
  model?: string | undefined;
}

/**
 * What the stream opened for one API message, so a completed block can be matched back to it.
 *
 * `nextIndex` is the first index no streamed block occupies. Blocks that match nothing take it, so
 * an unmatched block becomes a part of its own rather than landing on top of an unrelated one.
 */
interface StreamedMessage {
  blocks: Array<{ id: string; type: PartUpsert['type']; callId: string | null; claimed: boolean }>;
  nextIndex: number;
}

export class ClaudeEventNormalizer {
  private readonly tools = new Map<string, PartUpsert & { type: 'tool' }>();
  private readonly pendingToolResults = new Map<
    string,
    { output: string | null; error: string | null }
  >();
  private readonly streamParts = new Map<string, PartUpsert>();
  private readonly messages = new Map<string, StreamedMessage>();
  private readonly children = new Set<ConversationId>();
  private model: string | null;
  // Held the same way as `model`: the run that reported it is over by the time anything else
  // upserts the conversation, so an upsert that did not carry it forward would erase it.
  private tokens: TokenUsage | null = null;

  constructor(private readonly options: ClaudeNormalizerOptions) {
    this.model = options.model ?? null;
  }

  normalize(event: ClaudeRuntimeEvent): ProviderEvent[] {
    switch (event.type) {
      case 'session.started':
        this.model = event.model;
        return [
          { type: 'conversation.upserted', conversation: this.conversation() },
          {
            type: 'resume.updated',
            cursor: { version: 1, value: { sessionId: event.sessionId } },
          },
          { type: 'status.changed', status: 'idle' },
        ];
      case 'status.changed':
        return [
          {
            type: 'status.changed',
            status:
              event.status === 'running'
                ? 'working'
                : event.status === 'requires_action'
                  ? 'blocked'
                  : 'idle',
          },
        ];
      case 'assistant.message':
        return this.assistantMessage(event);
      case 'assistant.stream':
        return this.streamEvent(event);
      case 'tool.result':
        return this.toolResult(event.toolUseId, event.output, event.error);
      case 'interaction.opened':
        return this.interactionOpened(event.interaction);
      case 'interaction.resolved':
        return [
          {
            type: 'interaction.resolved',
            id: event.id,
            outcome: {
              state: event.outcome,
              ...(event.answer ? { answeredWith: event.answer } : {}),
            },
          },
        ];
      case 'result': {
        this.tokens = {
          input: event.usage.input,
          output: event.usage.output,
          cache_read: event.usage.cacheRead,
          cache_write: event.usage.cacheWrite,
          context_used: event.usage.input + event.usage.cacheRead + event.usage.cacheWrite,
          context_limit: contextLimitForModel(this.model),
          cost_usd: event.usage.costUsd,
        };
        const events: ProviderEvent[] = [
          { type: 'conversation.upserted', conversation: this.conversation() },
          { type: 'status.changed', status: event.success ? 'idle' : 'error' },
        ];
        if (!event.success) {
          events.push({
            type: 'runtime.error',
            message: event.errors.join('\n') || 'Claude execution failed',
            recoverable: true,
          });
        }
        return events;
      }
      case 'runtime.error':
        return [event];
    }
  }

  /**
   * Projects persisted transcript turns as parts.
   *
   * Assistant turns and tool results go through exactly the same path as the live stream, so a
   * backfilled part carries the same id — `${messageId}:${index}` — as the one streaming would
   * have produced. That is what makes the two safe to mix: if a turn is ever seen both ways, the
   * projector dedupes it instead of showing it twice.
   */
  history(entries: ClaudeHistoryEntry[]): ProviderEvent[] {
    const events: ProviderEvent[] = [];
    for (const entry of entries) {
      if (entry.type === 'assistant') {
        events.push(...this.assistantMessage(entry.event));
        continue;
      }
      if (entry.type === 'tool_results') {
        for (const result of entry.events) {
          events.push(...this.toolResult(result.toolUseId, result.output, result.error));
        }
        continue;
      }
      const conversationId = this.conversationIdFor(entry.parentToolUseId);
      events.push(...this.ensureConversation(conversationId));
      events.push({
        type: 'part.upserted',
        part: {
          id: `history:${entry.uuid}`,
          conversation_id: conversationId,
          message_id: entry.uuid,
          role: 'user',
          streaming: false,
          type: 'text',
          text: entry.text,
          format: 'markdown',
          language: null,
        },
      });
    }
    return events;
  }

  private assistantMessage(
    event: Extract<ClaudeRuntimeEvent, { type: 'assistant.message' }>,
  ): ProviderEvent[] {
    const conversationId = this.conversationIdFor(event.parentToolUseId);
    const events = this.ensureConversation(conversationId);
    // One API message reaches us as a separate completed message per content block, each carrying
    // that block at index 0, while the stream indexes blocks across the whole message. Rather than
    // assume the two agree, a completed block claims the streamed block it belongs to and reuses
    // its id, so a block, its completed form, and its transcript replay are one part instead of
    // three. Without this a turn rendered twice: an empty streaming ghost stuck mid-flight, and
    // the real content beside it.
    for (const block of event.blocks) {
      const part = this.partForBlock(conversationId, event.id, this.claim(event.id, block), block);
      this.streamParts.set(part.id, part);
      events.push({ type: 'part.upserted', part });
    }
    if (event.error) {
      events.push({ type: 'runtime.error', message: event.error, recoverable: true });
    }
    return events;
  }

  private streamEvent(
    event: Extract<ClaudeRuntimeEvent, { type: 'assistant.stream' }>,
  ): ProviderEvent[] {
    if (event.event.type === 'message_start')
      return [{ type: 'status.changed', status: 'working' }];
    const conversationId = this.conversationIdFor(event.parentToolUseId);
    const events = this.ensureConversation(conversationId);
    const id = `${event.messageId}:${event.event.index}`;
    if (event.event.type === 'block_start') {
      const part = this.partForBlock(conversationId, event.messageId, id, event.event.block, true);
      // The stream carries the API's own block index, which is the authority on where a block sits
      // in its message; the completed per-block messages have lost it. Recording what was opened
      // is what lets them find their way back.
      const message = this.messages.get(event.messageId) ?? { blocks: [], nextIndex: 0 };
      message.blocks.push({
        id,
        type: part.type,
        callId: part.type === 'tool' ? part.call_id : null,
        claimed: false,
      });
      message.nextIndex = Math.max(message.nextIndex, event.event.index + 1);
      this.messages.set(event.messageId, message);
      this.streamParts.set(id, part);
      events.push({ type: 'part.upserted', part });
      return events;
    }
    const current = this.streamParts.get(id);
    if (!current) return events;
    if (event.event.type === 'block_stop') {
      const part = { ...current, streaming: false } as PartUpsert;
      this.streamParts.set(id, part);
      events.push({ type: 'part.upserted', part });
      return events;
    }
    const delta = event.event.delta;
    let part = current;
    if (current.type === 'text' && delta.type === 'text') {
      part = { ...current, text: current.text + delta.text };
    } else if (current.type === 'thinking' && delta.type === 'thinking') {
      part = { ...current, text: current.text + delta.text };
    }
    this.streamParts.set(id, part);
    events.push({ type: 'part.upserted', part });
    return events;
  }

  private toolResult(
    toolUseId: string,
    output: string | null,
    error: string | null,
  ): ProviderEvent[] {
    const tool = this.tools.get(toolUseId);
    if (!tool) {
      this.pendingToolResults.set(toolUseId, { output, error });
      return [];
    }
    const part: typeof tool = {
      ...tool,
      status: error ? 'error' : 'completed',
      output,
      error,
      streaming: false,
      ended_at: Date.now(),
    };
    this.tools.set(toolUseId, part);
    return [{ type: 'part.upserted', part }];
  }

  private interactionOpened(
    interaction: Extract<ClaudeRuntimeEvent, { type: 'interaction.opened' }>['interaction'],
  ): ProviderEvent[] {
    if (interaction.type === 'question') {
      return [
        { type: 'status.changed', status: 'blocked' },
        {
          type: 'interaction.opened',
          interaction: {
            id: interaction.id,
            conversationId: this.options.conversationId,
            type: 'question',
            questions: interaction.questions.map(question => ({
              header: question.header,
              prompt: question.prompt,
              options: question.options.map(option => ({ id: option.id, label: option.label })),
              multiple: question.multiple,
              custom: true,
            })),
          },
        },
      ];
    }
    return [
      { type: 'status.changed', status: 'blocked' },
      {
        type: 'interaction.opened',
        interaction: {
          id: interaction.id,
          conversationId: this.options.conversationId,
          type: 'permission',
          part: {
            id: `permission:${interaction.id}`,
            conversation_id: this.options.conversationId,
            message_id: null,
            role: 'assistant',
            streaming: false,
            type: 'permission',
            permission_id: interaction.id,
            prompt: interaction.prompt,
            detail: interaction.description ?? JSON.stringify(interaction.input, null, 2),
            detail_format: 'code',
            options: [
              { id: 'allow_once', label: 'Allow once', tone: 'affirm' },
              ...(interaction.canAllowAlways
                ? ([{ id: 'allow_always', label: 'Always allow', tone: 'secondary' }] as const)
                : []),
              { id: 'deny', label: 'Deny', tone: 'reject' },
            ],
            choices: [],
            state: 'pending',
            answered_with: null,
            call_id: interaction.toolUseId,
            expires_at: null,
          },
        },
      },
    ];
  }

  /**
   * Resolves the part id a completed block belongs to.
   *
   * A tool block is matched by its own `toolu_…` id, which is exact. Anything else is matched to
   * the first unclaimed streamed block of the same type — position within a type, not position
   * overall, so a reordered or missing completed message cannot shift the rest onto each other's
   * parts. A block that matches nothing takes a fresh index: showing it twice is a cosmetic bug,
   * while dropping a completed block on top of an unrelated one silently rewrites the transcript.
   *
   * With no stream to claim from — a transcript replay, or a stream that never arrived — every
   * block falls through to a fresh index, which numbers them 0, 1, 2… exactly as the stream would
   * have. That is what keeps a backfilled turn and a live one the same part.
   */
  private claim(messageId: string, block: ClaudeContentBlock): string {
    const message = this.messages.get(messageId) ?? { blocks: [], nextIndex: 0 };
    this.messages.set(messageId, message);
    const type = partTypeForBlock(block);
    const match = message.blocks.find(streamed => {
      if (streamed.claimed) return false;
      if (block.type === 'tool_use') return streamed.callId === block.id;
      return streamed.type === type;
    });
    if (match) {
      match.claimed = true;
      return match.id;
    }
    const id = `${messageId}:${message.nextIndex}`;
    message.nextIndex += 1;
    return id;
  }

  private partForBlock(
    conversationId: ConversationId,
    messageId: string,
    id: string,
    block: ClaudeContentBlock,
    streaming = false,
  ): PartUpsert {
    const base = {
      id,
      conversation_id: conversationId,
      message_id: messageId,
      role: 'assistant' as const,
      streaming,
    };
    if (block.type === 'text') {
      return { ...base, type: 'text', text: block.text, format: 'markdown', language: null };
    }
    if (block.type === 'thinking') return { ...base, type: 'thinking', text: block.thinking };
    if (block.type === 'tool_use') {
      const pending = this.pendingToolResults.get(block.id);
      const existing = this.tools.get(block.id);
      this.pendingToolResults.delete(block.id);
      const part: PartUpsert & { type: 'tool' } = {
        ...base,
        type: 'tool',
        call_id: block.id,
        tool: block.name,
        title: displayName(block.name),
        status: pending ? (pending.error ? 'error' : 'completed') : (existing?.status ?? 'running'),
        input: block.input,
        output: pending?.output ?? existing?.output ?? null,
        error: pending?.error ?? existing?.error ?? null,
        spawned_conversation_id:
          block.name === 'Task' || block.name === 'Agent' ? this.conversationIdFor(block.id) : null,
        started_at: existing?.started_at ?? Date.now(),
        ended_at: pending ? Date.now() : (existing?.ended_at ?? null),
      };
      this.tools.set(block.id, part);
      return part;
    }
    return {
      ...base,
      type: 'unknown',
      label: block.name,
      text: safeJson(block.value),
    };
  }

  private ensureConversation(conversationId: ConversationId): ProviderEvent[] {
    if (conversationId === this.options.conversationId || this.children.has(conversationId))
      return [];
    this.children.add(conversationId);
    return [
      {
        type: 'conversation.upserted',
        conversation: {
          ...this.conversation(),
          id: conversationId,
          parent_id: this.options.conversationId,
          root_id: this.options.conversationId,
          depth: 1,
          title: 'Claude subagent',
          agent: 'Claude',
          features: [],
        },
      },
    ];
  }

  private conversationIdFor(parentToolUseId: string | null): ConversationId {
    return parentToolUseId
      ? `${this.options.conversationId}:claude:${parentToolUseId}`
      : this.options.conversationId;
  }

  private conversation(): ConversationUpsert {
    return {
      id: this.options.conversationId,
      parent_id: null,
      root_id: this.options.conversationId,
      depth: 0,
      presentation: { label: 'Claude', icon: null },
      title: this.options.title ?? 'Claude',
      subtitle: null,
      agent: 'Claude',
      cwd: this.options.cwd,
      status: 'starting',
      attention: null,
      model: this.model,
      tokens: this.tokens,
      features: ['prompt.text', 'interrupt'],
    };
  }
}

/**
 * The window a run's usage should be read against, or null when the model id says nothing we know.
 *
 * A gauge with the wrong denominator is worse than no gauge, so anything unrecognised — a future
 * family, an alias, a proxy's own name — gets none. `[1m]` is Claude Code's own marker for the
 * long-context variant of a model; without it the session runs the standard 200k window.
 */
export function contextLimitForModel(model: string | null): number | null {
  if (!model) return null;
  const id = model.trim().toLowerCase();
  if (!/claude[-_]?(opus|sonnet|haiku)/.test(id)) return null;
  return /\[1m\]|-1m$/.test(id) ? 1_000_000 : 200_000;
}

function partTypeForBlock(block: ClaudeContentBlock): PartUpsert['type'] {
  if (block.type === 'text') return 'text';
  if (block.type === 'thinking') return 'thinking';
  if (block.type === 'tool_use') return 'tool';
  return 'unknown';
}

function displayName(value: string): string {
  return value.replace(/[_-]+/g, ' ').replace(/\b\w/g, character => character.toUpperCase());
}

function safeJson(value: unknown): string | null {
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}
