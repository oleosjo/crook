import type { ToolPart } from '@crook/shared';
import { DiffView } from './DiffView';
import { IconButton } from './IconButton';
import { CloseIcon } from './icons';
import { Chip, LABEL } from './rig';
import { ToolInputView } from './ToolInputView';

/**
 * One tool call, given the whole screen.
 *
 * A card that grows in place pushes the transcript around and then asks the reader to study a
 * diff through a phone-width gutter with the rest of the turn shoving at it. Reading a call is a
 * deliberate act — so it gets its own screen, with the same header vocabulary as the terminal:
 * what this is on the left, the subject in the middle, one way out on the right.
 *
 * `fixed`, not absolute, and deliberately not `Sheet`: a subagent draws its transcript inside a
 * `max-h-96 overflow-auto` box, which would clip anything positioned against it, and the sheet is
 * capped at 85dvh at the same stacking level as the screen underneath.
 */
export function ToolDetail({
  part,
  label,
  diff,
  showInput,
  showOutput,
  onClose,
  onOpenConversation,
}: {
  part: ToolPart;
  /** What the card face named the call — the file or the command, already shortened. */
  label: string;
  /** The diff the card was showing a peek of, drawn here in full. */
  diff: string | null;
  /** Both decided by the card, so the two surfaces cannot disagree about what is already shown. */
  showInput: boolean;
  showOutput: boolean;
  onClose: () => void;
  onOpenConversation?: ((conversationId: string) => void) | undefined;
}) {
  const spawnId = part.spawned_conversation_id;
  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-bg">
      <div className="flex shrink-0 items-center gap-2.5 border-b border-line bg-raise px-3.5 pb-2 pl-[max(0.875rem,var(--safe-left))] pr-[max(0.875rem,var(--safe-right))] pt-[max(0.5rem,var(--safe-top))]">
        <span className={`shrink-0 ${LABEL}`}>{part.tool.toUpperCase()}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-[12.5px] text-body" title={label}>
          {label}
        </span>
        <IconButton icon={CloseIcon} label="close tool call" tone="subtle" onClick={onClose} />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto pb-[max(1rem,var(--safe-bottom))] pl-[var(--safe-left)] pr-[var(--safe-right)]">
        {/*
          Edge to edge and uncapped: the gutters are worth about six characters of code per line on
          a phone, and this is the screen the reader came to in order to read all of it.
        */}
        {diff ? (
          <div className="border-b border-line py-1">
            <DiffView bare text={diff} collapsedHeightRem={null} />
          </div>
        ) : null}
        <div className="flex flex-col gap-3 px-3.5 py-3">
          {showInput ? (
            <Block label="input">
              <ToolInputView tool={part.tool} input={part.input} />
            </Block>
          ) : null}
          {part.error ? (
            <Block label="error">
              <pre className="whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-fail-text">
                {part.error}
              </pre>
            </Block>
          ) : null}
          {showOutput && part.output ? (
            <Block label="output">
              <pre className="overflow-x-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-muted">
                {part.output}
              </pre>
            </Block>
          ) : null}
          {spawnId && onOpenConversation ? (
            /*
              The subagent is a screen too, and two full-screen layers over one transcript is a
              back button nobody can predict — so this one leaves before that one arrives.
            */
            <Chip
              tone="ask"
              onClick={() => {
                onClose();
                onOpenConversation(spawnId);
              }}
            >
              OPEN SUBAGENT →
            </Chip>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function Block({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <p className={`mb-1.5 ${LABEL}`}>{label}</p>
      {children}
    </div>
  );
}
