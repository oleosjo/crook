import type { AgentStatus, Subscription } from '@crook/shared';
import type { HerdrObserverClient, HerdrSubscriptionScope } from './herdr-clients.ts';
import { type ProviderKind, sessionMatchesBinding } from './process-fence.ts';
import { boundTerminalPreview } from './terminal-preview.ts';

/**
 * Stands in when a pane reports neither an agent nor a terminal title. A pane running Crook's own
 * standby CLI mid-handoff looks exactly like this, so consumers treat it as "no title observed"
 * rather than as a title worth keeping.
 */
export const FALLBACK_PANE_TITLE = 'Terminal';

export interface HerdrObservation {
  paneId: string;
  terminalId: string;
  provider: string | null;
  label: string;
  title: string;
  cwd: string | null;
  status: AgentStatus;
  preview: string | null;
  previewRevision: number | null;
  previewTruncated: boolean;
  nativeSessionId: string | null;
  transferable: boolean;
  launchPending: boolean;
}

export interface HerdrObserverOptions {
  paneId: string;
  provider: ProviderKind;
  /**
   * The session the binding expects in this pane, so the offered transfer and the fence that has
   * to accept it are deciding on the same evidence. Omitted, any session both sides resolve counts.
   *
   * Read on every refresh rather than captured, because the binding moves underneath a live
   * observer: a provider that rotates its session id — which `/clear` does — has
   * `followRotatedSessions` repoint the binding at the new one while the pane, and so this
   * observer, stays exactly as it was. Held by value, the comparison below then measured every
   * observation against a session that no longer existed, and the transfer this class exists to
   * offer was withdrawn for the life of the process, silently, from a conversation that was
   * healthy in every other respect.
   */
  boundSessionId?: (() => string | undefined) | undefined;
  preview?: boolean | undefined;
  /** Shortest gap between two pane reads. Bursts collapse into one trailing refresh. */
  minRefreshIntervalMs?: number | undefined;
  /** How often an open chat re-reads its pane regardless of events. See {@link HerdrObserver}. */
  heartbeatIntervalMs?: number | undefined;
  /** Largest terminal preview published downstream, counted after trailing blanks are trimmed. */
  previewCharacterLimit?: number | undefined;
  onObservation?: ((observation: HerdrObservation) => void) | undefined;
  onError?: ((error: unknown) => void) | undefined;
  now?: (() => number) | undefined;
}

const DEFAULT_MIN_REFRESH_INTERVAL_MS = 400;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 1_000;
const DEFAULT_PREVIEW_CHARACTER_LIMIT = 6_000;

/**
 * Rows asked for when reading an at-rest agent's history. {@link boundTerminalPreview} is what
 * actually decides how much reaches the phone; this only stops a long-lived pane from shipping its
 * whole scrollback across the socket to be thrown away. Set well above what the character budget
 * can hold at any sane terminal width, so the budget is always the binding constraint.
 */
const PREVIEW_HISTORY_LINES = 200;

/**
 * Watches one Herdr pane and publishes what it sees.
 *
 * Refreshes are driven by Herdr's event stream, and — while a chat is actually open on this pane —
 * also by a heartbeat, because the event stream is not something to stake the view on. It has gone
 * silent twice now for reasons that had nothing to do with the pane (see
 * `createHerdrObserverClient` and the note in `discovery.ts`), and a scrape frozen mid-screen while
 * the terminal moves on is worse than no scrape: it reads as fact. The heartbeat costs one pane
 * read per second per open chat and makes freshness independent of whether events arrive at all.
 */
export class HerdrObserver {
  private previewEnabled: boolean;
  private stopped = false;
  private started = false;
  private refreshPromise: Promise<HerdrObservation> | null = null;
  /** The `previewEnabled` the in-flight refresh was issued under. See {@link startRefresh}. */
  private refreshPreview = false;
  private refreshSeq = 0;
  private publishedSeq = 0;
  private scheduledRefresh: Promise<HerdrObservation> | null = null;
  private scheduledTimer: ReturnType<typeof setTimeout> | null = null;
  private lastRefreshAt = 0;
  private removeListener: (() => void) | null = null;
  private latestValue: HerdrObservation | null = null;
  private subscriptionScope: HerdrSubscriptionScope | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private readonly heartbeatIntervalMs: number;
  private readonly minRefreshIntervalMs: number;
  private readonly previewCharacterLimit: number;
  private readonly now: () => number;

  constructor(
    private readonly client: HerdrObserverClient,
    private readonly options: HerdrObserverOptions,
  ) {
    this.previewEnabled = options.preview ?? false;
    this.minRefreshIntervalMs = options.minRefreshIntervalMs ?? DEFAULT_MIN_REFRESH_INTERVAL_MS;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.previewCharacterLimit = options.previewCharacterLimit ?? DEFAULT_PREVIEW_CHARACTER_LIMIT;
    this.now = options.now ?? Date.now;
  }

  get paneId(): string {
    return this.options.paneId;
  }

  get latest(): HerdrObservation | null {
    return this.latestValue ? structuredClone(this.latestValue) : null;
  }

  /**
   * Whether a scrape has already been published for this pane.
   *
   * Separate from {@link latest} so a caller deciding whether it has anything to show does not pay
   * for a deep clone of a screenful of terminal text to find out.
   */
  get hasPreview(): boolean {
    return this.latestValue?.preview != null;
  }

  /**
   * Whether this observer is subscribed and will keep trying.
   *
   * `start` both subscribes and takes the first read, and those two failures mean opposite things:
   * a subscription that never took leaves nothing watching the pane, while a first read that
   * failed is one bad read on a live subscription that Herdr's next pane event will drive again.
   * Only the caller can act on the difference — it is the one deciding whether to attach again.
   */
  get watching(): boolean {
    return this.started && !this.stopped;
  }

  async start(): Promise<HerdrObservation> {
    if (this.stopped) throw new Error('Herdr observer is stopped');
    if (!this.started) {
      this.started = true;
      this.removeListener = this.client.onEvent(envelope => {
        if (this.stopped || !eventMayAffectPane(envelope, this.options.paneId)) return;
        void this.refresh().catch(error => this.reportError(error));
      });
      const subscriptions: Subscription[] = [
        { type: 'pane.updated', pane_id: this.options.paneId },
        { type: 'pane.exited', pane_id: this.options.paneId },
        { type: 'pane.agent_status_changed', pane_id: this.options.paneId },
        { type: 'pane.scroll_changed', pane_id: this.options.paneId },
      ];
      try {
        // Scoped when the client can withdraw a scope, so these come back out again when this
        // observer stops. Two of the four types poison the whole event stream once the pane is
        // gone, so leaving them behind is not a leak, it is a fault.
        this.subscriptionScope = this.client.scope?.(`pane:${this.options.paneId}`) ?? null;
        if (this.subscriptionScope) await this.subscriptionScope.set(subscriptions);
        else await this.client.subscribe(subscriptions);
      } catch (error) {
        this.removeListener();
        this.removeListener = null;
        this.subscriptionScope = null;
        this.started = false;
        throw error;
      }
    }
    if (this.previewEnabled) this.setHeartbeat(true);
    return this.refresh();
  }

  setPreviewEnabled(enabled: boolean): Promise<HerdrObservation> {
    const changed = this.previewEnabled !== enabled;
    this.previewEnabled = enabled;
    if (changed) this.setHeartbeat(enabled);
    // Opening or closing a chat is a direct user action, so it reads the pane immediately rather
    // than waiting behind the throttle that exists for Herdr's own event stream. Unconditionally:
    // asking again for a preview that is already on is what re-opening a chat does, and routing
    // that through the throttle spent up to a full interval doing nothing before the read even
    // started — on the one path where someone is waiting for the answer.
    return this.startRefresh();
  }

  /**
   * Reads the pane, at most once per {@link HerdrObserverOptions.minRefreshIntervalMs}.
   *
   * A working native agent produces pane events continuously, and each read publishes a whole
   * screenful of terminal text through the projection, the database, the websocket, and the
   * phone's cache. Refreshing per event made an open Herdr-owned chat — and every transfer, which
   * churns the pane hard — push far more text than anyone could read.
   */
  refresh(): Promise<HerdrObservation> {
    if (this.stopped) return Promise.reject(new Error('Herdr observer is stopped'));
    if (this.refreshPromise) return this.refreshPromise;
    if (this.scheduledRefresh) return this.scheduledRefresh;
    const wait = this.minRefreshIntervalMs - (this.now() - this.lastRefreshAt);
    if (wait <= 0) return this.startRefresh();
    const scheduled = new Promise<HerdrObservation>((resolve, reject) => {
      this.scheduledTimer = setTimeout(() => {
        this.scheduledTimer = null;
        this.scheduledRefresh = null;
        if (this.stopped) reject(new Error('Herdr observer is stopped'));
        else resolve(this.startRefresh());
      }, wait);
    });
    this.scheduledRefresh = scheduled;
    return scheduled;
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.scheduledTimer) clearTimeout(this.scheduledTimer);
    this.scheduledTimer = null;
    this.setHeartbeat(false);
    this.removeListener?.();
    this.removeListener = null;
    const scope = this.subscriptionScope;
    this.subscriptionScope = null;
    void scope?.release().catch(error => this.reportError(error));
  }

  /**
   * Reports a failed observation, unless this observer has already been stopped.
   *
   * Stopping rejects every read still in flight, and those rejections used to arrive at `onError`
   * like any other — several at once, since a handoff stops the observer with a heartbeat and a
   * burst of pane events outstanding. That was enough to trip the consecutive-failure count on its
   * own, so taking control of an agent shut its observer down and was then told, by the shutdown,
   * that the pane could no longer be observed: a healthy transfer landed in recovery a few
   * milliseconds after the pane changed hands. A stopped observer has nothing left to report.
   */
  private reportError(error: unknown): void {
    if (this.stopped) return;
    this.options.onError?.(error);
  }

  private setHeartbeat(enabled: boolean): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    if (!enabled || this.stopped || this.heartbeatIntervalMs <= 0) return;
    this.heartbeatTimer = setInterval(() => {
      if (this.stopped) return;
      void this.refresh().catch(error => this.reportError(error));
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  /**
   * Starts a pane read now, or joins one already running under the same preview setting.
   *
   * The setting has to match. A read issued while the preview was off captured that in
   * {@link performRefresh}, so it resolves with `preview: null` however it is awaited — and handing
   * it to a caller that has just turned the preview *on* published "this pane has no scrape" for a
   * chat that had only just opened, leaving it reading "no conversation yet" until the next
   * heartbeat happened to repair it. Answering with a second read costs one Herdr tick; answering
   * with the wrong one costs the reader the screen they asked for.
   */
  private startRefresh(): Promise<HerdrObservation> {
    if (this.stopped) return Promise.reject(new Error('Herdr observer is stopped'));
    if (this.refreshPromise && this.refreshPreview === this.previewEnabled)
      return this.refreshPromise;
    this.refreshPreview = this.previewEnabled;
    this.lastRefreshAt = this.now();
    const refresh = this.performRefresh().finally(() => {
      this.lastRefreshAt = this.now();
      if (this.refreshPromise === refresh) this.refreshPromise = null;
    });
    this.refreshPromise = refresh;
    return refresh;
  }

  private async performRefresh(): Promise<HerdrObservation> {
    const seq = ++this.refreshSeq;
    const [paneResult, agentResult, previewResult] = await Promise.all([
      this.client.request('pane.get', { pane_id: this.options.paneId }),
      this.client.request('agent.get', { target: this.options.paneId }),
      this.previewEnabled
        ? this.client.request('pane.read', {
            pane_id: this.options.paneId,
            ...previewWindow(this.latestValue?.status ?? null),
            // Colour is most of what a TUI uses to say what it means — which row is an error, what
            // is a diff, which option is selected. Stripped, the scrape reads as a wall of text
            // that happens to be shaped like a terminal.
            format: 'ansi',
            strip_ansi: false,
          })
        : Promise.resolve(null),
    ]);
    if (this.stopped) throw new Error('Herdr observer is stopped');
    const pane = paneResult.pane;
    const agent = agentResult.agent;
    if (
      pane.pane_id !== this.options.paneId ||
      agent.pane_id !== this.options.paneId ||
      pane.terminal_id !== agent.terminal_id
    ) {
      throw new Error('Herdr observer topology changed during refresh');
    }
    const paneSession = resumableSession(pane.agent_session, this.options.provider);
    const agentSession = resumableSession(agent.agent_session, this.options.provider);
    const nativeSessionId = paneSession && paneSession === agentSession ? paneSession : null;
    const bound = this.options.boundSessionId?.();
    const fenceable =
      bound === undefined
        ? nativeSessionId !== null
        : sessionMatchesBinding(bound, paneSession, agentSession);
    const provider = agent.agent ?? pane.agent;
    const providerMatches = provider?.toLowerCase() === this.options.provider;
    const preview = previewResult?.read ?? null;
    if (preview && preview.pane_id !== this.options.paneId) {
      throw new Error('Herdr observer preview belongs to a different pane');
    }
    const bounded =
      preview === null || preview === undefined
        ? null
        : boundTerminalPreview(preview.text, this.previewCharacterLimit);
    const observation: HerdrObservation = {
      paneId: pane.pane_id,
      terminalId: pane.terminal_id,
      provider,
      label:
        agent.display_agent?.trim() ||
        pane.display_agent?.trim() ||
        provider ||
        FALLBACK_PANE_TITLE,
      title:
        agent.title?.trim() ||
        pane.title?.trim() ||
        pane.terminal_title_stripped?.trim() ||
        pane.label?.trim() ||
        FALLBACK_PANE_TITLE,
      cwd: agent.foreground_cwd ?? pane.foreground_cwd ?? agent.cwd ?? pane.cwd,
      status: conservativeStatus(pane.agent_status, agent.agent_status),
      preview: bounded?.text ?? null,
      previewRevision: preview?.revision ?? null,
      previewTruncated: (preview?.truncated ?? false) || (bounded?.truncated ?? false),
      nativeSessionId,
      // Identity only: is this pane running the provider this binding is about, and the session it
      // is about. What the agent happens to be doing is deliberately not part of it. Gating on
      // status made the button a thing that appeared and vanished under the reader — worst of all
      // mid-turn, which is exactly when someone reaches for the phone — and every such gate is a
      // state that can be observed wrongly and then get stuck. A busy agent is stopped by the
      // transfer itself; see the stop sequence in the coordinator.
      transferable: providerMatches && fenceable && !agent.launch_pending,
      launchPending: agent.launch_pending,
    };
    // Two reads can be in flight when the preview is turned on under one that was issued without
    // it, and they need not answer in order. The older one is still returned to whoever asked for
    // it, but it must not overwrite a newer view of the pane.
    if (seq < this.publishedSeq) return observation;
    this.publishedSeq = seq;
    this.latestValue = structuredClone(observation);
    this.options.onObservation?.(structuredClone(observation));
    return observation;
  }
}

/**
 * Picks how much of the pane to read.
 *
 * Herdr collects real text history from an agent sitting on an alternate screen once it is at
 * rest, restoring the application's viewport afterwards; while the agent works, the same read
 * returns the live screen and nothing more. Asking for history only at rest keeps a working pane's
 * scrape at the one screenful it was tuned to be, and hands the phone something to scroll the
 * moment the agent stops — which is when anyone reads it.
 *
 * The status is the previous observation's, because the read is issued alongside the very calls
 * that report the current one. A transition costs at most one refresh read at the outgoing source,
 * and the heartbeat a second later corrects it. Having seen nothing yet counts as at rest: opening
 * a chat on a finished agent is the common case, and it should not have to wait a beat for its
 * transcript.
 */
function previewWindow(status: AgentStatus | null): {
  source: 'visible' | 'recent';
  lines?: number;
} {
  if (status === 'working') return { source: 'visible' };
  return { source: 'recent', lines: PREVIEW_HISTORY_LINES };
}

function conservativeStatus(pane: AgentStatus, agent: AgentStatus): AgentStatus {
  if (pane === 'blocked' || agent === 'blocked') return 'blocked';
  if (pane === 'working' || agent === 'working') return 'working';
  return pane === agent ? pane : 'unknown';
}

function resumableSession(
  session: { agent: string; kind: 'id' | 'path'; value: string } | null,
  provider: ProviderKind,
): string | null {
  if (session?.kind !== 'id') return null;
  if (session.agent.toLowerCase() !== provider) return null;
  return session.value.trim() || null;
}

function eventMayAffectPane(envelope: { event: string; data: unknown }, paneId: string): boolean {
  if (!envelope.event.startsWith('pane_') && !envelope.event.startsWith('pane.')) return false;
  const data = envelope.data;
  if (typeof data !== 'object' || data === null || !('pane_id' in data)) return true;
  return (data as { pane_id?: unknown }).pane_id === paneId;
}
