import type {
  HerdrEventEnvelope,
  HerdrMethod,
  RequestParamsMap,
  ResultFor,
  Subscription,
} from '@crook/shared';
import { describe, expect, it } from 'vitest';
import { FakeHerdrTransferClient } from './fake-herdr';
import type { HerdrObserverClient, HerdrObserverMethod } from './herdr-clients';
import { HerdrObserver } from './herdr-observer';

function setup(previewText = 'plain terminal text\nwithout inferred roles') {
  const herdr = new FakeHerdrTransferClient();
  const subscriptions: Subscription[][] = [];
  const listeners = new Set<(event: HerdrEventEnvelope) => void>();
  const calls: HerdrMethod[] = [];
  const readParams: RequestParamsMap['pane.read'][] = [];
  const client: HerdrObserverClient = {
    async request<TMethod extends HerdrObserverMethod>(
      method: TMethod,
      params: RequestParamsMap[TMethod],
    ): Promise<ResultFor<TMethod>> {
      calls.push(method);
      if (method === 'pane.read') {
        readParams.push(params as RequestParamsMap['pane.read']);
        return {
          type: 'pane_read',
          read: {
            pane_id: 'pane-1',
            workspace_id: 'workspace-1',
            tab_id: 'tab-1',
            source: 'visible',
            format: 'text',
            text: previewText,
            revision: 3,
            truncated: false,
          },
        } as ResultFor<TMethod>;
      }
      return herdr.request(method, params) as Promise<ResultFor<TMethod>>;
    },
    async subscribe(value) {
      subscriptions.push(value);
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return { herdr, client, calls, readParams, subscriptions, listeners };
}

describe('HerdrObserver', () => {
  it('publishes only conservative status, identity, and plain preview', async () => {
    const test = setup();
    const observer = new HerdrObserver(test.client, {
      paneId: 'pane-1',
      provider: 'claude',
      preview: true,
    });
    const observation = await observer.start();

    expect(observation).toMatchObject({
      status: 'idle',
      nativeSessionId: 'session-1',
      transferable: true,
      preview: 'plain terminal text\nwithout inferred roles',
    });
    expect(test.calls.sort()).toEqual(['agent.get', 'pane.get', 'pane.read']);
    expect(test.subscriptions[0]?.map(value => value.type)).toEqual([
      'pane.updated',
      'pane.exited',
      'pane.agent_status_changed',
      'pane.scroll_changed',
    ]);
    observer.stop();
  });

  it('fails transfer availability closed on status or session disagreement', async () => {
    const test = setup();
    test.herdr.agent.agent_status = 'working';
    if (test.herdr.agent.agent_session) test.herdr.agent.agent_session.value = 'other-session';
    const observer = new HerdrObserver(test.client, {
      paneId: 'pane-1',
      provider: 'claude',
    });

    await expect(observer.refresh()).resolves.toMatchObject({
      status: 'working',
      nativeSessionId: null,
      transferable: false,
      preview: null,
    });
    expect(test.calls).not.toContain('pane.process_info');
    observer.stop();
  });

  it('collapses a burst of pane events into one trailing read', async () => {
    const test = setup();
    let clock = 1_000;
    const observer = new HerdrObserver(test.client, {
      paneId: 'pane-1',
      provider: 'claude',
      preview: true,
      minRefreshIntervalMs: 20,
      now: () => clock,
    });
    await observer.start();
    const initialReads = test.calls.filter(method => method === 'pane.read').length;

    const bursts = await Promise.all([observer.refresh(), observer.refresh(), observer.refresh()]);

    expect(new Set(bursts).size).toBe(1);
    expect(test.calls.filter(method => method === 'pane.read')).toHaveLength(initialReads + 1);

    clock += 1_000;
    await observer.refresh();
    expect(test.calls.filter(method => method === 'pane.read')).toHaveLength(initialReads + 2);
    observer.stop();
  });

  it('keeps reading an open pane on a heartbeat, without waiting for an event', async () => {
    const test = setup();
    const observer = new HerdrObserver(test.client, {
      paneId: 'pane-1',
      provider: 'claude',
      preview: true,
      minRefreshIntervalMs: 0,
      heartbeatIntervalMs: 5,
    });
    await observer.start();
    const initialReads = test.calls.filter(method => method === 'pane.read').length;

    // Not one event is delivered here. Herdr's stream has gone silent twice for reasons unrelated
    // to the pane, and a scrape frozen mid-screen reads as fact rather than as staleness.
    await new Promise(resolve => setTimeout(resolve, 40));

    expect(test.calls.filter(method => method === 'pane.read').length).toBeGreaterThan(
      initialReads,
    );
    observer.stop();

    const afterStop = test.calls.filter(method => method === 'pane.read').length;
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(test.calls.filter(method => method === 'pane.read')).toHaveLength(afterStop);
  });

  it('withdraws its subscriptions when it stops', async () => {
    const test = setup();
    const scopes = new Map<string, Subscription[]>();
    const scoped: HerdrObserverClient = {
      ...test.client,
      scope: key => ({
        set: async values => {
          scopes.set(key, values);
        },
        release: async () => {
          scopes.delete(key);
        },
      }),
    };
    const observer = new HerdrObserver(scoped, { paneId: 'pane-1', provider: 'claude' });
    await observer.start();
    expect(scopes.get('pane:pane-1')).toHaveLength(4);

    observer.stop();
    await Promise.resolve();

    expect(scopes.has('pane:pane-1')).toBe(false);
  });

  it('trims trailing terminal padding and keeps only the newest rows of the preview', async () => {
    const padded = ['old row'.padEnd(200), 'newest row'.padEnd(200), '', '   '].join('\n');
    const test = setup(padded);
    const observer = new HerdrObserver(test.client, {
      paneId: 'pane-1',
      provider: 'claude',
      preview: true,
      previewCharacterLimit: 12,
    });

    const observation = await observer.refresh();

    expect(observation.preview).toBe('newest row');
    expect(observation.previewTruncated).toBe(true);
    observer.stop();
  });

  it('reads history while the agent rests and only the live screen while it works', async () => {
    const test = setup();
    const observer = new HerdrObserver(test.client, {
      paneId: 'pane-1',
      provider: 'claude',
      preview: true,
      minRefreshIntervalMs: 0,
    });

    await observer.refresh();
    expect(test.readParams[0]).toMatchObject({ source: 'recent', lines: 200 });

    test.herdr.agent.agent_status = 'working';
    await observer.refresh();
    // Still the resting source: the read goes out beside the calls that report the new status.
    expect(test.readParams[1]).toMatchObject({ source: 'recent' });
    await observer.refresh();
    expect(test.readParams[2]).toMatchObject({ source: 'visible' });
    expect(test.readParams[2]).not.toHaveProperty('lines');

    test.herdr.agent.agent_status = 'idle';
    await observer.refresh();
    await observer.refresh();
    expect(test.readParams[4]).toMatchObject({ source: 'recent', lines: 200 });
    observer.stop();
  });

  it('reads the pane in colour and publishes the colour with it', async () => {
    const coloured = `\x1b[1m\x1b[38;2;255;107;128mfailed\x1b[0m${' '.repeat(40)}`;
    const test = setup(coloured);
    const observer = new HerdrObserver(test.client, {
      paneId: 'pane-1',
      provider: 'claude',
      preview: true,
    });

    const observation = await observer.refresh();

    expect(test.readParams[0]).toMatchObject({ format: 'ansi', strip_ansi: false });
    expect(observation.preview).toBe('\x1b[1m\x1b[38;2;255;107;128mfailed\x1b[0m');
    observer.stop();
  });

  it('offers the transfer for a pane-keyed binding Herdr reports no session for', async () => {
    // Herdr never resolves a session for an OpenCode pane, so its binding is keyed by the pane.
    const test = setup();
    test.herdr.pane.agent = 'opencode';
    test.herdr.agent.agent = 'opencode';
    test.herdr.pane.agent_session = null;
    test.herdr.agent.agent_session = null;
    const observer = new HerdrObserver(test.client, {
      paneId: 'pane-1',
      provider: 'opencode',
      boundSessionId: () => 'unresumable:pane-1',
    });

    await expect(observer.refresh()).resolves.toMatchObject({
      nativeSessionId: null,
      transferable: true,
    });
    observer.stop();
  });

  it('withholds the transfer when a session appears under a pane-keyed binding', async () => {
    const test = setup();
    const observer = new HerdrObserver(test.client, {
      paneId: 'pane-1',
      provider: 'claude',
      boundSessionId: () => 'unresumable:pane-1',
    });

    await expect(observer.refresh()).resolves.toMatchObject({ transferable: false });
    observer.stop();
  });

  // A provider rotates its session id under a pane that never changes — `/clear` does exactly
  // this — and `followRotatedSessions` repoints the binding while this observer, and the pane it
  // watches, stay as they were. Held by value, the bound session went stale the moment that
  // happened and every later observation was measured against a session that no longer existed:
  // the transfer was withdrawn silently, for the life of the gateway, from a conversation that was
  // healthy in every other respect and still reporting its status faithfully.
  it('follows the binding when the provider rotates its session id', async () => {
    const test = setup();
    let bound = 'session-1';
    const observer = new HerdrObserver(test.client, {
      paneId: 'pane-1',
      provider: 'claude',
      boundSessionId: () => bound,
    });

    await expect(observer.refresh()).resolves.toMatchObject({ transferable: true });

    // The pane's agent starts a new session, and the binding is repointed at it.
    const rotated = 'session-2';
    if (test.herdr.pane.agent_session) test.herdr.pane.agent_session.value = rotated;
    if (test.herdr.agent.agent_session) test.herdr.agent.agent_session.value = rotated;
    bound = rotated;

    await expect(observer.refresh()).resolves.toMatchObject({
      nativeSessionId: rotated,
      transferable: true,
    });
    observer.stop();
  });

  it('does not report its own shutdown as a failed observation', async () => {
    const test = setup();
    const errors: unknown[] = [];
    const observer = new HerdrObserver(test.client, {
      paneId: 'pane-1',
      provider: 'claude',
      preview: true,
      minRefreshIntervalMs: 0,
      heartbeatIntervalMs: 1,
      onError: error => errors.push(error),
    });
    await observer.start();

    // A handoff stops the observer with reads still in flight. Counting those rejections as
    // failed observations put a healthy transfer straight into recovery.
    for (const listener of test.listeners) {
      listener({ event: 'pane_updated', data: { pane_id: 'pane-1' } } as HerdrEventEnvelope);
    }
    observer.stop();
    await new Promise(resolve => setTimeout(resolve, 20));

    expect(errors).toEqual([]);
  });

  it('reads the pane immediately when a chat asks for the preview it already has on', async () => {
    const test = setup();
    const clock = 1_000;
    const observer = new HerdrObserver(test.client, {
      paneId: 'pane-1',
      provider: 'claude',
      preview: true,
      minRefreshIntervalMs: 400,
      now: () => clock,
    });
    await observer.start();
    const reads = () => test.calls.filter(method => method === 'pane.read').length;
    const before = reads();

    // Re-opening a chat on a pane whose preview never went off. Routed through the throttle this
    // spent up to 400ms doing nothing, on the one path with a reader waiting at the end of it.
    await observer.setPreviewEnabled(true);

    expect(reads()).toBe(before + 1);
    observer.stop();
  });

  it('does not answer a request to turn the preview on with a read taken without it', async () => {
    const test = setup();
    const observer = new HerdrObserver(test.client, {
      paneId: 'pane-1',
      provider: 'claude',
      preview: false,
      minRefreshIntervalMs: 0,
    });
    await observer.start();

    // The read this starts captured `previewEnabled: false`. Handing it back below would report a
    // pane with no scrape at all for a chat that has just opened on it.
    const withoutPreview = observer.refresh();
    const withPreview = await observer.setPreviewEnabled(true);
    await withoutPreview;

    expect(withPreview.preview).toBe('plain terminal text\nwithout inferred roles');
    expect(observer.hasPreview).toBe(true);
    expect(observer.latest?.preview).toBe(withPreview.preview);
    observer.stop();
  });
});
