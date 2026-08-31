import type {
  ChatTreeSnapshot,
  Conversation,
  PermissionPart,
  QuestionPart,
  TextPart,
} from '@crook/shared';
import { describe, expect, it, vi } from 'vitest';
import { ChatCache, type ChatCacheStorage, type ChatCacheStore } from './chat-cache';
import {
  ConversationTransport,
  type ConversationTransportOptions,
  type WebSocketLike,
} from './conversation-transport';
import { PERMISSION_WATCHDOG_MS } from './conversations';

const NOW = 1_000;

describe('ConversationTransport', () => {
  it('opens on the subscription, addressed by the conversation the reader asked for', async () => {
    const sockets: FakeSocket[] = [];
    const tree = () => snapshot(4, 9);
    const transport = createTransport(routeFetch(tree), sockets, {}, tree);

    transport.start();
    sockets[0]?.open();
    await transport.open('child');

    // Addressed by the child, with no cursors: the client has never seen this tree, so it does not
    // know the root and has nothing to resume from. The gateway resolves both and says so.
    expect(sockets[0]?.sentFrames()).toContainEqual({
      type: 'chat.subscribe',
      request_id: 'subscription-1',
      epoch: 'test-epoch',
      root_id: 'child',
      cursors: {},
    });
    expect(transport.getSnapshot().open_conversation_id).toBe('child');
    expect(transport.getSnapshot().open_root_id).toBe('root');
    expect(transport.getSnapshot().mutations_enabled).toBe(true);
    transport.stop();
  });

  it('falls back to the snapshot when the socket cannot carry the subscribe', async () => {
    const sockets: FakeSocket[] = [];
    const transport = createTransport(
      routeFetch(() => snapshot(4, 9)),
      sockets,
    );

    transport.start();
    sockets[0]?.open();
    sockets[0]?.closeFromServer();
    await transport.open('child');

    expect(transport.getSnapshot().open_root_id).toBe('root');
    expect(transport.getSnapshot().conversations.records.child?.cursor).toBe(9);
    transport.stop();
  });

  it('pings on a heartbeat and keeps a socket that answers', async () => {
    const sockets: FakeSocket[] = [];
    const heartbeats: Array<() => void> = [];
    const transport = createTransport(
      routeFetch(() => snapshot(1, 2)),
      sockets,
      {
        setInterval(callback) {
          heartbeats.push(callback);
          return {} as ReturnType<typeof globalThis.setInterval>;
        },
        clearInterval() {},
      },
    );

    transport.start();
    sockets[0]?.open();
    await transport.open('root');
    heartbeats[0]?.();

    expect(sockets[0]?.sentFrames()).toContainEqual({ type: 'ping' });
    expect(transport.getSnapshot().connection).toBe('connected');
    expect(sockets).toHaveLength(1);
    transport.stop();
  });

  it('drops a socket that is open but no longer answering, and reconnects', async () => {
    const sockets: FakeSocket[] = [];
    const heartbeats: Array<() => void> = [];
    const scheduled: Array<{ callback: () => void; delay: number }> = [];
    const transport = createTransport(
      routeFetch(() => snapshot(1, 2)),
      sockets,
      {
        setTimeout(callback, delay) {
          scheduled.push({ callback, delay });
          return {} as ReturnType<typeof globalThis.setTimeout>;
        },
        clearTimeout() {},
        setInterval(callback) {
          heartbeats.push(callback);
          return {} as ReturnType<typeof globalThis.setInterval>;
        },
        clearInterval() {},
      },
    );

    transport.start();
    sockets[0]?.open();
    await transport.open('root');
    // The socket iOS hands back after a suspend: readyState still OPEN, writes accepted, nothing
    // ever coming the other way. Without the deadline below there is no close event to react to.
    const socket = sockets[0];
    if (socket) socket.autoPong = false;
    heartbeats[0]?.();

    expect(transport.getSnapshot().connection).toBe('connected');
    const deadline = scheduled.at(-1);
    expect(deadline?.delay).toBe(10_000);
    deadline?.callback();

    expect(transport.getSnapshot().connection).toBe('disconnected');
    expect(transport.getSnapshot().mutations_enabled).toBe(false);
    const retry = scheduled.at(-1);
    expect(retry?.delay).toBe(1_000);
    retry?.callback();
    expect(sockets).toHaveLength(2);
    transport.stop();
  });

  it('gives an unanswered probe one deadline rather than a fresh one each interval', async () => {
    const sockets: FakeSocket[] = [];
    const heartbeats: Array<() => void> = [];
    const scheduled: Array<{ callback: () => void; delay: number }> = [];
    const transport = createTransport(
      routeFetch(() => snapshot(1, 2)),
      sockets,
      {
        setTimeout(callback, delay) {
          scheduled.push({ callback, delay });
          return {} as ReturnType<typeof globalThis.setTimeout>;
        },
        clearTimeout() {},
        setInterval(callback) {
          heartbeats.push(callback);
          return {} as ReturnType<typeof globalThis.setInterval>;
        },
        clearInterval() {},
      },
    );

    transport.start();
    sockets[0]?.open();
    await transport.open('root');
    const socket = sockets[0];
    if (socket) socket.autoPong = false;
    heartbeats[0]?.();
    heartbeats[0]?.();
    heartbeats[0]?.();

    expect(sockets[0]?.sentFrames().filter(frame => frame.type === 'ping')).toHaveLength(1);
    expect(scheduled.filter(timer => timer.delay === 10_000)).toHaveLength(1);
    transport.stop();
  });

  it('reconnects on demand instead of waiting out the backoff', async () => {
    const sockets: FakeSocket[] = [];
    const scheduled: Array<{ callback: () => void; delay: number }> = [];
    const cleared: Array<ReturnType<typeof globalThis.setTimeout>> = [];
    const transport = createTransport(
      routeFetch(() => snapshot(1, 2)),
      sockets,
      {
        setTimeout(callback, delay) {
          const handle = {} as ReturnType<typeof globalThis.setTimeout>;
          scheduled.push({ callback, delay });
          return handle;
        },
        clearTimeout(handle) {
          cleared.push(handle);
        },
      },
    );

    transport.start();
    sockets[0]?.open();
    await transport.open('root');
    sockets[0]?.closeFromServer();
    expect(scheduled.at(-1)?.delay).toBe(1_000);

    transport.reconnect();

    // A second socket exists straight away rather than on the pending timer, and the timer that
    // would have made a third is cancelled.
    expect(sockets).toHaveLength(2);
    expect(cleared.length).toBeGreaterThan(0);
    sockets[1]?.open();
    await vi.waitFor(() => expect(transport.getSnapshot().connection).toBe('connected'));
    transport.stop();
  });

  it('probes a live socket on wake and replaces a dead one', async () => {
    const sockets: FakeSocket[] = [];
    const transport = createTransport(
      routeFetch(() => snapshot(1, 2)),
      sockets,
    );

    transport.start();
    sockets[0]?.open();
    await transport.open('root');

    transport.probe();
    expect(sockets[0]?.sentFrames()).toContainEqual({ type: 'ping' });
    expect(sockets).toHaveLength(1);

    // Once it is genuinely gone, the same call has to build a new one — the wake handler cannot
    // know which of the two it is looking at.
    sockets[0]?.closeFromServer();
    transport.probe();
    expect(sockets).toHaveLength(2);
    transport.stop();
  });

  it('leaves a connection attempt in flight alone when woken', async () => {
    const sockets: FakeSocket[] = [];
    const transport = createTransport(
      routeFetch(() => snapshot(1, 2)),
      sockets,
    );

    transport.start();
    // Woken while the first handshake is still open, which is every PWA launch: iOS fires several
    // visibility changes on the way in and each one used to discard the socket about to open.
    transport.probe();
    transport.probe();
    transport.probe();

    expect(sockets).toHaveLength(1);
    expect(transport.getSnapshot().connection).toBe('connecting');

    sockets[0]?.open();
    expect(transport.getSnapshot().connection).toBe('connected');
    transport.stop();
  });

  it('gives up on a handshake that never completes rather than reporting it forever', async () => {
    const sockets: FakeSocket[] = [];
    const heartbeats: Array<() => void> = [];
    const scheduled: Array<{ callback: () => void; delay: number }> = [];
    const transport = createTransport(
      routeFetch(() => snapshot(1, 2)),
      sockets,
      {
        setTimeout(callback, delay) {
          scheduled.push({ callback, delay });
          return {} as ReturnType<typeof globalThis.setTimeout>;
        },
        clearTimeout() {},
        setInterval(callback) {
          heartbeats.push(callback);
          return {} as ReturnType<typeof globalThis.setInterval>;
        },
        clearInterval() {},
      },
    );

    // Never opened, and a socket stuck in CONNECTING fires neither error nor close.
    transport.start();
    expect(transport.getSnapshot().connection).toBe('connecting');

    heartbeats[0]?.();

    expect(transport.getSnapshot().connection).toBe('disconnected');
    const retry = scheduled.at(-1);
    expect(retry?.delay).toBe(1_000);
    retry?.callback();
    expect(sockets).toHaveLength(2);
    transport.stop();
  });

  it('retries after an error the browser does not follow with a close', async () => {
    const sockets: FakeSocket[] = [];
    const scheduled: Array<{ callback: () => void; delay: number }> = [];
    const transport = createTransport(
      routeFetch(() => snapshot(1, 2)),
      sockets,
      {
        setTimeout(callback, delay) {
          scheduled.push({ callback, delay });
          return {} as ReturnType<typeof globalThis.setTimeout>;
        },
        clearTimeout() {},
      },
    );

    transport.start();
    sockets[0]?.open();
    await transport.open('root');
    sockets[0]?.onerror?.({});

    expect(transport.getSnapshot().connection).toBe('disconnected');
    const retry = scheduled.at(-1);
    expect(retry?.delay).toBe(1_000);
    retry?.callback();
    expect(sockets).toHaveLength(2);
    transport.stop();
  });

  it('bounds every request, and reports a timeout as delivery it cannot confirm', async () => {
    const sockets: FakeSocket[] = [];
    const seen: Array<RequestInit | undefined> = [];
    const fetch = routeFetch(
      () => snapshot(1, 2),
      (request, init) => {
        seen.push(init);
        if (!request.endsWith('/prompt')) return null;
        // What the platform throws when an `AbortSignal.timeout` fires.
        const timedOut = new Error('The operation timed out.');
        timedOut.name = 'TimeoutError';
        return Promise.reject(timedOut);
      },
    );
    const transport = createTransport(fetch, sockets);

    transport.start();
    sockets[0]?.open();
    await transport.open('root');

    await expect(transport.sendPrompt('root', 'hello')).rejects.toThrow(
      'The gateway did not answer in time.',
    );
    expect(seen.every(init => init?.signal instanceof AbortSignal)).toBe(true);
    // 'failed' would claim the gateway refused it. It may well have run the prompt.
    expect(transport.getSnapshot().conversations.records.root?.pending_prompts[0]?.state).toBe(
      'delivery_unknown',
    );
    transport.stop();
  });

  it('retains reducer cursors when reconnecting', async () => {
    const sockets: FakeSocket[] = [];
    const scheduled: Array<{ callback: () => void; delay: number }> = [];
    const transport = createTransport(
      routeFetch(() => snapshot(1, 2)),
      sockets,
      {
        setTimeout(callback, delay) {
          scheduled.push({ callback, delay });
          return {} as ReturnType<typeof globalThis.setTimeout>;
        },
      },
    );

    transport.start();
    sockets[0]?.open();
    await transport.open('root');
    sockets[0]?.receive({
      type: 'gateway.chat.parts',
      conversation_id: 'child',
      cursor: 5,
      parts: [textPart('child', 'part-1', 'new', 5)],
    });
    sockets[0]?.closeFromServer();

    expect(scheduled[0]?.delay).toBe(1_000);
    scheduled[0]?.callback();
    sockets[1]?.open();
    await vi.waitFor(() =>
      expect(sockets[1]?.sentFrames()).toContainEqual({
        type: 'chat.subscribe',
        request_id: 'subscription-2',
        epoch: 'test-epoch',
        root_id: 'root',
        cursors: { root: 1, child: 5 },
      }),
    );
    transport.stop();
  });

  it('re-opens against the new epoch when the gateway epoch changes', async () => {
    const sockets: FakeSocket[] = [];
    let tree = snapshot(1, 2);
    const transport = createTransport(
      routeFetch(() => tree),
      sockets,
    );
    transport.start();
    sockets[0]?.open();
    await transport.open('root');

    tree = snapshot(7, 8);
    sockets[0]?.receive({
      type: 'gateway.hello',
      protocol: 3,
      features: ['chat.v3'],
      epoch: 'replacement-epoch',
    });

    await vi.waitFor(() =>
      expect(transport.getSnapshot().conversations.records.root?.cursor).toBe(7),
    );
    // Sent under the new epoch, carrying what this client had reached under the old one. Anything
    // the replacement gateway holds past those cursors comes back before it says it is synced.
    expect(sockets[0]?.sentFrames()).toContainEqual({
      type: 'chat.subscribe',
      request_id: 'subscription-2',
      epoch: 'replacement-epoch',
      root_id: 'root',
      cursors: { root: 1, child: 2 },
    });
    transport.stop();
  });

  it('still recovers from a reset after an open the snapshot answered first', async () => {
    const sockets: FakeSocket[] = [];
    let hydrations = 0;
    const transport = createTransport(
      routeFetch(() => {
        hydrations += 1;
        return snapshot(1, 2);
      }),
      sockets,
    );

    transport.start();
    const socket = sockets[0];
    if (!socket) throw new Error('socket not created');
    // Silent to the subscribe, so the snapshot is what opens this chat.
    socket.autoSync = false;
    socket.open();
    await transport.open('root');
    const opened = hydrations;

    socket.receive({ type: 'gateway.chat.reset', conversation_id: 'root' });

    await vi.waitFor(() => expect(hydrations).toBe(opened + 1));
    transport.stop();
  });

  it('unsubscribes, rehydrates, and resubscribes after a reset', async () => {
    const sockets: FakeSocket[] = [];
    let tree = snapshot(1, 2);
    const transport = createTransport(
      routeFetch(() => tree),
      sockets,
    );

    transport.start();
    sockets[0]?.open();
    await vi.waitFor(() =>
      expect(transport.getSnapshot().conversations.root_ids).toContain('root'),
    );
    await transport.open('root');
    tree = snapshot(7, 8);
    sockets[0]?.receive({ type: 'gateway.chat.reset', conversation_id: 'child' });

    await vi.waitFor(() =>
      expect(transport.getSnapshot().conversations.records.root?.cursor).toBe(7),
    );
    const chatFrames = sockets[0]
      ?.sentFrames()
      .filter(frame => frame.type === 'chat.subscribe' || frame.type === 'chat.unsubscribe');
    expect(chatFrames).toEqual([
      {
        type: 'chat.subscribe',
        request_id: 'subscription-1',
        epoch: 'test-epoch',
        root_id: 'root',
        // The board's list is all this client had when it opened: a root, at no cursor at all.
        cursors: { root: 0 },
      },
      { type: 'chat.unsubscribe', root_id: 'root' },
      {
        type: 'chat.subscribe',
        request_id: 'subscription-2',
        epoch: 'test-epoch',
        root_id: 'root',
        cursors: { root: 7, child: 8 },
      },
    ]);
    expect(transport.getSnapshot().conversations.reset_ids).toEqual({});
    transport.stop();
  });

  it('restores the previous subscription when reset hydration fails transiently', async () => {
    const sockets: FakeSocket[] = [];
    const scheduled: Array<{ callback: () => void; delay: number }> = [];
    let hydration = 0;
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      const request = String(input);
      if (request.endsWith('/api/chat?root=1')) return json([conversation('root')]);
      hydration += 1;
      return hydration === 1
        ? json(snapshot(1, 2))
        : json({ error: { code: 'invalid', message: 'temporary' } }, 500);
    }) as typeof globalThis.fetch;
    const transport = createTransport(fetch, sockets, {
      setTimeout(callback, delay) {
        scheduled.push({ callback, delay });
        return {} as ReturnType<typeof globalThis.setTimeout>;
      },
      clearTimeout() {},
    });

    transport.start();
    sockets[0]?.open();
    await transport.open('root');
    sockets[0]?.receive({ type: 'gateway.chat.reset', conversation_id: 'root' });

    await vi.waitFor(() => expect(transport.getSnapshot().error).toBe('temporary'));
    expect(transport.getSnapshot().open_root_id).toBe('root');
    expect(sockets[0]?.sentFrames().filter(frame => frame.type === 'chat.subscribe')).toHaveLength(
      1,
    );
    expect(sockets[0]?.sentFrames()).toContainEqual({
      type: 'chat.unsubscribe',
      root_id: 'root',
    });
    expect(scheduled).toContainEqual(expect.objectContaining({ delay: 1_000 }));
    transport.stop();
  });

  it('lets a manual refresh replace paused reset recovery without a stale retry', async () => {
    const sockets: FakeSocket[] = [];
    const scheduled: Array<{ callback: () => void; handle: ReturnType<typeof setTimeout> }> = [];
    const cleared = new Set<ReturnType<typeof setTimeout>>();
    let hydration = 0;
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/api/chat?root=1')) return json([conversation('root')]);
      hydration += 1;
      if (hydration === 2) {
        return json({ error: { code: 'invalid', message: 'temporary' } }, 500);
      }
      return json(hydration === 1 ? snapshot(1, 2) : snapshot(7, 8));
    }) as typeof globalThis.fetch;
    const transport = createTransport(fetch, sockets, {
      setTimeout(callback) {
        const handle = {} as ReturnType<typeof setTimeout>;
        scheduled.push({ callback, handle });
        return handle;
      },
      clearTimeout(handle) {
        cleared.add(handle);
      },
    });

    transport.start();
    sockets[0]?.open();
    await transport.open('root');
    sockets[0]?.receive({ type: 'gateway.chat.reset', conversation_id: 'root' });
    await vi.waitFor(() => expect(scheduled).toHaveLength(1));
    const staleRetry = scheduled[0];

    await transport.refresh('root');
    staleRetry?.callback();

    expect(cleared).toContain(staleRetry?.handle);
    expect(hydration).toBe(3);
    expect(transport.getSnapshot().conversations.records.root?.cursor).toBe(7);
    expect(sockets[0]?.sentFrames().filter(frame => frame.type === 'chat.subscribe')).toHaveLength(
      2,
    );
    transport.stop();
  });

  it('serializes manual refresh with in-flight reset recovery', async () => {
    const sockets: FakeSocket[] = [];
    const resetHydration = deferred<Response>();
    const scheduled: Array<() => void> = [];
    let hydration = 0;
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/api/chat?root=1')) return json([conversation('root')]);
      hydration += 1;
      if (hydration === 1) return json(snapshot(1, 2));
      if (hydration === 2) return resetHydration.promise;
      return json({ error: { code: 'invalid', message: 'manual failure' } }, 500);
    }) as typeof globalThis.fetch;
    const transport = createTransport(fetch, sockets, {
      setTimeout(callback) {
        scheduled.push(callback);
        return {} as ReturnType<typeof globalThis.setTimeout>;
      },
      clearTimeout() {},
    });

    transport.start();
    sockets[0]?.open();
    await transport.open('root');
    sockets[0]?.receive({ type: 'gateway.chat.reset', conversation_id: 'root' });
    await vi.waitFor(() => expect(hydration).toBe(2));

    const refreshing = transport.refresh('root');
    await Promise.resolve();
    expect(hydration).toBe(2);
    resetHydration.resolve(json({ error: { code: 'invalid', message: 'reset failure' } }, 500));
    await expect(refreshing).rejects.toThrow('manual failure');

    expect(hydration).toBe(3);
    expect(transport.getSnapshot().open_conversation_id).toBe('root');
    expect(transport.getSnapshot().open_root_id).toBe('root');
    expect(scheduled.length).toBeGreaterThan(0);
    transport.stop();
  });

  it('removes a requested conversation after a not-found hydration', async () => {
    const sockets: FakeSocket[] = [];
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      const request = String(input);
      if (request.endsWith('/api/chat?root=1')) return json([conversation('gone')]);
      return json({ error: { code: 'not_found', message: 'gone' } }, 404);
    }) as typeof globalThis.fetch;
    // The gateway holds a tree that is not this one, so the subscribe is answered with a reset and
    // the snapshot's 404 is the only answer there is.
    const transport = createTransport(fetch, sockets, {}, () => snapshot(1, 2));

    transport.start();
    sockets[0]?.open();
    await vi.waitFor(() =>
      expect(transport.getSnapshot().conversations.root_ids).toContain('gone'),
    );
    await expect(transport.open('gone')).rejects.toThrow('gone');

    expect(transport.getSnapshot().conversations.root_ids).not.toContain('gone');
    expect(transport.getSnapshot().conversations.records.gone).toBeUndefined();
    expect(transport.getSnapshot().open_conversation_id).toBeNull();
    transport.stop();
  });

  it('preserves the root and falls back when an open child disappears', async () => {
    const sockets: FakeSocket[] = [];
    const transport = createTransport(
      routeFetch(() => snapshot(1, 2)),
      sockets,
    );
    transport.start();
    sockets[0]?.open();
    await transport.open('child');

    sockets[0]?.receive({
      type: 'gateway.chat.removed',
      conversation_id: 'child',
      reason: 'gone',
    });

    expect(transport.getSnapshot().conversations.records.root).toBeDefined();
    expect(transport.getSnapshot().conversations.records.child).toBeUndefined();
    expect(transport.getSnapshot().open_conversation_id).toBe('root');
    expect(transport.getSnapshot().open_root_id).toBe('root');
    transport.stop();
  });

  it('preserves the root when refreshing a missing child returns not found', async () => {
    const sockets: FakeSocket[] = [];
    let hydration = 0;
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/api/chat?root=1')) return json([conversation('root')]);
      hydration += 1;
      return hydration === 1
        ? json(snapshot(1, 2))
        : json({ error: { code: 'not_found', message: 'gone' } }, 404);
    }) as typeof globalThis.fetch;
    let tree = snapshot(1, 2);
    const transport = createTransport(fetch, sockets, {}, () => tree);
    transport.start();
    sockets[0]?.open();
    await transport.open('child');

    // The child is gone from the gateway too, so the subscribe carrying its cursor can only be
    // answered with a reset. Nothing here can succeed.
    tree = { root_id: 'root', nodes: [node(conversation('root'), 1)] };
    await expect(transport.refresh('child')).rejects.toThrow('gone');

    expect(transport.getSnapshot().conversations.records.root).toBeDefined();
    expect(transport.getSnapshot().conversations.records.child).toBeUndefined();
    expect(transport.getSnapshot().open_conversation_id).toBe('root');
    expect(transport.getSnapshot().open_root_id).toBe('root');
    transport.stop();
  });

  it('does not let a delayed startup list resurrect a removed root', async () => {
    const sockets: FakeSocket[] = [];
    const listResponse = deferred<Response>();
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/api/chat?root=1')) return listResponse.promise;
      return json(snapshot(1, 2));
    }) as typeof globalThis.fetch;
    const transport = createTransport(fetch, sockets);

    transport.start();
    sockets[0]?.open();
    sockets[0]?.receive({ type: 'gateway.chat.list', conversations: [conversation('root')] });
    sockets[0]?.receive({
      type: 'gateway.chat.removed',
      conversation_id: 'root',
      reason: 'gone',
    });
    listResponse.resolve(json([conversation('root')]));

    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    await Promise.resolve();
    expect(transport.getSnapshot().conversations.root_ids).toEqual([]);
    expect(transport.getSnapshot().conversations.records.root).toBeUndefined();
    transport.stop();
  });

  it('suppresses a startup list failure after the transport stops', async () => {
    const sockets: FakeSocket[] = [];
    const listResponse = deferred<Response>();
    const fetch = vi.fn(async () => listResponse.promise) as typeof globalThis.fetch;
    const transport = createTransport(fetch, sockets);

    transport.start();
    transport.stop();
    listResponse.reject(new Error('stale failure'));
    await Promise.resolve();
    await Promise.resolve();

    expect(transport.getSnapshot().error).toBeNull();
  });

  it('reconciles a user part that arrives before the prompt response', async () => {
    const sockets: FakeSocket[] = [];
    const promptResponse = deferred<Response>();
    const fetch = routeFetch(
      () => snapshot(1, 2),
      request => {
        if (request.endsWith('/prompt')) return promptResponse.promise;
        return null;
      },
    );
    const transport = createTransport(fetch, sockets);
    transport.start();
    sockets[0]?.open();
    await transport.open('root');

    const sending = transport.sendPrompt('root', 'hello');
    await vi.waitFor(() =>
      expect(transport.getSnapshot().conversations.records.root?.pending_prompts).toHaveLength(1),
    );
    sockets[0]?.receive({
      type: 'gateway.chat.parts',
      conversation_id: 'root',
      cursor: 3,
      parts: [textPart('root', 'echo-1', 'hello', 3, 'user')],
    });
    expect(transport.getSnapshot().conversations.records.root?.pending_prompts).toEqual([]);

    promptResponse.resolve(json({ ok: true, echo_part_id: 'echo-1' }));
    await sending;
    expect(transport.getSnapshot().conversations.records.root?.pending_prompts).toEqual([]);
    transport.stop();
  });

  it('keeps mutations read-only until the matching sync acknowledgement', async () => {
    const sockets: FakeSocket[] = [];
    const transport = createTransport(
      routeFetch(
        () => snapshot(1, 2),
        request => (request.endsWith('/interrupt') ? Promise.resolve(json({ ok: true })) : null),
      ),
      sockets,
    );
    transport.start();
    const socket = sockets[0];
    if (!socket) throw new Error('socket not created');
    socket.autoSync = false;
    socket.open();
    await transport.open('root');

    expect(transport.getSnapshot().mutations_enabled).toBe(false);
    await expect(transport.interrupt('root')).rejects.toThrow('read-only');
    socket.receive({
      type: 'gateway.chat.synced',
      request_id: 'wrong-request',
      root_id: 'root',
      epoch: 'test-epoch',
      cursors: { root: 1, child: 2 },
    });
    expect(transport.getSnapshot().mutations_enabled).toBe(false);

    // The last one: an open sends a subscribe of its own before the snapshot lands, and it is the
    // one the snapshot's own subscribe replaced that the transport is waiting on.
    const subscription = socket
      .sentFrames()
      .findLast(frame => frame.type === 'chat.subscribe') as Record<string, unknown>;
    socket.receive({
      type: 'gateway.chat.synced',
      request_id: subscription.request_id,
      root_id: subscription.root_id,
      epoch: subscription.epoch,
      cursors: subscription.cursors,
    });
    expect(transport.getSnapshot().mutations_enabled).toBe(true);
    await expect(transport.interrupt('root')).resolves.toBeUndefined();
    transport.stop();
  });

  it('posts exact question answers only after sync and with Crook ownership', async () => {
    const sockets: FakeSocket[] = [];
    const requests: Array<{ url: string; body: unknown }> = [];
    const fetch = routeFetch(
      () => questionSnapshot('crook'),
      (request, init) => {
        if (!request.endsWith('/question')) return null;
        requests.push({
          url: request,
          body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
        });
        return Promise.resolve(json({ ok: true }));
      },
    );
    const transport = createTransport(fetch, sockets);
    transport.start();
    const socket = sockets[0];
    if (!socket) throw new Error('socket not created');
    socket.autoSync = false;
    socket.open();
    await transport.open('root');

    await expect(
      transport.answerQuestion('root', 'provider-question', [['node', 'bun'], ['because']]),
    ).rejects.toThrow('read-only');
    // The last one: an open sends a subscribe of its own before the snapshot lands, and it is the
    // one the snapshot's own subscribe replaced that the transport is waiting on.
    const subscription = socket
      .sentFrames()
      .findLast(frame => frame.type === 'chat.subscribe') as Record<string, unknown>;
    socket.receive({
      type: 'gateway.chat.synced',
      request_id: subscription.request_id,
      root_id: subscription.root_id,
      epoch: subscription.epoch,
      cursors: subscription.cursors,
    });

    await transport.answerQuestion('root', 'provider-question', [['node', 'bun'], ['because']]);

    expect(requests).toEqual([
      {
        url: 'http://gateway.test/api/chat/root/question',
        body: {
          question_id: 'provider-question',
          answers: [['node', 'bun'], ['because']],
        },
      },
    ]);
    transport.stop();
  });

  it('rejects question answers while Herdr owns the conversation', async () => {
    const sockets: FakeSocket[] = [];
    const questionRequest = vi.fn();
    const transport = createTransport(
      routeFetch(
        () => questionSnapshot('herdr'),
        request => {
          if (!request.endsWith('/question')) return null;
          questionRequest();
          return Promise.resolve(json({ ok: true }));
        },
      ),
      sockets,
    );
    transport.start();
    sockets[0]?.open();
    await transport.open('root');

    await expect(transport.answerQuestion('root', 'provider-question', [['node']])).rejects.toThrow(
      'Respond in Herdr',
    );
    expect(questionRequest).not.toHaveBeenCalled();
    transport.stop();
  });

  it('marks an uncertain prompt unknown and retries with the same client prompt ID', async () => {
    const sockets: FakeSocket[] = [];
    const bodies: Array<Record<string, unknown>> = [];
    let attempts = 0;
    const fetch = routeFetch(
      () => snapshot(1, 2),
      (request, init) => {
        if (!request.endsWith('/prompt')) return null;
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        attempts += 1;
        return attempts === 1
          ? Promise.reject(new TypeError('network disconnected'))
          : Promise.resolve(json({ ok: true, echo_part_id: 'echo-1' }));
      },
    );
    const transport = createTransport(fetch, sockets);
    transport.start();
    sockets[0]?.open();
    await transport.open('root');

    await expect(
      transport.sendPrompt('root', 'hello', [
        { name: 'note.txt', media_type: 'text/plain', url: 'data:text/plain,hello' },
      ]),
    ).rejects.toThrow('network disconnected');
    const unknown = transport.getSnapshot().conversations.records.root?.pending_prompts[0];
    expect(unknown?.state).toBe('delivery_unknown');
    expect(attempts).toBe(1);

    await transport.retryPrompt('root', String(unknown?.id));

    expect(bodies[1]?.client_prompt_id).toBe(bodies[0]?.client_prompt_id);
    expect(bodies[0]?.attachments).toEqual([
      { name: 'note.txt', media_type: 'text/plain', url: 'data:text/plain,hello' },
    ]);
    expect(transport.getSnapshot().conversations.records.root?.pending_prompts[0]?.state).toBe(
      'accepted',
    );
    transport.stop();
  });

  it('reports the cache as read once it has been, and even when there is none', async () => {
    const sockets: FakeSocket[] = [];
    const transport = createTransport(
      routeFetch(() => snapshot(1, 2)),
      sockets,
    );

    expect(transport.getSnapshot().cache_loaded).toBe(false);
    transport.start();
    await vi.waitFor(() => expect(transport.getSnapshot().cache_loaded).toBe(true));

    transport.stop();
  });

  it('paints cached roots and detail before the startup list resolves', async () => {
    const storage = new MemoryCacheStorage();
    const cache = new ChatCache('scope', storage);
    await cache.replaceConversations([conversation('root')]);
    await cache.writeSnapshot(snapshot(6, 7));
    await cache.writeGateway('test-epoch');
    await cache.writePrompt({
      id: 'interrupted-prompt',
      conversation_id: 'root',
      text: 'do not resend',
      attachments: [],
      created_at: NOW - 10,
      echo_part_id: null,
      state: 'submitting',
      error: null,
    });
    const listResponse = deferred<Response>();
    const sockets: FakeSocket[] = [];
    let promptRequests = 0;
    const transport = new ConversationTransport(
      { baseUrl: 'http://gateway.test', token: 'secret' },
      {
        cache,
        fetch: vi.fn(async (input: RequestInfo | URL) => {
          if (String(input).endsWith('/api/chat?root=1')) return listResponse.promise;
          if (String(input).endsWith('/prompt')) promptRequests += 1;
          return json(snapshot(6, 7));
        }) as typeof globalThis.fetch,
        createSocket(url) {
          const socket = new FakeSocket(url);
          sockets.push(socket);
          return socket;
        },
        now: () => NOW,
      },
    );

    transport.start();
    await vi.waitFor(() =>
      expect(transport.getSnapshot().conversations.root_ids).toEqual(['root']),
    );
    await transport.open('child');

    expect(transport.getSnapshot().open_conversation_id).toBe('child');
    expect(transport.getSnapshot().conversations.records.child?.cursor).toBe(7);
    expect(transport.getSnapshot().mutations_enabled).toBe(false);
    expect(transport.getSnapshot().list_authoritative).toBe(false);
    expect(transport.getSnapshot().conversations.records.root?.pending_prompts[0]?.state).toBe(
      'delivery_unknown',
    );
    expect(promptRequests).toBe(0);
    transport.stop();
    listResponse.resolve(json([conversation('root')]));
  });

  it('replaces a cold cached snapshot when the persisted gateway epoch differs', async () => {
    const cache = new ChatCache('scope', new MemoryCacheStorage());
    await cache.replaceConversations([conversation('root')]);
    await cache.writeSnapshot(snapshot(1, 2));
    await cache.writeGateway('old-epoch');
    const sockets: FakeSocket[] = [];
    const transport = new ConversationTransport(
      { baseUrl: 'http://gateway.test', token: 'secret' },
      {
        cache,
        fetch: routeFetch(() => snapshot(8, 9)),
        createSocket(url) {
          const socket = new FakeSocket(url);
          socket.tree = () => snapshot(8, 9);
          sockets.push(socket);
          return socket;
        },
        now: () => NOW,
      },
    );
    transport.start();
    await transport.open('child');
    expect(transport.getSnapshot().conversations.records.child?.cursor).toBe(2);

    sockets[0]?.open();

    await vi.waitFor(() =>
      expect(transport.getSnapshot().conversations.records.child?.cursor).toBe(9),
    );
    expect(transport.getSnapshot().mutations_enabled).toBe(true);
    expect((await cache.snapshotForConversation('child'))?.nodes[1]?.cursor).toBe(9);
    transport.stop();
  });

  it('calls timer adapters without using the transport as their receiver', async () => {
    const sockets: FakeSocket[] = [];
    const timers = new Set<ReturnType<typeof globalThis.setTimeout>>();
    const setTimeout = function (
      this: unknown,
      _callback: () => void,
      _delay: number,
    ): ReturnType<typeof globalThis.setTimeout> {
      if (this !== undefined) throw new TypeError('Illegal invocation');
      const timer = {} as ReturnType<typeof globalThis.setTimeout>;
      timers.add(timer);
      return timer;
    };
    const clearTimeout = function (
      this: unknown,
      timer: ReturnType<typeof globalThis.setTimeout>,
    ): void {
      if (this !== undefined) throw new TypeError('Illegal invocation');
      timers.delete(timer);
    };
    const transport = createTransport(
      routeFetch(
        () => snapshot(1, 2),
        request =>
          request.endsWith('/prompt')
            ? Promise.resolve(json({ ok: true, echo_part_id: 'echo' }))
            : null,
      ),
      sockets,
      { setTimeout, clearTimeout },
    );
    transport.start();
    sockets[0]?.open();
    await transport.open('root');

    await expect(transport.sendPrompt('root', 'hello')).resolves.toEqual({
      ok: true,
      echo_part_id: 'echo',
    });
    transport.stop();
    expect(timers.size).toBe(0);
  });

  it('uses a watchdog to re-enable a still-pending permission', async () => {
    const sockets: FakeSocket[] = [];
    const scheduled: Array<{ callback: () => void; delay: number }> = [];
    const transport = createTransport(
      routeFetch(() => permissionSnapshot()),
      sockets,
      {
        setTimeout(callback, delay) {
          scheduled.push({ callback, delay });
          return {} as ReturnType<typeof globalThis.setTimeout>;
        },
      },
    );
    transport.start();
    sockets[0]?.open();
    await transport.open('root');

    await transport.respondPermission('root', 'permission-1', 'deny');
    expect(
      transport.getSnapshot().conversations.records.root?.permission_responses['permission-1'],
    ).toBeDefined();
    const watchdog = scheduled.find(timer => timer.delay === PERMISSION_WATCHDOG_MS);
    watchdog?.callback();

    const root = transport.getSnapshot().conversations.records.root;
    expect(root?.permission_responses).toEqual({});
    expect(root?.pending_permission_ids).toEqual(['permission-part']);
    transport.stop();
  });

  it('ignores a stale permission watchdog after a retry', async () => {
    const sockets: FakeSocket[] = [];
    const scheduled: Array<{ callback: () => void; delay: number }> = [];
    const transport = createTransport(
      routeFetch(() => permissionSnapshot()),
      sockets,
      {
        setTimeout(callback, delay) {
          scheduled.push({ callback, delay });
          return {} as ReturnType<typeof globalThis.setTimeout>;
        },
        clearTimeout() {},
      },
    );
    transport.start();
    sockets[0]?.open();
    await transport.open('root');

    await transport.respondPermission('root', 'permission-1', 'deny');
    const firstResponse =
      transport.getSnapshot().conversations.records.root?.permission_responses['permission-1'];
    await transport.respondPermission('root', 'permission-1', 'deny');
    const secondResponse =
      transport.getSnapshot().conversations.records.root?.permission_responses['permission-1'];
    scheduled[0]?.callback();

    expect(secondResponse?.id).not.toBe(firstResponse?.id);
    expect(
      transport.getSnapshot().conversations.records.root?.permission_responses['permission-1']?.id,
    ).toBe(secondResponse?.id);
    transport.stop();
  });

  it('does not let an older failed permission request cancel a newer watchdog', async () => {
    const sockets: FakeSocket[] = [];
    const scheduled: Array<{ callback: () => void; delay: number }> = [];
    const firstPermission = deferred<Response>();
    let permissionRequests = 0;
    const fetch = routeFetch(
      () => permissionSnapshot(),
      request => {
        if (!request.endsWith('/permission')) return null;
        permissionRequests += 1;
        return permissionRequests === 1
          ? firstPermission.promise
          : Promise.resolve(json({ ok: true }));
      },
    );
    const transport = createTransport(fetch, sockets, {
      setTimeout(callback, delay) {
        scheduled.push({ callback, delay });
        return {} as ReturnType<typeof globalThis.setTimeout>;
      },
      clearTimeout() {},
    });
    transport.start();
    sockets[0]?.open();
    await transport.open('root');

    const first = transport.respondPermission('root', 'permission-1', 'deny');
    scheduled[0]?.callback();
    await transport.respondPermission('root', 'permission-1', 'deny');
    firstPermission.resolve(json({ error: { code: 'invalid', message: 'late failure' } }, 500));
    await expect(first).rejects.toThrow('late failure');
    scheduled[1]?.callback();

    expect(transport.getSnapshot().conversations.records.root?.permission_responses).toEqual({});
    transport.stop();
  });

  it('routes generic launch and conversation actions without source-specific parameters', async () => {
    const sockets: FakeSocket[] = [];
    const requests: Array<{ url: string; method: string; body: unknown }> = [];
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
      requests.push({ url, method, body });
      if (url.endsWith('/api/chat?root=1')) return json([]);
      if (url.endsWith('/api/chat/profiles')) {
        return json([
          {
            id: 'opaque-profile',
            label: 'Choice',
            icon: null,
            models: ['provider/model-a'],
          },
        ]);
      }
      if (url.endsWith('/api/chat') && method === 'POST') return json(conversation('launched'));
      if (url.endsWith('/api/chat/launched') && method === 'GET') {
        return json({
          root_id: 'launched',
          nodes: [node(conversation('launched'), 0)],
        });
      }
      return json({ ok: true });
    }) as typeof globalThis.fetch;
    const transport = createTransport(fetch, sockets);
    transport.start();
    sockets[0]?.open();

    await expect(transport.profiles()).resolves.toEqual([
      {
        id: 'opaque-profile',
        label: 'Choice',
        icon: null,
        models: ['provider/model-a'],
      },
    ]);
    await transport.launch({
      profile_id: 'opaque-profile',
      cwd: '/tmp',
      title: 'Title',
      model: 'provider/model-a',
    });
    expect(transport.getSnapshot().conversations.root_ids).toContain('launched');
    await transport.open('launched');
    await transport.interrupt('launched');
    await transport.rename('launched', 'Renamed');
    await transport.close('launched');

    expect(requests).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          url: 'http://gateway.test/api/chat',
          method: 'POST',
          body: {
            profile_id: 'opaque-profile',
            cwd: '/tmp',
            title: 'Title',
            model: 'provider/model-a',
          },
        }),
        expect.objectContaining({
          url: 'http://gateway.test/api/chat/launched/interrupt',
          method: 'POST',
        }),
        expect.objectContaining({
          url: 'http://gateway.test/api/chat/launched/rename',
          method: 'POST',
          body: { title: 'Renamed' },
        }),
        expect.objectContaining({
          url: 'http://gateway.test/api/chat/launched',
          method: 'DELETE',
        }),
      ]),
    );
    transport.stop();
  });

  it('keeps the open tree on screen while it re-hydrates itself', async () => {
    const sockets: FakeSocket[] = [];
    const hydration = deferred<Response>();
    let requests = 0;
    const transport = createTransport(
      routeFetch(
        () => snapshot(1, 2),
        request => {
          if (!request.endsWith('/api/chat/root')) return null;
          requests += 1;
          return requests === 1 ? Promise.resolve(json(snapshot(1, 2))) : hydration.promise;
        },
      ),
      sockets,
    );

    transport.start();
    sockets[0]?.open();
    await transport.open('root');
    sockets[0]?.receive({ type: 'gateway.chat.reset', conversation_id: 'root' });
    await vi.waitFor(() => expect(requests).toBe(2));

    // Mid-rehydration: still read-only, but the transcript is still there to read.
    const during = transport.getSnapshot();
    expect(during.open_root_id).toBe('root');
    expect(during.conversations.records.root?.parts).toBeDefined();
    expect(during.mutations_enabled).toBe(false);

    hydration.resolve(json(snapshot(7, 8)));
    await vi.waitFor(() =>
      expect(transport.getSnapshot().conversations.records.root?.cursor).toBe(7),
    );
    expect(transport.getSnapshot().open_root_id).toBe('root');
    transport.stop();
  });

  it('blanks the open root when a different conversation is opened', async () => {
    const sockets: FakeSocket[] = [];
    const hydration = deferred<Response>();
    const transport = createTransport(
      routeFetch(
        () => snapshot(1, 2),
        request => (request.endsWith('/api/chat/other') ? hydration.promise : null),
      ),
      sockets,
    );

    transport.start();
    sockets[0]?.open();
    await transport.open('root');
    const opening = transport.open('other');
    await vi.waitFor(() => expect(transport.getSnapshot().open_conversation_id).toBe('other'));

    expect(transport.getSnapshot().open_root_id).toBeNull();
    hydration.resolve(json({ root_id: 'other', nodes: [node(conversation('other'), 1)] }));
    await opening;
    expect(transport.getSnapshot().open_root_id).toBe('other');
    transport.stop();
  });

  it('drops conversations a gateway list no longer contains', async () => {
    const sockets: FakeSocket[] = [];
    const transport = createTransport(
      routeFetch(() => snapshot(1, 2)),
      sockets,
    );

    transport.start();
    sockets[0]?.open();
    await transport.open('root');
    await vi.waitFor(() =>
      expect(transport.getSnapshot().conversations.records.child).toBeDefined(),
    );

    sockets[0]?.receive({ type: 'gateway.chat.list', conversations: [conversation('other')] });

    const state = transport.getSnapshot();
    expect(Object.keys(state.conversations.records)).toEqual(['other']);
    expect(state.open_conversation_id).toBeNull();
    expect(state.open_root_id).toBeNull();
    transport.stop();
  });
});

function createTransport(
  fetch: typeof globalThis.fetch,
  sockets: FakeSocket[],
  timers: Partial<
    Pick<
      ConversationTransportOptions,
      'setTimeout' | 'clearTimeout' | 'setInterval' | 'clearInterval'
    >
  > = {},
  tree: (() => ChatTreeSnapshot) | null = null,
): ConversationTransport {
  return new ConversationTransport(
    { baseUrl: 'http://gateway.test', token: 'secret' },
    {
      fetch,
      createSocket(url) {
        const socket = new FakeSocket(url);
        socket.tree = tree ?? (fetch as RoutedFetch).tree ?? null;
        sockets.push(socket);
        return socket;
      },
      now: () => NOW,
      cache: null,
      ...timers,
    },
  );
}

/**
 * A fetch that also remembers what the gateway behind it holds, so {@link createTransport} can give
 * the socket the same tree. Both legs of an open ask the same gateway; a fake where only one of them
 * knows the answer is a gateway that does not exist.
 */
type RoutedFetch = typeof globalThis.fetch & { tree?: () => ChatTreeSnapshot };

function routeFetch(
  nextSnapshot: () => ChatTreeSnapshot,
  override: (request: string, init?: RequestInit) => Promise<Response> | null = () => null,
): RoutedFetch {
  const impl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = String(input);
    const overridden = override(request, init);
    if (overridden) return overridden;
    if (request.endsWith('/api/chat?root=1')) return json([conversation('root')]);
    if (request.endsWith('/permission')) return json({ ok: true });
    return json(nextSnapshot());
  }) as RoutedFetch;
  impl.tree = nextSnapshot;
  return impl;
}

class FakeSocket implements WebSocketLike {
  readyState = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  readonly sent: string[] = [];
  autoSync = true;
  /** Turn this off to model the socket the phone actually gets back: open, writable, and silent. */
  autoPong = true;
  /**
   * What this socket's gateway holds, so a subscribe is answered the way the real one answers it:
   * the tree first — resolved from any id in it, at whatever the sender's cursors do not cover —
   * and the synced frame naming the real root last. Left null, only the synced frame comes back.
   */
  tree: (() => ChatTreeSnapshot) | null = null;

  constructor(readonly url: string) {}

  open(): void {
    this.readyState = 1;
    this.onopen?.({});
    this.receive({
      type: 'gateway.hello',
      protocol: 3,
      features: ['chat.v3'],
      epoch: 'test-epoch',
    });
  }

  receive(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  receiveRaw(data: string): void {
    this.onmessage?.({ data });
  }

  closeFromServer(): void {
    this.readyState = 3;
    this.onclose?.({});
  }

  send(data: string): void {
    this.sent.push(data);
    const frame = JSON.parse(data) as Record<string, unknown>;
    if (frame.type === 'ping') {
      if (this.autoPong) this.receiveRaw('pong');
      return;
    }
    if (this.autoSync && frame.type === 'chat.subscribe') {
      const tree = this.tree?.();
      // A gateway that has been told what it holds answers for a conversation it does not hold the
      // way the real one does: a reset, not a sync. One that has been told nothing agrees with
      // whatever it is asked.
      const cursors = (frame.cursors ?? {}) as Record<string, number>;
      const known = new Set(tree?.nodes.map(node => node.conversation.id));
      if (
        tree &&
        (!known.has(frame.root_id as string) || Object.keys(cursors).some(id => !known.has(id)))
      ) {
        this.receive({ type: 'gateway.chat.reset', conversation_id: frame.root_id });
        return;
      }
      for (const node of tree?.nodes ?? []) {
        const from = cursors[node.conversation.id] ?? 0;
        if (node.cursor <= from) continue;
        this.receive({ type: 'gateway.chat.conversation', conversation: node.conversation });
        const parts = node.parts.filter(part => part.seq > from);
        if (parts.length > 0) {
          this.receive({
            type: 'gateway.chat.parts',
            conversation_id: node.conversation.id,
            cursor: node.cursor,
            parts,
          });
        }
      }
      this.receive({
        type: 'gateway.chat.synced',
        request_id: frame.request_id,
        root_id: tree?.root_id ?? frame.root_id,
        epoch: frame.epoch,
        // What the gateway holds, not what the sender offered: the frame reports where this socket
        // has been brought up to, which is the whole point of the client keeping it.
        cursors: tree
          ? Object.fromEntries(tree.nodes.map(node => [node.conversation.id, node.cursor]))
          : frame.cursors,
      });
    }
  }

  close(): void {
    this.readyState = 3;
    this.onclose?.({});
  }

  sentFrames(): Array<Record<string, unknown>> {
    return this.sent.map(value => JSON.parse(value) as Record<string, unknown>);
  }
}

class MemoryCacheStorage implements ChatCacheStorage {
  private readonly stores = new Map<ChatCacheStore, Map<string, Record<string, unknown>>>();

  async getAll<T>(store: ChatCacheStore): Promise<T[]> {
    return [...(this.stores.get(store)?.values() ?? [])] as T[];
  }

  async put<T extends { key: string }>(store: ChatCacheStore, value: T): Promise<void> {
    const records = this.stores.get(store) ?? new Map<string, Record<string, unknown>>();
    records.set(value.key, structuredClone(value) as Record<string, unknown>);
    this.stores.set(store, records);
  }

  async delete(store: ChatCacheStore, key: string): Promise<void> {
    this.stores.get(store)?.delete(key);
  }
}

function snapshot(rootCursor: number, childCursor: number): ChatTreeSnapshot {
  return {
    root_id: 'root',
    nodes: [
      node(conversation('root'), rootCursor),
      node(conversation('child', { parent_id: 'root', root_id: 'root', depth: 1 }), childCursor),
    ],
  };
}

function permissionSnapshot(): ChatTreeSnapshot {
  const permission = permissionPart();
  return {
    root_id: 'root',
    nodes: [
      {
        ...node(conversation('root'), 1),
        parts: [permission],
        pending_permissions: [permission],
      },
    ],
  };
}

function questionSnapshot(owner: 'herdr' | 'crook'): ChatTreeSnapshot {
  const question = questionPart();
  return {
    root_id: 'root',
    nodes: [
      {
        ...node(
          conversation('root', {
            control: {
              owner,
              state: 'active',
              target: null,
              available_targets: owner === 'crook' ? ['herdr'] : ['crook'],
            },
          }),
          1,
        ),
        parts: [question],
        pending_questions: [question],
      },
    ],
  };
}

function node(value: Conversation, cursor: number): ChatTreeSnapshot['nodes'][number] {
  return {
    conversation: value,
    parts: [],
    pending_permissions: [],
    cursor,
    truncated_before_seq: null,
  };
}

function conversation(id: string, overrides: Partial<Conversation> = {}): Conversation {
  return {
    id,
    parent_id: null,
    root_id: id,
    depth: 0,
    presentation: { label: 'Agent', icon: null },
    title: id,
    subtitle: null,
    agent: null,
    cwd: '/tmp',
    status: 'idle',
    attention: null,
    model: null,
    tokens: null,
    features: ['prompt.text'],
    created_at: NOW,
    updated_at: NOW,
    seq: 0,
    ...overrides,
  };
}

function textPart(
  conversationId: string,
  id: string,
  text: string,
  seq: number,
  role: TextPart['role'] = 'assistant',
): TextPart {
  return {
    id,
    conversation_id: conversationId,
    message_id: null,
    role,
    seq,
    created_at: NOW,
    updated_at: NOW,
    streaming: false,
    type: 'text',
    text,
    format: 'plain',
    language: null,
  };
}

function permissionPart(): PermissionPart {
  return {
    id: 'permission-part',
    conversation_id: 'root',
    message_id: null,
    role: 'assistant',
    seq: 1,
    created_at: NOW,
    updated_at: NOW,
    streaming: false,
    type: 'permission',
    permission_id: 'permission-1',
    prompt: 'Continue?',
    detail: null,
    detail_format: 'text',
    options: [{ id: 'deny', label: 'Deny', tone: 'reject' }],
    choices: [],
    state: 'pending',
    answered_with: null,
    call_id: null,
    expires_at: null,
  };
}

function questionPart(): QuestionPart {
  return {
    id: 'question-part',
    conversation_id: 'root',
    message_id: null,
    role: 'assistant',
    seq: 1,
    created_at: NOW,
    updated_at: NOW,
    streaming: false,
    type: 'question',
    question_id: 'provider-question',
    questions: [
      {
        header: 'Runtime',
        prompt: 'Which runtime?',
        options: [{ id: 'node', label: 'Node.js' }],
        multiple: false,
        custom: false,
      },
    ],
    state: 'pending',
    answers: null,
  };
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
