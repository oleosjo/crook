import type {
  HerdrEventEnvelope,
  HerdrMethod,
  RequestParamsMap,
  ResultFor,
  Subscription,
} from '@crook/shared';

export type HerdrObserverMethod =
  | 'session.snapshot'
  | 'agent.get'
  | 'pane.get'
  | 'pane.process_info'
  | 'pane.read';

export type HerdrTransferMethod =
  | HerdrObserverMethod
  | 'pane.send_keys'
  | 'pane.send_input'
  | 'pane.report_agent'
  | 'pane.release_agent';

export interface HerdrRequestClient<TMethod extends HerdrMethod> {
  request<TRequested extends TMethod>(
    method: TRequested,
    params: RequestParamsMap[TRequested],
  ): Promise<ResultFor<TRequested>>;
}

/**
 * A named, withdrawable slice of the shared subscription set.
 *
 * Herdr's `events.subscribe` replaces the whole set, so every caller's subscriptions have to be
 * resent together — which historically meant they could only ever accumulate. They must be
 * withdrawable, because a subscription naming a pane that no longer exists is not inert: see
 * {@link createHerdrObserverClient}.
 */
export interface HerdrSubscriptionScope {
  set(subscriptions: Subscription[]): Promise<void>;
  release(): Promise<void>;
}

export interface HerdrObserverClient extends HerdrRequestClient<HerdrObserverMethod> {
  subscribe(subscriptions: Subscription[]): Promise<void>;
  /**
   * Optional so test doubles can stay a three-method literal; a client without it can only add
   * subscriptions, which is safe for the fixed set discovery holds for the life of the process.
   */
  scope?(key: string): HerdrSubscriptionScope;
  onEvent(listener: (envelope: HerdrEventEnvelope) => void): () => void;
}

export type HerdrTransferClient = HerdrRequestClient<HerdrTransferMethod>;

export interface FullHerdrClient extends HerdrRequestClient<HerdrMethod> {
  subscribe(subscriptions: Subscription[]): Promise<void>;
  onEvent(listener: (envelope: HerdrEventEnvelope) => void): () => void;
}

const OBSERVER_METHODS = new Set<HerdrMethod>([
  'session.snapshot',
  'agent.get',
  'pane.get',
  'pane.process_info',
  'pane.read',
]);

const TRANSFER_METHODS = new Set<HerdrMethod>([
  ...OBSERVER_METHODS,
  'pane.send_keys',
  'pane.send_input',
  'pane.report_agent',
  'pane.release_agent',
]);

class RestrictedRequester<TMethod extends HerdrMethod> implements HerdrRequestClient<TMethod> {
  constructor(
    private readonly client: HerdrRequestClient<HerdrMethod>,
    private readonly methods: ReadonlySet<HerdrMethod>,
  ) {}

  request<TRequested extends TMethod>(
    method: TRequested,
    params: RequestParamsMap[TRequested],
  ): Promise<ResultFor<TRequested>> {
    if (!this.methods.has(method)) {
      throw new Error(`Herdr method is not available through this capability: ${method}`);
    }
    return this.client.request(method, params);
  }
}

/**
 * Shares one Herdr subscription connection between discovery and every pane observer.
 *
 * Subscriptions are held per scope and the union is resent whenever any scope changes, so a scope
 * can be withdrawn as well as added. That matters more than it sounds: a subscription of type
 * `pane.agent_status_changed` or `pane.scroll_changed` naming a pane that no longer exists silently
 * kills the entire event stream for the connection — accepted without error, and then not one event
 * for any pane, ever again. An observer that only ever added its subscriptions therefore poisoned
 * the gateway the moment its pane went away, which every transfer arranges. The symptom is a
 * terminal scrape frozen mid-screen and a status stuck at whatever it last was.
 */
export function createHerdrObserverClient(client: FullHerdrClient): HerdrObserverClient {
  const requester = new RestrictedRequester<HerdrObserverMethod>(client, OBSERVER_METHODS);
  const scopes = new Map<string, Subscription[]>();
  const flush = () => {
    const merged = new Map<string, Subscription>();
    for (const values of scopes.values()) {
      for (const value of values) merged.set(JSON.stringify(value), value);
    }
    return client.subscribe([...merged.values()]);
  };
  return {
    request: (method, params) => requester.request(method, params),
    subscribe: values => {
      scopes.set('shared', [...(scopes.get('shared') ?? []), ...values]);
      return flush();
    },
    scope: key => ({
      set: values => {
        scopes.set(`scope:${key}`, values);
        return flush();
      },
      release: () => {
        if (!scopes.delete(`scope:${key}`)) return Promise.resolve();
        return flush();
      },
    }),
    onEvent: listener => client.onEvent(listener),
  };
}

export function createHerdrTransferClient(client: FullHerdrClient): HerdrTransferClient {
  return new RestrictedRequester(client, TRANSFER_METHODS);
}
