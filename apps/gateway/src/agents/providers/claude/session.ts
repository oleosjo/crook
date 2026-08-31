import type {
  ClaudeHistoryEntry,
  ClaudeInteractionAnswer,
  ClaudeRuntime,
  ClaudeRuntimeEvent,
} from '@crook/claude-runtime';
import { PromptDeliveryError } from '../../../adapters/types.ts';
import type {
  AgentSession,
  HistoryPage,
  InteractionAnswer,
  ProviderEvent,
  ProviderPromptInput,
  ProviderResumeCursor,
  StopReason,
} from '../../types.ts';
import { ClaudeEventNormalizer } from './normalize.ts';

/**
 * Turns projected per history page. Sized so a typical adopted session arrives whole while a long
 * one still opens on the recent turns instead of on thousands of parts nobody scrolled to.
 */
const HISTORY_PAGE = 50;

export class ClaudeAgentSession implements AgentSession {
  private emit: ((event: ProviderEvent) => void) | null = null;
  private readonly normalizer: ClaudeEventNormalizer;
  private transcript: ClaudeHistoryEntry[] | null = null;
  /** Index of the oldest transcript entry projected so far; entries before it are unread. */
  private projectedFrom = 0;

  constructor(
    private readonly runtime: ClaudeRuntime,
    input: {
      conversationId: string;
      cwd: string;
      title?: string | undefined;
      model?: string | undefined;
    },
  ) {
    this.normalizer = new ClaudeEventNormalizer(input);
  }

  get id(): string {
    return this.runtime.sessionId;
  }

  async start(emit: (event: ProviderEvent) => void): Promise<void> {
    this.emit = emit;
    await this.runtime.start(event => this.handleRuntimeEvent(event));
    // Claude only emits its `init` message once it has been prompted, so the normalizer's `idle`
    // never arrives for a session that nobody has spoken to yet. Reporting it here is what takes
    // the conversation out of `starting`; an adopted or restored session is genuinely idle at the
    // moment its runtime finishes handshaking, and the later `session.started` repeats the same
    // status harmlessly.
    emit({ type: 'status.changed', status: 'idle' });
  }

  async hydrate(): Promise<void> {}

  /**
   * Projects the most recent page of the resumed session's transcript.
   *
   * Resuming restores the agent's context but replays nothing, so without this an adopted
   * conversation opens on "No conversation yet" even though the model remembers every turn. The
   * whole transcript is read once and paged from memory: the CLI holds it anyway, and it makes the
   * remaining count exact rather than a guess that has to be corrected once the user pages back.
   */
  async initialHistory(): Promise<HistoryPage> {
    if (this.transcript) return { events: [], remaining: this.projectedFrom };
    const transcript = await this.runtime.history();
    this.transcript = transcript;
    this.projectedFrom = Math.max(0, transcript.length - HISTORY_PAGE);
    return {
      events: this.normalizer.history(transcript.slice(this.projectedFrom)),
      remaining: this.projectedFrom,
    };
  }

  async earlierHistory(): Promise<HistoryPage> {
    const transcript = this.transcript;
    if (!transcript || this.projectedFrom === 0) return { events: [], remaining: 0 };
    const from = Math.max(0, this.projectedFrom - HISTORY_PAGE);
    const events = this.normalizer.history(transcript.slice(from, this.projectedFrom));
    this.projectedFrom = from;
    return { events, remaining: from };
  }

  async sendPrompt(input: ProviderPromptInput): Promise<void> {
    if (input.attachments?.length) {
      throw new PromptDeliveryError('Claude attachments are not supported', 'not_sent');
    }
    await this.runtime.sendPrompt(input.text, input.client_prompt_id);
  }

  async answerInteraction(id: string, answer: InteractionAnswer): Promise<void> {
    await this.runtime.answerInteraction(id, answer as ClaudeInteractionAnswer);
  }

  async interrupt(): Promise<void> {
    await this.runtime.interrupt();
  }

  async stop(_reason: StopReason): Promise<void> {
    await this.runtime.close();
  }

  resumeCursor(): ProviderResumeCursor {
    return { version: 1, value: { sessionId: this.runtime.sessionId } };
  }

  private handleRuntimeEvent(event: ClaudeRuntimeEvent): void {
    if (!this.emit) return;
    for (const normalized of this.normalizer.normalize(event)) this.emit(normalized);
  }
}
