import { useRef, useState } from 'react';
import type { GatewayConfig } from '../lib/config';
import type { TerminalStatus } from '../lib/terminal-connection';
import { IconButton } from './IconButton';
import { CloseIcon } from './icons';
import { Chip, LABEL } from './rig';
import { TERMINAL_STATUS_TEXT, TerminalView } from './TerminalView';

/**
 * A real terminal, at the phone's size, attached to Herdr.
 *
 * Not a view of a conversation and deliberately not reachable from one: this is a second Herdr
 * *client*, which is a different thing from everything else in Crook. It asks Herdr to lay the
 * whole workspace out for a phone in the first place, which is what an ssh app on the same phone
 * has always been able to do. A chat's own terminal is the narrower thing — see
 * {@link import('./ChatScreen').ChatScreen} — and attaches to one pane rather than the workspace.
 *
 * It is also the one surface here that Crook does not mediate. Ownership, fencing and the transfer
 * dance all assume Crook is the thing driving an agent; a Herdr client can drive anything, and it
 * will not be told about it. That is the same authority an ssh session already carries, which is
 * why it is offered — but it is worth knowing that is what is behind this button.
 */
export function TerminalSheet({ config, onClose }: { config: GatewayConfig; onClose: () => void }) {
  const [status, setStatus] = useState<TerminalStatus>('connecting');
  const [detail, setDetail] = useState<string | null>(null);
  const reconnectRef = useRef<(() => void) | null>(null);
  const live = status === 'connected';

  return (
    // Same keyboard inset as the chat screen, for the same reason: the emulator has to end above the
    // keys, or the line being typed is behind them. The fit addon follows the box down.
    <div className="fixed inset-0 z-50 flex flex-col bg-term pb-[var(--keyboard-inset)]">
      <div className="flex shrink-0 items-center gap-2.5 border-b border-term-line bg-term px-3.5 pb-2 pl-[max(0.875rem,var(--safe-left))] pr-[max(0.875rem,var(--safe-right))] pt-[max(0.5rem,var(--safe-top))]">
        <span className={`${LABEL} text-faint`}>TERMINAL</span>
        <span className={`min-w-0 flex-1 truncate ${LABEL} ${live ? 'text-go' : 'text-stop'}`}>
          {detail ?? TERMINAL_STATUS_TEXT[status]}
        </span>
        {!live ? (
          <Chip onClick={() => reconnectRef.current?.()} className="border-[#16202A] text-faint">
            RETRY
          </Chip>
        ) : null}
        <IconButton icon={CloseIcon} label="close terminal" tone="subtle" onClick={onClose} />
      </div>
      <TerminalView
        config={config}
        options={{}}
        reconnectRef={reconnectRef}
        onStatus={(next, message) => {
          setStatus(next);
          setDetail(message ?? null);
        }}
        className="pb-[var(--safe-bottom)] pl-[var(--safe-left)] pr-[var(--safe-right)]"
      />
    </div>
  );
}
