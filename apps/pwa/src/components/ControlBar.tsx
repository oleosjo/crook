import type { ControlOwner, ConversationControl } from '@crook/shared';
import { useState } from 'react';
import { CrookMark, TerminalIcon } from './icons';
import { Btn, Chip, NOTE } from './rig';
import { Sheet } from './Sheet';

interface ControlButtonProps {
  control: ConversationControl;
  disabled?: boolean;
  busy?: boolean;
  /**
   * What taking control will interrupt at the desk, if anything.
   *
   * `prompt` — the agent is waiting on a question someone typed towards; taking control answers it
   * the way walking away would. `work` — the agent is mid-turn, and the handoff stops it first.
   * Both cost something that cannot be got back, so both ask before doing it.
   */
  interrupts?: 'prompt' | 'work' | null;
  /**
   * The gateway offers `control.attach_pane`: Crook owns the session but no pane is showing it.
   * Deliberately not an error — the conversation is fully driveable, it just has nowhere to be
   * watched — so this rides alongside the ordinary control rather than replacing it.
   */
  attachable?: boolean;
  onTransfer: (target: ControlOwner) => void;
  onAttachPane?: () => void;
}

/**
 * Where the agent goes next, said as a button rather than a banner.
 *
 * Ownership used to get a strip of its own under the title, announcing that the conversation was
 * read-only and driven at the desk. It was a sentence to read on every screen to learn one thing
 * the button beside it already says — so the state is now carried by the only thing that acts on
 * it: a chip in the header naming the side the agent would move to.
 */
/** The side the agent would move to, which is always the one that does not have it. */
function transferTarget(control: ConversationControl): ControlOwner {
  return control.owner === 'crook' ? 'herdr' : 'crook';
}

/**
 * Whether {@link ControlButton} would draw anything at all.
 *
 * The caller needs this because the row the button sits on is the caller's: a control with nothing
 * on offer — no transfer available, no pane to attach — would otherwise leave an empty line and its
 * margin under the title, which reads as a rendering fault rather than as an absence.
 */
export function controlActionable(
  control: ConversationControl,
  { busy = false, attachable = false }: { busy?: boolean; attachable?: boolean } = {},
): boolean {
  if (control.state === 'recovery_required') return false;
  if (control.state === 'transferring' || busy) return true;
  return attachable || control.available_targets.includes(transferTarget(control));
}

export function ControlButton({
  control,
  disabled = false,
  busy = false,
  interrupts = null,
  attachable = false,
  onTransfer,
  onAttachPane,
}: ControlButtonProps) {
  /** Up only when taking control would throw away what the desk is in the middle of. */
  const [confirming, setConfirming] = useState(false);

  if (control.state === 'recovery_required') return null;

  if (control.state === 'transferring' || busy) {
    // A transfer names the side it is heading for; a launch has no other side, and said
    // "Transferring…" through the several seconds an agent takes to boot — describing a handoff
    // that was not happening, from an owner the conversation had never had.
    const starting = control.target === null && !busy;
    return (
      /* A flex box, not a bare span: the chip inside is inline, so a block wrapper sat it on a
         text baseline and dropped it half a line below the buttons it replaces. */
      <span role="status" aria-live="polite" className="flex shrink-0 items-center">
        <Chip tone="ask">{starting ? 'STARTING…' : 'TRANSFERRING…'}</Chip>
      </span>
    );
  }

  const crooks = control.owner === 'crook';
  const target = transferTarget(control);
  const available = control.available_targets.includes(target);
  const showAttach = attachable && onAttachPane !== undefined;

  const take = () => {
    if (interrupts) {
      setConfirming(true);
      return;
    }
    onTransfer(target);
  };

  return (
    <>
      {showAttach ? (
        <Chip onClick={onAttachPane} disabled={disabled} className="shrink-0 text-body">
          ATTACH PANE
        </Chip>
      ) : null}
      {available ? (
        <Chip
          onClick={take}
          disabled={disabled}
          className={`shrink-0 ${crooks ? 'text-body' : 'border-[#2B3A4D] text-text'}`}
        >
          {/*
            The destination as a mark rather than a word. "TRANSFER TO CROOK" was the widest thing
            in the app that is not prose, and the half of it that carries the meaning is the last
            word — so the last word is drawn instead, and the button fits back on the title row.

            Going the other way it says BACK, because that is what the move is: the agent was
            started at the desk and picked up on the phone, and handing it over is putting it down
            where it came from rather than sending it somewhere new.
          */}
          <span className="flex items-center gap-1.5">
            {crooks ? 'TRANSFER BACK' : 'TRANSFER'}
            {crooks ? (
              <TerminalIcon aria-label="Herdr" className="h-3.5 w-3.5" />
            ) : (
              <CrookMark aria-label="Crook" className="h-3.5 w-3.5" />
            )}
          </span>
        </Chip>
      ) : null}

      {/*
        Taking control of a busy agent ends what it is busy with — the same thing that happens if
        you walk away from the desk. It costs a sheet rather than a caption beside the button,
        because what it throws away is a person's typing or a turn's work, and neither comes back.
      */}
      <Sheet open={confirming} title="Take control" tone="ask" onClose={() => setConfirming(false)}>
        <div className="flex flex-col gap-3.5 pb-2">
          <p className="text-pretty text-[19px] font-semibold leading-[1.3] tracking-[-0.015em] text-loud">
            {interrupts === 'work'
              ? 'This agent is working. Taking control stops it mid-turn.'
              : 'This agent is waiting on a prompt at the terminal. Taking control cancels it.'}
          </p>
          <p className={NOTE}>
            {interrupts === 'work'
              ? // Named as unfinished rather than lost: the edits an agent has already written to
                // disk survive a stop, and saying "discarded" about those would be a lie the
                // reader could check.
                'Whatever it is part-way through is left unfinished. The agent keeps running — ' +
                "you'll pick the turn up from here."
              : "Whatever was typed at the desk is discarded. The agent keeps running — you'll type from here instead."}
          </p>
          <div className="flex flex-col gap-2">
            <Btn
              tone="ask"
              size="lg"
              onClick={() => {
                setConfirming(false);
                onTransfer(target);
              }}
            >
              Take control anyway
            </Btn>
            <Btn onClick={() => setConfirming(false)}>Keep watching</Btn>
          </div>
        </div>
      </Sheet>
    </>
  );
}

/**
 * The one thing about control still worth a strip: the session cannot be driven from anywhere
 * until someone recovers it. Unlike ownership, this is a fault with a reason attached and an
 * action that is not a transfer, so it keeps the width it needs to say so.
 */
export function RecoveryBar({
  control,
  onViewDetails,
}: {
  control: ConversationControl;
  onViewDetails?: () => void;
}) {
  if (control.state !== 'recovery_required') return null;
  return (
    <div className="flex shrink-0 items-center gap-2.5 border-b border-line bg-raise px-3.5 py-2.5">
      <span aria-hidden="true" className="shrink-0 text-xs text-fail">
        ✕
      </span>
      <span className="min-w-0 flex-1">
        {/* The state names itself; the reason is the part worth reading, so it leads. */}
        <span className="block text-[13.5px] leading-snug text-fail-text">
          {control.reason ?? 'Recovery required'}
        </span>
        {control.reason ? (
          <span className="mt-0.5 block font-mono text-[10.5px] text-fail-text/60">
            RECOVERY REQUIRED
          </span>
        ) : null}
      </span>
      {onViewDetails ? (
        <Chip tone="fail" onClick={onViewDetails}>
          DETAILS
        </Chip>
      ) : null}
    </div>
  );
}
