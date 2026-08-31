import { useCallback, useEffect, useRef } from 'react';
import type { GatewayConfig } from './config';
import { TerminalConnection } from './terminal-connection';

/**
 * Holds the Herdr session at this screen's shape for as long as an agent is open, and offers a way
 * to type into it.
 *
 * The raw terminal Crook shows is a scrape of a pane, and a pane's width is not Crook's to choose:
 * Herdr keeps one pty per pane, shared by every attached client, and it is laid out for whichever
 * client last stated a size. Read from a phone that is a desktop screenshot — 121 columns of TUI
 * that can only be shrunk toward illegibility, which is what the FIT control was doing.
 *
 * A client attached at this screen's size makes Herdr lay the session out for this screen, and then
 * the scrape arrives already reflowed. So this attaches one and holds it, rendering nothing: the
 * output is discarded, and the only thing being claimed is the shape. Closing the agent releases
 * it and the desktop gets its own layout back.
 *
 * Since the attachment is already open, it is also the cheapest way to answer a TUI that is asking
 * a question — hence the returned writer. The caveat that comes with it: this is a separate Herdr
 * *client*, so what it types goes to whichever pane that session has focused. Normally that is the
 * agent pane being previewed, but it is not guaranteed to be if focus has moved. That is the price
 * of the pty path over addressing a pane directly.
 *
 * Deliberately a different pty from the terminal sheet's. Both can be open, and two attachments to
 * one pty argue about size.
 */

const REFLOW_SESSION = 'reflow';

export function useTerminalPane(
  config: GatewayConfig,
  geometry: { cols: number; rows: number } | null,
): (data: string) => void {
  const cols = geometry?.cols ?? 0;
  const rows = geometry?.rows ?? 0;
  const active = cols > 0 && rows > 0;
  const connectionRef = useRef<TerminalConnection | null>(null);
  // Read by the effect that opens the connection without being a dependency of it, so the shape at
  // the moment of opening is current even though changing shape no longer reopens anything.
  const geometryRef = useRef({ cols, rows });
  geometryRef.current = { cols, rows };

  /*
   * Opened once per screen, and deliberately not keyed on the geometry.
   *
   * A resize is a message this connection already knows how to send, and rebuilding it to say the
   * same thing was actively destructive: teardown ends the pty, and the replacement re-opens the
   * same session id on a second socket with no ordering between them — so the kill could land
   * after the new client had adopted the session, leaving it holding a pty that had exited. A
   * dead pty accepts writes and drops them, and the socket that carries them stays perfectly
   * healthy, which is why the symptom was that the first thing typed arrived and nothing after it
   * ever did. Since the keyboard opening is itself a resize, that was one tap into the first
   * answer.
   */
  useEffect(() => {
    if (!active) return;
    const connection = new TerminalConnection(
      config,
      {
        // Nothing renders this. A reflow client is a claim on the layout, not a reader.
        onOutput: () => {},
        // Except for the end of the session, which is the one thing a claim on the layout cannot
        // ignore: the pty behind it is gone, and every keystroke and every stated size after that
        // goes nowhere. Reattaching is what the reader would ask for anyway, and the gateway only
        // reports this in answer to something we sent, so there is nothing here to spin on.
        onStatus: status => {
          if (status === 'exited') connection.reconnect();
        },
      },
      // The panel shows a pane and none of the chrome around it, so these are pane columns: a
      // window this wide would spend a slice of them on a sidebar nobody here can see, and the
      // scrape would arrive too narrow for the box measured for it.
      { session: REFLOW_SESSION, target: 'pane' },
    );
    connectionRef.current = connection;
    connection.start(geometryRef.current);
    // Coming back to a phone that was pocketed has to re-state the shape, for the same reason the
    // terminal sheet does: whatever else is attached will have taken it back in the meantime.
    const onVisible = () => {
      if (document.visibilityState === 'visible') connection.probe();
    };
    const onFocus = () => connection.assertGeometry();
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onFocus);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onFocus);
      connectionRef.current = null;
      // `close`, not `stop`: leaving it attached would hold every other client at this shape.
      connection.close();
    };
  }, [config, active]);

  // The shape, restated on the connection that is already open. `resize` is a no-op when the
  // numbers have not moved, so this costs nothing on the renders that only changed the scrape.
  useEffect(() => {
    if (!active) return;
    connectionRef.current?.resize(cols, rows);
  }, [cols, rows, active]);

  // Stable across re-renders and across the connection being rebuilt underneath it, so the preview
  // holding it never has to know whether there is anything attached right now.
  return useCallback((data: string) => {
    connectionRef.current?.write(data);
  }, []);
}
