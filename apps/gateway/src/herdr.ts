import type { HerdrEventEnvelope, SessionSnapshot, Subscription } from '@crook/shared';
import { sessionSnapshotSchema } from '@crook/shared';
import type { HerdrObserverClient } from './agents/ownership/herdr-clients.ts';

const DISCOVERY_SUBSCRIPTIONS: Subscription[] = [
  { type: 'workspace.created' },
  { type: 'workspace.closed' },
  { type: 'tab.created' },
  { type: 'tab.closed' },
  { type: 'pane.created' },
  { type: 'pane.closed' },
  { type: 'pane.updated' },
  { type: 'pane.moved' },
  { type: 'pane.exited' },
  { type: 'pane.agent_detected' },
  // `pane.agent_status_changed` is deliberately absent. Herdr accepts it only with a `pane_id`;
  // unfiltered, it takes the whole `events.subscribe` down with it — no error, no events, on any
  // subscription it appears in. It silently cost discovery every event it had, leaving the 15s
  // timer as the only pulse and the terminal scrape frozen at whatever it last read. Status still
  // arrives: `pane.updated` covers the same panes, and each observer subscribes to the filtered
  // form for the pane it watches.
];

export interface DiscoveredNativeSession {
  provider: 'claude' | 'opencode';
  /**
   * The provider's own session id when Herdr has resolved one, and a pane-scoped placeholder when
   * it has not. See {@link unresumableSessionId}.
   */
  nativeSessionId: string;
  paneId: string;
  terminalId: string;
  cwd: string;
  label: string;
  title: string;
  status: 'idle' | 'working' | 'blocked' | 'done' | 'unknown';
}

export class HerdrDiscovery {
  private timer: NodeJS.Timeout | null = null;
  private debounce: NodeJS.Timeout | null = null;
  private removeListener: (() => void) | null = null;
  private queue = Promise.resolve();
  private running = false;
  private snapshotValue: SessionSnapshot | null = null;

  constructor(
    private readonly client: HerdrObserverClient,
    private readonly reconcileSnapshot: (snapshot: SessionSnapshot) => Promise<void>,
    private readonly intervalMs = 15_000,
  ) {}

  get snapshot(): SessionSnapshot | null {
    return this.snapshotValue ? structuredClone(this.snapshotValue) : null;
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.removeListener = this.client.onEvent(event => this.onEvent(event));
    await this.client.subscribe(DISCOVERY_SUBSCRIPTIONS);
    await this.sync();
    this.timer = setInterval(() => void this.sync(), this.intervalMs);
    this.timer.unref();
  }

  sync(): Promise<void> {
    const operation = this.queue.then(async () => {
      if (!this.running) return;
      const result = await this.client.request('session.snapshot', {});
      if (!this.running) return;
      const snapshot = sessionSnapshotSchema.parse(result.snapshot);
      this.snapshotValue = snapshot;
      await this.reconcileSnapshot(snapshot);
    });
    this.queue = operation.catch(() => {});
    return operation;
  }

  close(): void {
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    if (this.debounce) clearTimeout(this.debounce);
    this.timer = null;
    this.debounce = null;
    this.removeListener?.();
    this.removeListener = null;
  }

  private onEvent(_event: HerdrEventEnvelope): void {
    if (!this.running || this.debounce) return;
    this.debounce = setTimeout(() => {
      this.debounce = null;
      void this.sync();
    }, 250);
  }
}

/**
 * The pane the gateway itself is running in, if it is running in one — and never an agent.
 *
 * Herdr records an agent session against a pane on the word of the agent's own integration hook,
 * which names the pane from `HERDR_PANE_ID`. Anything the gateway spawns inherits the gateway's
 * environment, so a hook that ran in one of those children names *this* pane and leaves a session
 * recorded here that no CLI in this pane is running. Crook has already stopped handing that
 * variable down, but Herdr keeps a pane's last reported session indefinitely, so the ghosts an
 * older build left behind — and any other process that reaches Herdr through this environment —
 * still have to be refused rather than bound. Nothing is lost by the refusal: an agent worth
 * discovering has a pane of its own.
 */
function gatewayPaneId(): string | null {
  const paneId = process.env.HERDR_PANE_ID?.trim();
  return paneId ? paneId : null;
}

export function nativeSessions(snapshot: SessionSnapshot): DiscoveredNativeSession[] {
  const ownPaneId = gatewayPaneId();
  const agents = new Map(snapshot.agents.map(agent => [agent.pane_id, agent]));
  const sessions: DiscoveredNativeSession[] = [];
  for (const pane of snapshot.panes) {
    if (pane.pane_id === ownPaneId) continue;
    const agent = agents.get(pane.pane_id);
    if (!agent || agent.terminal_id !== pane.terminal_id) continue;
    const provider = providerKind(agent.agent ?? pane.agent);
    if (!provider) continue;
    const paneSession = sessionId(pane.agent_session, provider);
    const agentSession = sessionId(agent.agent_session, provider);
    // A session id is what makes an agent *resumable*, not what makes it real. Herdr reports plenty
    // of live agents without one — OpenCode panes it has not resolved yet, and any provider during
    // the window between spawning and announcing its session — and dropping those left the phone
    // showing fewer agents than the desktop with nothing to explain the gap. Bind them to a
    // pane-scoped placeholder instead: the conversation is read-only either way, and
    // `followRotatedSessions` swaps in the real id the moment Herdr reports one.
    const resumable = paneSession !== null && paneSession === agentSession;
    const nativeSessionId = resumable ? paneSession : unresumableSessionId(pane.pane_id);
    if (
      pane.agent_session?.source.toLowerCase().includes('crook:standby') ||
      agent.agent_session?.source.toLowerCase().includes('crook:standby')
    ) {
      continue;
    }
    const cwd = agent.foreground_cwd ?? pane.foreground_cwd ?? agent.cwd ?? pane.cwd;
    if (!cwd) continue;
    sessions.push({
      provider,
      nativeSessionId,
      paneId: pane.pane_id,
      terminalId: pane.terminal_id,
      cwd,
      label: agent.display_agent?.trim() || pane.display_agent?.trim() || provider,
      title:
        agent.title?.trim() ||
        pane.title?.trim() ||
        pane.terminal_title_stripped?.trim() ||
        pane.label?.trim() ||
        provider,
      status: conservativeStatus(pane.agent_status, agent.agent_status),
    });
  }
  return sessions;
}

/**
 * Binding key for an agent Herdr cannot resume yet.
 *
 * It is scoped to the pane because that is the only stable handle such an agent has, and prefixed
 * so it can never collide with a provider-issued session id.
 */
export function unresumableSessionId(paneId: string): string {
  return `unresumable:${paneId}`;
}

/** Whether a binding is keyed by its pane because Herdr could not resolve a provider session. */
export function isUnresumableSessionId(value: string): boolean {
  return value.startsWith('unresumable:');
}

function providerKind(value: string | null): 'claude' | 'opencode' | null {
  const normalized = value?.toLowerCase();
  return normalized === 'claude' || normalized === 'opencode' ? normalized : null;
}

function sessionId(
  value: { agent: string; kind: 'id' | 'path'; value: string } | null,
  provider: 'claude' | 'opencode',
): string | null {
  if (value?.kind !== 'id' || value.agent.toLowerCase() !== provider) return null;
  return value.value.trim() || null;
}

function conservativeStatus(
  pane: DiscoveredNativeSession['status'],
  agent: DiscoveredNativeSession['status'],
): DiscoveredNativeSession['status'] {
  if (pane === 'blocked' || agent === 'blocked') return 'blocked';
  if (pane === 'working' || agent === 'working') return 'working';
  return pane === agent ? pane : 'unknown';
}
