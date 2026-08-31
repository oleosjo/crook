import type { PermissionPart, PermissionResponse } from '@crook/shared';
import { useEffect, useState } from 'react';
import type { PendingPermissionResponse } from '../lib/conversations';
import { Btn, Dock, NOTE } from './rig';

interface PermissionCardProps {
  permission: PermissionPart;
  response?: PendingPermissionResponse | undefined;
  onRespond: (
    response: PermissionResponse,
    options?: { text?: string; choice_id?: string },
  ) => void;
  disabled?: boolean;
  disabledLabel?: string;
  /** The ask belongs to a subagent card rather than to the screen. */
  inset?: boolean;
}

function useExpiryCountdown(expiresAt: number | null, now = Date.now): number | null {
  const [remaining, setRemaining] = useState<number | null>(() =>
    expiresAt === null ? null : Math.max(0, expiresAt - now()),
  );
  useEffect(() => {
    if (expiresAt === null) {
      setRemaining(null);
      return;
    }
    setRemaining(Math.max(0, expiresAt - now()));
    const timer = setInterval(() => {
      setRemaining(Math.max(0, expiresAt - now()));
    }, 500);
    return () => clearInterval(timer);
  }, [expiresAt, now]);
  return remaining;
}

function formatCountdown(ms: number): string {
  if (ms <= 0) return 'expired';
  if (ms < 60_000) return `${Math.ceil(ms / 1000)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}

/**
 * The permission dock.
 *
 * It docks over the transcript rather than replacing it: the messages above it
 * are dimmed but still there, because the answer to "should this command run?"
 * is usually in the two paragraphs where the agent explained why it wants to.
 *
 * Square shoulders, full width, and a hard top edge in amber — it is part of the
 * screen, not a card floating over it. Denial sits at the bottom, away from the
 * thumb that has just been tapping send, and says what denying does rather than
 * only refusing.
 */
export function PermissionCard({
  permission,
  response,
  onRespond,
  disabled = false,
  disabledLabel,
  inset = false,
}: PermissionCardProps) {
  const [text, setText] = useState('');
  const busy = response !== undefined;
  const replyOption = permission.options.find(option => option.id === 'reply');
  const remaining = useExpiryCountdown(permission.expires_at);
  const expired = permission.state === 'expired' || remaining === 0;
  const locked = disabled || busy || expired;

  const answerable = permission.options.filter(option => option.id !== 'reply');
  const affirm = answerable.filter(option => option.tone === 'affirm');
  const reject = answerable.filter(option => option.tone === 'reject');
  const rest = answerable.filter(option => option.tone !== 'affirm' && option.tone !== 'reject');
  const [lead, ...alsoAffirm] = affirm;
  const middle = [...alsoAffirm, ...rest];

  const label = (option: (typeof answerable)[number]) =>
    busy && response?.response === option.id ? 'Waiting…' : option.label;

  return (
    <Dock
      tone={expired ? 'quiet' : 'stop'}
      kind={expired ? 'PERMISSION EXPIRED' : 'PERMISSION'}
      glyph="▲"
      meta={remaining !== null && !expired ? formatCountdown(remaining) : null}
      inset={inset}
    >
      <div className="flex flex-col gap-2.5 px-4 pb-3">
        <p className="text-pretty text-xl font-semibold leading-[1.3] tracking-[-0.015em] text-loud">
          {permission.prompt}
        </p>
        {permission.detail ? (
          permission.detail_format === 'code' ? (
            /* The one place a phone has to show a machine string in full. */
            <pre className="whitespace-pre-wrap break-words rounded-lg border border-border bg-bg px-3 py-2.5 font-mono text-[13px] leading-normal text-stop">
              <span className="text-faint">$ </span>
              {permission.detail}
            </pre>
          ) : (
            <p className={`whitespace-pre-wrap ${NOTE}`}>{permission.detail}</p>
          )
        ) : null}

        {permission.choices.length > 0 ? (
          <div className="flex flex-col gap-2">
            {permission.choices.map(choice => (
              <button
                key={choice.id}
                type="button"
                disabled={locked}
                onClick={() => onRespond('reply', { choice_id: choice.id })}
                className="rounded-[10px] border border-border px-3 py-2.5 text-left text-[15px] text-text active:bg-surface disabled:opacity-50"
              >
                {choice.label}
              </button>
            ))}
          </div>
        ) : null}

        {replyOption ? (
          <div className="flex gap-2">
            <input
              type="text"
              value={text}
              disabled={locked}
              onChange={event => setText(event.target.value)}
              placeholder={replyOption.label}
              className="min-w-0 flex-1 rounded-[9px] border border-border bg-surface px-3 py-2.5 text-base text-text placeholder:text-dim focus:border-edge focus:outline-none disabled:opacity-50"
            />
            <Btn
              tone="plain"
              size="sm"
              disabled={locked || text.trim().length === 0}
              onClick={() => onRespond('reply', { text: text.trim() })}
              className="shrink-0"
            >
              {replyOption.label}
            </Btn>
          </div>
        ) : null}
      </div>

      {/*
        Four targets at most, and the destructive one is last and outlined. A
        grid rather than a row, so no answer is ever a third the width of the
        one beside it just because its label is shorter.
      */}
      <div
        className={`grid grid-cols-2 gap-2 px-4 pb-4 ${
          inset ? '' : 'sticky bottom-0 bg-raise pt-2'
        }`}
      >
        {lead ? (
          <Btn
            tone="stop"
            size="lg"
            disabled={locked}
            onClick={() => onRespond(lead.id)}
            className="col-span-2"
          >
            {label(lead)}
          </Btn>
        ) : null}
        {middle.map(option => (
          <Btn
            key={option.id}
            tone="plain"
            disabled={locked}
            onClick={() => onRespond(option.id)}
            className={middle.length === 1 ? 'col-span-2' : ''}
          >
            {label(option)}
          </Btn>
        ))}
        {/*
          Denial says what denying does — but on its own line, underneath. The
          consequence used to be appended to the option's own label, and those
          labels come from the provider: "Cancel — the agent stops here" is a
          sentence Crook wrote and attributed to something else.
        */}
        {reject.map(option => (
          <div key={option.id} className="col-span-2 flex flex-col gap-1.5">
            <Btn tone="deny" disabled={locked} onClick={() => onRespond(option.id)}>
              {label(option)}
            </Btn>
            <p className="text-center font-mono text-[11px] text-dim">The agent stops here.</p>
          </div>
        ))}
        {disabled && disabledLabel ? (
          <p className="col-span-2 text-center font-mono text-[11px] text-stop/70">
            {disabledLabel}
          </p>
        ) : null}
      </div>
    </Dock>
  );
}
