import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { GatewayConfig } from './config';
import { loadConfig, saveConfig } from './config';
import { ConversationTransport, type ConversationTransportState } from './conversation-transport';

interface ConversationsController extends ConversationTransportState {
  config: GatewayConfig;
  setConfig(config: GatewayConfig): void;
  client: ConversationTransport;
}

export function useConversations(): ConversationsController {
  const [config, setConfigState] = useState<GatewayConfig>(() => loadConfig());
  const client = useMemo(() => new ConversationTransport(config), [config]);
  const state = useSyncExternalStore(client.subscribe, client.getSnapshot, client.getSnapshot);

  /*
   * A phone does not close this app, it leaves it. iOS suspends the page, the tunnel it was talking
   * over re-handshakes, and the socket that comes back is frequently dead without ever having said
   * so — nothing on the page can tell, because no close event arrives. So coming back to the app
   * asks the gateway to prove the connection is alive, and regaining the network drops it outright:
   * whatever path a live socket was pinned to, that one is gone.
   *
   * `pageshow` is here for iOS specifically, which restores a page from its back-forward cache
   * without always firing `visibilitychange` on the way in.
   */
  useEffect(() => {
    client.start();
    const onVisible = () => {
      if (document.visibilityState === 'visible') client.probe();
    };
    const onRestored = (event: PageTransitionEvent) => {
      if (event.persisted) client.reconnect();
    };
    const onOnline = () => client.reconnect();
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('pageshow', onRestored);
    window.addEventListener('online', onOnline);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('pageshow', onRestored);
      window.removeEventListener('online', onOnline);
      client.stop();
    };
  }, [client]);

  return {
    ...state,
    config,
    setConfig(next) {
      saveConfig(next);
      setConfigState(next);
    },
    client,
  };
}
