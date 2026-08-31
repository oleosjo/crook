/**
 * The furniture the rig is built out of.
 *
 * Everything here exists because it appears on more than one screen and has to
 * be the same on each: a status board and a transcript that disagree about what
 * amber means are two apps. Nothing here knows about conversations — it takes a
 * state and draws it.
 */

import type { ChatStatus, Conversation } from '@crook/shared';
import type { ReactNode } from 'react';

type Attention = NonNullable<Conversation['attention']>;

/**
 * Type scales that recur often enough that spelling them out each time is how
 * they drift apart. Machine strings are mono — paths, commands, ids, counters —
 * and prose never is.
 */
export const LABEL = 'font-mono text-[10px] uppercase tracking-[0.14em] text-faint';
export const PATH = 'font-mono text-[10.5px] text-dim';
export const NOTE = 'text-[13px] leading-snug text-muted';

/**
 * A machine-sized token: a filter, a counter, a secondary action too small to
 * be a button. Mono, because everything that goes in one is a machine string or
 * a count of them.
 */
export function Chip({
  children,
  tone = 'plain',
  onClick,
  disabled = false,
  className = '',
  title,
}: {
  children: ReactNode;
  /**
   * `on` is the selected *waiting* filter, and the one place a chip is amber —
   * it is filled because the thing it counts is stopped agents. `sel` is any
   * other selected chip: filled enough to read as chosen, in no colour at all,
   * because "show me everything" is not an agent needing you.
   */
  tone?: 'plain' | 'on' | 'sel' | 'go' | 'ask' | 'fail';
  onClick?: () => void;
  disabled?: boolean;
  className?: string;
  title?: string;
}) {
  const tones = {
    plain: 'border-border text-muted',
    on: 'border-stop bg-stop text-bg font-bold',
    sel: 'border-edge bg-surface font-bold text-text',
    go: 'border-edge text-go',
    ask: 'border-ask/40 text-ask',
    fail: 'border-fail/30 text-fail',
  } as const;
  const shape = `whitespace-nowrap rounded-md border px-2.5 py-[5px] font-mono text-[10.5px] tracking-[0.08em] ${tones[tone]} ${className}`;
  if (!onClick) return <span className={shape}>{children}</span>;
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={`${shape} disabled:opacity-40`}
    >
      {children}
    </button>
  );
}

const BUTTON_TONES = {
  plain: 'border-edge bg-surface text-text',
  go: 'border-go bg-go text-bg font-bold',
  stop: 'border-stop bg-stop text-bg font-bold',
  ask: 'border-ask bg-ask text-bg font-bold',
  /*
   * Denial is not a warning and does not get a filled red slab — it is an
   * ordinary answer that happens to end the turn, so it is outlined and says
   * what it does rather than shouting.
   */
  deny: 'border-fail/35 bg-transparent text-fail-text',
} as const;

/**
 * The full-width answer button. Sized for a thumb at the bottom of a phone —
 * `sm` is for the ones that ride inside a card, where 50px would be a slab, and
 * `lg` for the one answer in a dock that should be reachable without looking.
 *
 * Height is a size rather than something a caller passes through `className`,
 * because two competing height utilities on one element resolve by stylesheet
 * order, not by the order they were written in.
 */
export function Btn({
  children,
  tone = 'plain',
  size = 'md',
  type = 'button',
  disabled = false,
  onClick,
  className = '',
}: {
  children: ReactNode;
  tone?: keyof typeof BUTTON_TONES;
  size?: 'sm' | 'md' | 'lg';
  type?: 'button' | 'submit';
  disabled?: boolean;
  onClick?: () => void;
  className?: string;
}) {
  const box = {
    sm: 'h-10 text-[14.5px]',
    md: 'h-[50px] text-base',
    lg: 'h-[54px] text-base',
  }[size];
  return (
    <button
      type={type === 'submit' ? 'submit' : 'button'}
      disabled={disabled}
      onClick={onClick}
      className={`flex ${box} items-center justify-center gap-2.5 rounded-[10px] border px-4 font-semibold disabled:opacity-40 ${BUTTON_TONES[tone]} ${className}`}
    >
      {children}
    </button>
  );
}

/** How far through a turn the circle is drawn: nothing, half, all of it. */
type Fill = 'empty' | 'half' | 'full';

/**
 * The app's one status mark: a circle that fills as the work does.
 *
 * Empty is resting, half is working, full is finished. There is exactly one of these on any
 * screen — beside the name of the conversation it belongs to — because a circle in the header, a
 * circle on every tool card and a circle by the connection word taught the eye to ignore all
 * three. Everything else that used to draw one now says what it is in words.
 *
 * Working is the one state that moves: the lit half flips from one side to the other. It is the
 * only motion in the app, and it is spent here because "is it still going?" is the question the
 * screen exists to answer — the agents' own status lines used to answer it by flickering a
 * spinner glyph through the summary text, which is stripped on the way in for that reason.
 *
 * A hairline ring around a solid fill: the outline is the shape's edge, not a weight of its own,
 * so the eye reads how full the circle is rather than how heavy it is drawn.
 */
function Phase({ phase, className = '' }: { phase: Fill; className?: string }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 8 8"
      fill="none"
      className={`h-3 w-3 shrink-0 text-muted ${className} ${
        // Both belts: the keyframe is switched off in a media query in index.css, and again by a
        // utility here, so neither can be the only thing holding.
        phase === 'half' ? 'moon-flip motion-reduce:animate-none' : ''
      }`}
    >
      <circle cx="4" cy="4" r="3.3" stroke="currentColor" strokeWidth="0.7" />
      {phase === 'half' ? <path d="M4 0.7A3.3 3.3 0 0 1 4 7.3Z" fill="currentColor" /> : null}
      {phase === 'full' ? <circle cx="4" cy="4" r="3.3" fill="currentColor" /> : null}
    </svg>
  );
}

/**
 * What the glyph gutter draws, and the single place the mapping from a
 * conversation's state to a shape lives.
 *
 * Shape first: a triangle is stopped, a question mark is asking, a cross failed,
 * and the ordinary run of a turn is one grey circle filling — empty resting,
 * half working, full done. Colour is spent only on the marks that want you:
 * a board where a working agent is as green as a stopped one is amber is a
 * board where colour has stopped meaning anything, and it reads at a glance in
 * sunlight, on a bad panel, or to someone who cannot tell amber from green.
 */
export function StateMark({
  status,
  attention = null,
  className = '',
}: {
  status: ChatStatus;
  attention?: Attention | null;
  className?: string;
}) {
  const mark = stateMark(status, attention);
  const tones = {
    stop: 'text-stop',
    ask: 'text-ask font-bold',
    fail: 'text-fail',
  } as const;
  if (mark.glyph === null) {
    // The three ordinary states are one shape at three fills rather than three characters: a
    // reader tracking a row watches it fill, where a circle and a tick are two unrelated signs.
    return (
      <span role="img" aria-label={mark.name} className={`flex h-[13px] items-center ${className}`}>
        <Phase phase={mark.phase} />
      </span>
    );
  }
  return (
    <span
      role="img"
      aria-label={mark.name}
      className={`text-[13px] leading-none ${tones[mark.tone]} ${className}`}
    >
      {mark.glyph}
    </span>
  );
}

/**
 * Colour belongs to the glyphs and nothing else: a mark is either a coloured
 * character saying an agent has stopped, or a grey circle saying how far
 * through an untroubled turn it is.
 */
function stateMark(
  status: ChatStatus,
  attention: Attention | null,
):
  | { glyph: string; tone: 'stop' | 'ask' | 'fail'; name: string }
  | { glyph: null; phase: Fill; name: string } {
  const stopped = { glyph: '▲', tone: 'stop', name: 'stopped, needs you' } as const;
  if (attention === 'question') return { glyph: '?', tone: 'ask', name: 'asking' };
  if (attention === 'permission') return stopped;
  if (attention === 'error' || status === 'error')
    return { glyph: '✕', tone: 'fail', name: 'failed' };
  if (status === 'blocked') return stopped;
  if (status === 'done') return { glyph: null, phase: 'full', name: 'done' };
  const busy = status === 'working' || status === 'starting';
  return { glyph: null, phase: busy ? 'half' : 'empty', name: busy ? 'working' : 'idle' };
}

/**
 * The rail down the left of a row that is waiting on you: the same colour as
 * the mark in its gutter, running the full height so a stopped agent is visible
 * from the edge of the screen before any of its text is read.
 */
export function railClass(attention: Attention | null | undefined, status: ChatStatus): string {
  if (attention === 'question') return 'border-l-ask';
  if (attention === 'permission' || status === 'blocked') return 'border-l-stop';
  if (attention === 'error' || status === 'error') return 'border-l-fail';
  return 'border-l-transparent';
}

/**
 * A turn that has stopped and cannot go on without you, docked to the bottom of
 * the screen it belongs to.
 *
 * Square shoulders and a hard top edge in the colour of the thing that stopped:
 * it is part of the screen, not a card floating over it, and the transcript that
 * explains why it is asking stays visible above it rather than being replaced by
 * a modal. Permission and question are the same object in two colours, because
 * to the reader they are the same event — the agent stopped, and it is your move.
 */
export function Dock({
  tone,
  kind,
  glyph,
  meta,
  inset = false,
  children,
}: {
  tone: 'stop' | 'ask' | 'quiet';
  /** What kind of stop this is, in the dock's own colour. */
  kind: string;
  glyph: string;
  /** A countdown or an age, on the right of the head. */
  meta?: string | null;
  /**
   * The ask belongs to a card rather than to the screen — a subagent's, inside
   * the drawer. It keeps the colour and the kind so it still reads as the same
   * event, and drops the docked edge and the raised ground, because a dock
   * inside a card is the floating card the shape was chosen to avoid.
   */
  inset?: boolean;
  children: ReactNode;
}) {
  const edge = {
    stop: 'border-t-stop',
    ask: 'border-t-ask',
    quiet: 'border-t-edge',
  } as const;
  const ink = { stop: 'text-stop', ask: 'text-ask', quiet: 'text-dim' } as const;
  return (
    <section
      className={inset ? `border-t ${edge[tone]}` : `shrink-0 border-t-2 bg-raise ${edge[tone]}`}
    >
      <div className={`flex items-center gap-2.5 pb-2 ${inset ? 'px-0 pt-2.5' : 'px-4 pt-3.5'}`}>
        <span aria-hidden="true" className={`text-xs ${ink[tone]}`}>
          {glyph}
        </span>
        <span className={`font-mono text-[11px] font-bold tracking-[0.16em] ${ink[tone]}`}>
          {kind}
        </span>
        <span className="flex-1" />
        {meta ? <span className={PATH}>{meta}</span> : null}
      </div>
      {/*
        Inset, the card's own padding is already doing this job, so the dock's
        horizontal padding is cancelled rather than doubled.
      */}
      <div className={inset ? '[&>*]:px-0' : ''}>{children}</div>
    </section>
  );
}

/**
 * A horizontal rule of furniture: the header, the footer, the filter row. Every
 * one of them is a fixed-height strip with a hairline on the side it faces.
 */
export function Bar({
  children,
  edge = 'bottom',
  className = '',
}: {
  children: ReactNode;
  edge?: 'bottom' | 'top' | 'none';
  className?: string;
}) {
  const line =
    edge === 'bottom'
      ? 'border-b border-line'
      : edge === 'top'
        ? 'border-t border-line bg-raise'
        : '';
  return (
    <div className={`flex shrink-0 items-center gap-2.5 px-3.5 py-2.5 ${line} ${className}`}>
      {children}
    </div>
  );
}
