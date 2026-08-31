import { useEffect, useState } from 'react';
import type { ChatConnectionState } from './conversation-transport';

/**
 * How long a connection is allowed to be down before the app says so.
 *
 * Long enough to cover a handshake — a phone opening the app reconnects in a few hundred
 * milliseconds — and short enough that a gateway which is genuinely unreachable is still reported
 * before the reader has finished looking at the screen.
 */
export const CONNECTION_QUIET_MS = 1_200;

/**
 * What the chrome should say about the connection, or `null` for "say nothing yet".
 *
 * Reconnecting is not news. It is what every launch does, over a socket nothing on screen is
 * waiting for: the board is drawn from the on-device cache and the list refreshes over HTTP. An
 * amber strip and a RECONNECTING badge on the way into an app whose data is already current
 * describe the transport's problem rather than the reader's, and they were the first thing on
 * screen every single time. So a drop is held back and only reported if it lasts.
 */
export function reportedConnection(
  connection: ChatConnectionState,
  quiet: boolean,
): ChatConnectionState | null {
  if (connection === 'connected') return connection;
  return quiet ? null : connection;
}

export function useReportedConnection(
  connection: ChatConnectionState,
  quietMs: number = CONNECTION_QUIET_MS,
): ChatConnectionState | null {
  const live = connection === 'connected';
  const [quiet, setQuiet] = useState(!live);
  /*
   * One clock per departure from 'connected', which is why `live` rather than `connection` is the
   * dependency: a socket that fails and retries walks between 'disconnected' and 'connecting'
   * several times a second, and restarting the clock on each of those would keep a connection that
   * is plainly broken quiet for as long as it kept failing.
   */
  useEffect(() => {
    if (live) {
      setQuiet(false);
      return;
    }
    setQuiet(true);
    const timer = setTimeout(() => setQuiet(false), quietMs);
    return () => clearTimeout(timer);
  }, [live, quietMs]);
  return reportedConnection(connection, quiet);
}
