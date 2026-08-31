import type { ChatConnectionState } from '../lib/conversation-transport';
import { IconButton } from './IconButton';
import { CrookMark, SettingsIcon, TerminalIcon } from './icons';
import { Bar, Chip, PATH } from './rig';

interface AppHeaderProps {
  /** Null while a drop is too young to be worth reporting — see `useReportedConnection`. */
  connection: ChatConnectionState | null;
  onSettings: () => void;
  /** Absent when the gateway has no terminal to offer, in which case no button is drawn for one. */
  onTerminal?: (() => void) | undefined;
}

/**
 * The wordmark bar. It says what app this is, whether it is hearing from the
 * gateway, and nothing else — starting a conversation lives on a full-width
 * button at the bottom of the board, within reach of a thumb, rather than as a
 * 30px target in the corner furthest from one.
 */
export function AppHeader({ connection, onSettings, onTerminal }: AppHeaderProps) {
  const live = connection === 'connected';
  return (
    <header className="shrink-0 pl-[var(--safe-left)] pr-[var(--safe-right)] pt-[var(--safe-top)]">
      <Bar>
        <CrookMark className={`h-[21px] w-[21px] ${live ? 'text-go' : 'text-dim'}`} />
        <h1
          className={`flex-1 font-mono text-sm font-bold tracking-[0.2em] ${
            live ? 'text-text' : 'text-body'
          }`}
        >
          CROOK
        </h1>
        <ConnectionMark state={connection} />
        {/* Herdr at the phone's own size, rather than the desktop-shaped scrape a chat can show.
            Up here because it is a way into the machine rather than a thing on the board, and
            because the bottom of the list belongs to starting a conversation. */}
        {onTerminal ? (
          <IconButton icon={TerminalIcon} label="open terminal" tone="solid" onClick={onTerminal} />
        ) : null}
        <IconButton icon={SettingsIcon} label="settings" tone="solid" onClick={onSettings} />
      </Bar>
    </header>
  );
}

function ConnectionMark({ state }: { state: ChatConnectionState | null }) {
  // Nothing at all rather than a placeholder: the badge says what is wrong, and on the way into
  // the app there is not yet anything to be wrong about.
  if (state === null) return null;
  if (state === 'connected') {
    return <span className={PATH}>LIVE</span>;
  }
  // The word carries the colour now that the dot beside it is gone: the one circle left in the
  // app belongs to a conversation, and a second one here was what taught the eye to skip both.
  return (
    <span className={`${PATH} ${state === 'connecting' ? 'text-stop' : 'text-fail'}`}>
      {state === 'connecting' ? 'RECONNECTING' : 'OFFLINE'}
    </span>
  );
}

/**
 * The strip that appears under the wordmark when the board is no longer being
 * told anything.
 *
 * This is the one place the app says whether it is live. Amber is spent here on
 * purpose: everywhere else it means an agent is stopped and needs you, and here
 * the thing that is stopped is the connection. It waits before saying anything —
 * see `useReportedConnection` — because a socket coming up is not a fault, and
 * this strip was the first thing every launch put on screen. The rows below say how old they
 * are and otherwise stay as they were — hedging about them a second time, in a
 * badge or a dimming, only makes the reader guess which signal to believe.
 */
export function ConnectionBar({
  connection,
  error,
  onRetry,
}: {
  connection: ChatConnectionState | null;
  error: string | null;
  onRetry: () => void;
}) {
  if (connection === null || connection === 'connected') return null;
  const reconnecting = connection === 'connecting';
  return (
    <div className="flex shrink-0 items-center gap-2.5 border-b border-border bg-[#0F1214] px-3.5 py-2.5">
      <div className="min-w-0 flex-1">
        <div className="text-[13.5px] text-text">{reconnecting ? 'Reconnecting…' : 'Offline'}</div>
        {error ? <div className={`truncate ${PATH}`}>{error}</div> : null}
      </div>
      <Chip onClick={onRetry} className="text-body">
        RETRY
      </Chip>
    </div>
  );
}
