import type {
  HerdrEventEnvelope,
  HerdrMethod,
  RequestParamsMap,
  ResultFor,
  Subscription,
} from '@crook/shared';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  createHerdrObserverClient,
  createHerdrTransferClient,
  type HerdrObserverMethod,
  type HerdrRequestClient,
  type HerdrTransferMethod,
} from './herdr-clients';

class FakeFullClient implements HerdrRequestClient<HerdrMethod> {
  readonly request = vi.fn(
    async <TMethod extends HerdrMethod>(
      _method: TMethod,
      _params: RequestParamsMap[TMethod],
    ): Promise<ResultFor<TMethod>> => ({ type: 'ok' }) as ResultFor<TMethod>,
  );
  readonly subscribe = vi.fn(async (_subscriptions: Subscription[]) => {});
  readonly onEvent = vi.fn((_listener: (envelope: HerdrEventEnvelope) => void) => () => {});
}

describe('narrowed Herdr clients', () => {
  it('exposes only read operations to observers at compile time', async () => {
    const full = new FakeFullClient();
    const observer = createHerdrObserverClient(full);

    await observer.request('pane.read', { pane_id: 'pane-1', source: 'visible' });
    expectTypeOf<
      Extract<HerdrObserverMethod, 'pane.send_keys' | 'pane.close'>
    >().toEqualTypeOf<never>();

    expect(full.request).toHaveBeenCalledWith('pane.read', {
      pane_id: 'pane-1',
      source: 'visible',
    });
  });

  it('withdraws a scope so a dead pane cannot poison the event stream', async () => {
    const full = new FakeFullClient();
    const observer = createHerdrObserverClient(full);
    const latest = () => full.subscribe.mock.lastCall?.[0] ?? [];

    await observer.subscribe([{ type: 'pane.created' }]);
    const pane = observer.scope?.('pane:pane-1');
    await pane?.set([
      { type: 'pane.updated', pane_id: 'pane-1' },
      { type: 'pane.agent_status_changed', pane_id: 'pane-1' },
    ]);
    expect(latest()).toHaveLength(3);

    // Herdr accepts a subscription naming a pane that no longer exists and then silently stops
    // delivering every event on the connection, so an observer's subscriptions must leave with it.
    await pane?.release();

    expect(latest()).toEqual([{ type: 'pane.created' }]);
  });

  it('limits transfer capabilities at compile time and at runtime', async () => {
    const full = new FakeFullClient();
    const transfer = createHerdrTransferClient(full);

    await transfer.request('pane.send_keys', { pane_id: 'pane-1', keys: ['ctrl+c'] });
    expectTypeOf<
      Extract<HerdrTransferMethod, 'agent.prompt' | 'pane.close'>
    >().toEqualTypeOf<never>();
    const bypassed = transfer as unknown as HerdrRequestClient<HerdrMethod>;

    expect(() => bypassed.request('agent.prompt', { target: 'pane-1', text: 'unsafe' })).toThrow(
      'Herdr method is not available through this capability',
    );
    expect(full.request).toHaveBeenCalledTimes(1);
  });
});
