import { useMemo, useState } from 'react';

type DiffLineKind = 'hunk' | 'meta' | 'add' | 'del' | 'context' | 'plain';

interface DiffLine {
  kind: DiffLineKind;
  text: string;
  oldNo: number | null;
  newNo: number | null;
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const META_RE =
  /^(diff --git|index|---|\+\+\+|new file|deleted file|old mode|new mode|similarity index|rename from|rename to|copy from|copy to)/;
const ADD_RE = /^\+(.*)$/;
const DEL_RE = /^-(.*)$/;
const CONTEXT_RE = /^ (.*)$/;

/** Sniff a string for unified-diff structure so it can be rendered as a diff, not text. */
export function looksLikeDiff(text: string): boolean {
  let hunks = 0;
  let meta = 0;
  for (const line of text.split('\n').slice(0, 60)) {
    if (HUNK_RE.test(line)) hunks += 1;
    else if (META_RE.test(line)) meta += 1;
    if (hunks >= 1) return true;
  }
  return hunks > 0 && meta > 0;
}

function parseDiff(text: string): DiffLine[] {
  const lines = text.split('\n');
  const out: DiffLine[] = [];
  let oldNo = 0;
  let newNo = 0;
  let sawHunk = false;
  for (const raw of lines) {
    if (raw === '') {
      out.push({ kind: 'context', text: '', oldNo: null, newNo: null });
      continue;
    }
    const hunk = HUNK_RE.exec(raw);
    if (hunk) {
      oldNo = Number(hunk[1] ?? 0);
      newNo = Number(hunk[3] ?? 0);
      sawHunk = true;
      out.push({ kind: 'hunk', text: raw, oldNo: null, newNo: null });
      continue;
    }
    if (META_RE.test(raw)) {
      out.push({ kind: 'meta', text: raw, oldNo: null, newNo: null });
      continue;
    }
    const add = ADD_RE.exec(raw);
    if (add) {
      out.push({ kind: 'add', text: add[1] ?? '', oldNo: null, newNo: sawHunk ? newNo++ : null });
      continue;
    }
    const del = DEL_RE.exec(raw);
    if (del) {
      out.push({ kind: 'del', text: del[1] ?? '', oldNo: sawHunk ? oldNo++ : null, newNo: null });
      continue;
    }
    const context = CONTEXT_RE.exec(raw);
    if (context) {
      out.push({
        kind: 'context',
        text: context[1] ?? '',
        oldNo: sawHunk ? oldNo++ : null,
        newNo: sawHunk ? newNo++ : null,
      });
      continue;
    }
    out.push({ kind: 'plain', text: raw, oldNo: null, newNo: null });
  }
  return out;
}

const KIND_TONE: Record<DiffLineKind, string> = {
  hunk: 'text-ask/80',
  meta: 'text-dim',
  add: 'bg-go/[0.09] text-[#A9E8C6]',
  del: 'bg-fail/[0.09] text-fail-text',
  context: 'text-muted',
  plain: 'text-muted',
};

const KIND_MARKER: Record<DiffLineKind, string> = {
  hunk: ' ',
  meta: ' ',
  add: '+',
  del: '-',
  context: ' ',
  plain: ' ',
};

interface DiffViewProps {
  text: string;
  /**
   * Maximum collapsed height in rem; expands on tap. `null` is the whole diff, uncapped and
   * unscrolled — for the screen whose only job is this diff, where a ceiling would be a second
   * scroller inside the one the reader is already using.
   */
  collapsedHeightRem?: number | null;
  /**
   * The diff is the body of a card that already names the file and its counts, so it drops its own
   * header and its frame. Without this the reader gets `+6 −4` twice, a pixel apart, and two
   * nested borders around one change.
   */
  bare?: boolean;
}

/** Roughly how many diff lines fit in a rem, at this component's type scale. */
const LINES_PER_REM = 0.82;

/**
 * How many lines of context to keep above the first change, when the preview skips ahead to it.
 *
 * Three, which is what `diff -U3` puts there — so an ordinary hunk is entered at its header and
 * only an unusually padded one gets cut into.
 */
const LEAD_IN = 3;

/**
 * Where a preview should start reading.
 *
 * The top of a diff is `diff --git`, `index`, `---`, `+++` — five lines of provenance for a file
 * the card has already named, which on a fourteen-line peek is most of the peek. So the preview
 * begins at the change: the first hunk header, or — when that hunk opens with more context than
 * the peek can spare — a couple of lines above the first `+`/`-` instead. A diff with no hunks at
 * all is some other shape of text and is left where it is.
 *
 * Only the preview moves. Expanded, and on the screen that exists to show the whole thing, the
 * reader gets the diff from its first byte.
 */
export function previewStart(lines: DiffLine[]): number {
  const hunk = lines.findIndex(line => line.kind === 'hunk');
  if (hunk === -1) return 0;
  const change = lines.findIndex(line => line.kind === 'add' || line.kind === 'del');
  if (change === -1) return hunk;
  return Math.max(hunk, change - LEAD_IN);
}

/** How tall an opened diff may get before it keeps its own scroll rather than the page's. */
const EXPANDED_HEIGHT_REM = 32;

/**
 * Renders a unified diff with hunk headers, file headers, and per-line gutter
 * numbers. Falls back to plain monospace if `looksLikeDiff` is false. The
 * toggle button collapses large diffs so a long transcript stays scannable.
 */
export function DiffView({ text, collapsedHeightRem = 18, bare = false }: DiffViewProps) {
  const lines = useMemo(() => parseDiff(text), [text]);
  const [expanded, setExpanded] = useState(false);
  const addCount = lines.filter(line => line.kind === 'add').length;
  const delCount = lines.filter(line => line.kind === 'del').length;
  const capped = collapsedHeightRem !== null;
  const heightStyle = capped
    ? { maxHeight: `${expanded ? EXPANDED_HEIGHT_REM : collapsedHeightRem}rem` }
    : undefined;
  const preview = capped && !expanded;
  const start = preview ? previewStart(lines) : 0;
  const drawn = preview ? lines.slice(start) : lines;
  // Only say something when there is something behind the fold. A "…more lines" on a diff that is
  // already whole is a line of furniture that says nothing, where space is scarcest. The skipped
  // preamble counts as hidden too — it is off the peek, and the tap that opens the card brings it
  // back with everything else.
  const shown = capped ? Math.floor(collapsedHeightRem * LINES_PER_REM) : lines.length;
  const hidden = Math.max(lines.length - shown, 0);
  return (
    <div
      className={bare ? 'overflow-hidden' : 'overflow-hidden rounded-lg border border-border bg-bg'}
    >
      {bare ? null : (
        <div className="flex items-center justify-between border-b border-line px-2.5 py-1.5">
          <span className="flex items-center gap-2 font-mono text-[10.5px]">
            <span className="text-go">+{addCount}</span>
            <span className="text-fail">−{delCount}</span>
          </span>
          <button
            type="button"
            onClick={() => setExpanded(value => !value)}
            className="font-mono text-[10px] uppercase tracking-[0.14em] text-faint active:text-muted"
          >
            {expanded ? 'collapse' : 'expand'}
          </button>
        </div>
      )}
      {/*
        Capped, the diff is clipped and does not scroll at all: a scroll region inside a scrolling
        transcript steals the gesture aimed at the page, and a preview that can be scrolled through
        is not a preview. Uncapped it is simply as tall as it is, and the page it sits on does the
        scrolling — that is the screen the reader went to in order to read the whole thing.

        Never sideways. Long lines wrap.
      */}
      <div
        className={`no-scrollbar overflow-x-hidden font-mono text-[11.5px] leading-[1.7] ${
          !capped ? 'overflow-y-visible' : expanded ? 'overflow-y-auto' : 'overflow-y-hidden'
        }`}
        style={heightStyle}
      >
        {/*
          Fixed layout, or the gutter widths are treated as suggestions and one long unbroken token
          in the code column sets the table's width for every row.
        */}
        <table className="w-full table-fixed border-collapse">
          <tbody>
            {drawn.map((line, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: fixed-order diff lines
              <tr key={index} className={KIND_TONE[line.kind]}>
                {/*
                  Bare, the gutter is one column instead of three. Two line numbers and a sign cost
                  about 100px, which is a quarter of a phone's width spent on scaffolding — and of
                  the two numbers only the new one is being read. The sign is folded in beside it,
                  and the colour of the row still carries the same fact.
                */}
                {bare ? (
                  <td className="w-9 select-none whitespace-pre px-1 text-right align-top text-faint/70">
                    {`${line.newNo ?? line.oldNo ?? ''}${KIND_MARKER[line.kind]}`}
                  </td>
                ) : (
                  <>
                    <td className="w-6 select-none px-1 text-right align-top text-faint/70">
                      {KIND_MARKER[line.kind]}
                    </td>
                    <td className="w-10 select-none px-1 text-right align-top text-faint/70">
                      {line.oldNo ?? ''}
                    </td>
                    <td className="w-10 select-none px-1 text-right align-top text-faint/70">
                      {line.newNo ?? ''}
                    </td>
                  </>
                )}
                <td className="whitespace-pre-wrap break-words px-1 align-top">{line.text}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {/*
        A count, not a control. The peek lives inside a card that opens onto the whole diff, and a
        second way in — one that grows the card in place, under the reader's thumb — is the thing
        the full-screen view was built to replace. It says how much is behind the fold and leaves
        the tap to the card.
      */}
      {bare && hidden > 0 ? (
        <p className="border-t border-line py-1.5 text-center font-mono text-[10px] uppercase tracking-[0.14em] text-faint">
          …{hidden} more lines
        </p>
      ) : null}
    </div>
  );
}
