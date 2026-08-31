import type { ToolPart } from '@crook/shared';
import { useMemo, useState } from 'react';
import {
  countDiff,
  shortenPath,
  summarizeToolResult,
  synthesizeToolDiff,
  toolSubject,
} from '../lib/tool-diff';
import { DiffView, looksLikeDiff } from './DiffView';
import { LABEL } from './rig';
import { ToolDetail } from './ToolDetail';

function formatDuration(startedAt: number | null, endedAt: number | null): string | null {
  if (startedAt === null || endedAt === null || endedAt <= startedAt) return null;
  const ms = endedAt - startedAt;
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes}m${seconds.toString().padStart(2, '0')}s`;
}

function hasInput(input: Record<string, unknown> | null): boolean {
  if (!input) return false;
  for (const value of Object.values(input)) {
    if (value !== undefined) return true;
  }
  return false;
}

export interface ToolCardActions {
  onOpenConversation?: ((conversationId: string) => void) | undefined;
}

/**
 * Roughly six lines of diff. A peek is a sample of the change — enough to see whether it is the
 * one you were looking for — and any more of it is the whole thing badly, in a card that has a
 * transcript pushing at both ends of it.
 */
const PEEK_HEIGHT_REM = 7.3;

/**
 * A tool call collapsed to one line. The transcript is read on a phone, so the
 * default is the headline — the tool's name, what it was about, and what came
 * back — and everything else is a screen away. Output that looks like a unified
 * diff is rendered with line numbers and hunk headers, not as a sea of
 * monospace text.
 *
 * The mark on the left is the same vocabulary the board uses: a tick is done, a
 * breathing dot is running, a cross failed.
 */
export function ToolCard({
  part,
  actions,
}: {
  part: ToolPart;
  actions?: ToolCardActions | undefined;
}) {
  const [open, setOpen] = useState(false);
  const outputIsDiff = useMemo(
    () => part.output !== null && part.output.length > 0 && looksLikeDiff(part.output),
    [part.output],
  );
  /*
   * An edit is its diff. Reading "edit SettingsSheet.tsx" and having to tap to find out what it did
   * is the transcript withholding the only part of the call that carries meaning — so the diff is
   * the card's body, drawn without being asked. It comes from the *input* for edit-like tools,
   * which is where the before and after live, and from the output for tools that print a patch.
   */
  const inputDiff = useMemo(() => synthesizeToolDiff(part.input), [part.input]);
  const inlineDiff = inputDiff ?? (outputIsDiff ? part.output : null);
  const counts = useMemo(() => (inlineDiff ? countDiff(inlineDiff) : null), [inlineDiff]);
  const summary = summarizeToolResult(part);
  /*
   * The bar names what the call was about — the file or the command — in preference to the
   * adapter's sentence about it. "edit SettingsSheet.tsx" and "SettingsSheet.tsx" carry the same
   * information, but the first spends its width on a verb the state mark already implies, and on a
   * narrow screen the verb is what survives truncation while the filename is what gets cut.
   */
  const subject = useMemo(() => toolSubject(part.input), [part.input]);
  const label = subject
    ? subject.kind === 'path'
      ? shortenPath(subject.value)
      : subject.value
    : part.title;

  const inputHasFields = hasInput(part.input);
  // Whatever is already on the face of the card is not drawn a second time on the full screen.
  const showInput = inputHasFields && inputDiff === null;
  const showOutput = part.output !== null && part.output.length > 0 && !outputIsDiff;
  const failed = part.status === 'error' || (part.error?.length ?? 0) > 0;
  const duration = formatDuration(part.started_at, part.ended_at);

  return (
    <div
      className={`overflow-hidden rounded-[10px] border bg-surface ${
        failed ? 'border-fail/25' : 'border-border'
      }`}
    >
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="flex w-full items-center gap-2.5 px-3 py-2.5 text-left"
      >
        <ToolMark failed={failed} />
        {/*
          Which tool this was, before what it was about. `Edit`, `Write` and `Read` all end up
          naming the same file, and without the tool's own name the card is a filename with a tick
          beside it — true of every call the agent has ever made to that path.
        */}
        <span className={`shrink-0 ${LABEL}`}>{part.tool.toUpperCase()}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-[12.5px] text-body" title={label}>
          {label}
        </span>
        {/*
          What the call came back with, in the header, so the transcript can be read without
          opening anything: the shape of the change for an edit, and one fact about the result for
          everything else.
        */}
        {counts ? (
          <span className="flex shrink-0 items-center gap-1.5 font-mono text-[10.5px]">
            <span className="text-go">+{counts.added}</span>
            <span className="text-fail">−{counts.removed}</span>
          </span>
        ) : summary ? (
          <span className="max-w-[9rem] shrink-0 truncate font-mono text-[10.5px] text-faint">
            {summary}
          </span>
        ) : null}
        {duration ? <span className={`shrink-0 ${LABEL}`}>{duration}</span> : null}
        {part.status === 'running' && !failed ? (
          <span className="shrink-0 font-mono text-[10.5px] text-go">running</span>
        ) : null}
        {/*
          Every call opens, including the ones whose face already says everything: the full screen
          is where input, output and error live, so there is nothing to gate on. A chevron pointing
          sideways rather than down, because the card no longer grows — you leave it.
        */}
        <span aria-hidden="true" className="shrink-0 font-mono text-[10.5px] text-faint">
          ›
        </span>
      </button>
      {/*
        Edge to edge, with no padding of its own: the card's gutters are worth about six
        characters of code per line on a phone, and a diff is the one thing in the transcript that
        cannot be rewrapped to fit. Clipped hard, and its own tap target — a peek that ends in
        "…40 more lines" is an invitation to the screen where the rest of them are.
      */}
      {inlineDiff ? (
        <div className="relative border-t border-line">
          <DiffView bare text={inlineDiff} collapsedHeightRem={PEEK_HEIGHT_REM} />
          {/*
            The target is laid over the peek rather than wrapped around it: a diff is a <table>,
            which is not something a <button> is allowed to contain.
          */}
          <button
            type="button"
            aria-label={`Open ${label}`}
            onClick={() => setOpen(true)}
            className="absolute inset-0"
          />
        </div>
      ) : null}
      {open ? (
        <ToolDetail
          part={part}
          label={label}
          diff={inlineDiff}
          showInput={showInput}
          showOutput={showOutput}
          onClose={() => setOpen(false)}
          onOpenConversation={actions?.onOpenConversation}
        />
      ) : null}
    </div>
  );
}

/**
 * A tool call that came back with an error, and nothing at all otherwise.
 *
 * Every call used to carry its own circle — running, done, pending — which put a column of
 * indicators down a transcript in which the overwhelming majority say "this worked", the least
 * interesting thing a finished call can say. What is worth a mark is the one that did not, and
 * the row already carries the word "running" while it is going.
 */
function ToolMark({ failed }: { failed: boolean }) {
  if (!failed) return null;
  return (
    <span role="img" aria-label="failed" className="shrink-0 font-mono text-[13px] text-fail">
      ✕
    </span>
  );
}
