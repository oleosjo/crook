/**
 * Turns the SGR sequences in a terminal scrape into styled runs.
 *
 * Deliberately narrow: the gateway has already reduced the read to colour and style, so this
 * handles SGR and nothing else, and anything it does not recognize is skipped rather than printed.
 * A sequence rendered literally would put `[38;5;2m` in the middle of the user's terminal.
 */

export interface AnsiStyle {
  color?: string | undefined;
  background?: string | undefined;
  bold?: boolean | undefined;
  dim?: boolean | undefined;
  italic?: boolean | undefined;
  underline?: boolean | undefined;
}

export interface AnsiSpan {
  text: string;
  style: AnsiStyle;
}

/**
 * The sixteen named colours, chosen to sit on the slate background the chat uses rather than to
 * match any one terminal's palette — a terminal's own scheme is not something Herdr reports, and
 * the bright/dim pairs still have to stay legible and distinguishable here.
 */
const BASE_COLORS = [
  '#475569', // black
  '#f87171', // red
  '#4ade80', // green
  '#fbbf24', // yellow
  '#60a5fa', // blue
  '#c084fc', // magenta
  '#22d3ee', // cyan
  '#cbd5e1', // white
  '#64748b', // bright black
  '#fca5a5', // bright red
  '#86efac', // bright green
  '#fde047', // bright yellow
  '#93c5fd', // bright blue
  '#d8b4fe', // bright magenta
  '#67e8f9', // bright cyan
  '#f1f5f9', // bright white
];

// Built from a source string rather than a regex literal: escape sequences are the whole subject
// here, and a literal control character in a pattern is worth flagging everywhere else.
const ESC = '\\u001b';
const SGR_PATTERN = new RegExp(`${ESC}\\[([0-9;]*)m`, 'g');

export function parseAnsi(input: string): AnsiSpan[] {
  const spans: AnsiSpan[] = [];
  let style: AnsiStyle = {};
  let index = 0;
  SGR_PATTERN.lastIndex = 0;
  let match = SGR_PATTERN.exec(input);
  while (match) {
    if (match.index > index) push(spans, input.slice(index, match.index), style);
    style = applyParameters(style, match[1] ?? '');
    index = match.index + match[0].length;
    match = SGR_PATTERN.exec(input);
  }
  if (index < input.length) push(spans, input.slice(index), style);
  return spans;
}

function push(spans: AnsiSpan[], text: string, style: AnsiStyle): void {
  if (text.length === 0) return;
  // Adjacent runs of the same style are one run. A TUI re-states its colour constantly, and a span
  // per re-statement would be thousands of DOM nodes for one screenful.
  const last = spans[spans.length - 1];
  if (last && sameStyle(last.style, style)) {
    last.text += text;
    return;
  }
  spans.push({ text, style: { ...style } });
}

function sameStyle(left: AnsiStyle, right: AnsiStyle): boolean {
  return (
    left.color === right.color &&
    left.background === right.background &&
    left.bold === right.bold &&
    left.dim === right.dim &&
    left.italic === right.italic &&
    left.underline === right.underline
  );
}

function applyParameters(current: AnsiStyle, parameters: string): AnsiStyle {
  // An empty parameter list means `ESC[m`, which is a reset.
  const codes = parameters === '' ? [0] : parameters.split(';').map(value => Number(value) || 0);
  let style: AnsiStyle = { ...current };
  for (let index = 0; index < codes.length; index += 1) {
    const code = codes[index] ?? 0;
    if (code === 0) {
      style = {};
    } else if (code === 1) {
      style.bold = true;
    } else if (code === 2) {
      style.dim = true;
    } else if (code === 3) {
      style.italic = true;
    } else if (code === 4) {
      style.underline = true;
    } else if (code === 7) {
      // Inverse is resolved here rather than at render time so the renderer stays a plain map from
      // style to CSS, and so a later colour change cannot silently un-invert an earlier run.
      const color = style.color ?? DEFAULT_FOREGROUND;
      const background = style.background ?? DEFAULT_BACKGROUND;
      style.color = background;
      style.background = color;
    } else if (code === 22) {
      style.bold = undefined;
      style.dim = undefined;
    } else if (code === 23) {
      style.italic = undefined;
    } else if (code === 24) {
      style.underline = undefined;
    } else if (code === 39) {
      style.color = undefined;
    } else if (code === 49) {
      style.background = undefined;
    } else if (code >= 30 && code <= 37) {
      style.color = BASE_COLORS[code - 30];
    } else if (code >= 90 && code <= 97) {
      style.color = BASE_COLORS[code - 90 + 8];
    } else if (code >= 40 && code <= 47) {
      style.background = BASE_COLORS[code - 40];
    } else if (code >= 100 && code <= 107) {
      style.background = BASE_COLORS[code - 100 + 8];
    } else if (code === 38 || code === 48) {
      const extended = readExtendedColor(codes, index);
      if (extended.color) {
        if (code === 38) style.color = extended.color;
        else style.background = extended.color;
      }
      index = extended.index;
    }
  }
  return style;
}

const DEFAULT_FOREGROUND = '#cbd5e1';
const DEFAULT_BACKGROUND = '#020617';

/** Reads `5;N` (256-colour) or `2;R;G;B` (truecolor), returning the last index it consumed. */
function readExtendedColor(
  codes: number[],
  start: number,
): { color: string | null; index: number } {
  const mode = codes[start + 1];
  if (mode === 5) {
    const value = codes[start + 2];
    return { color: value === undefined ? null : indexedColor(value), index: start + 2 };
  }
  if (mode === 2) {
    const [red, green, blue] = [codes[start + 2], codes[start + 3], codes[start + 4]];
    if (red === undefined || green === undefined || blue === undefined) {
      return { color: null, index: start + 4 };
    }
    return { color: `rgb(${clamp(red)} ${clamp(green)} ${clamp(blue)})`, index: start + 4 };
  }
  return { color: null, index: start + 1 };
}

function indexedColor(value: number): string | null {
  if (value < 16) return BASE_COLORS[value] ?? null;
  if (value < 232) {
    // The 6×6×6 cube, whose levels are not evenly spaced: 0 then 95, and 40 apart from there.
    const offset = value - 16;
    const level = (step: number) => (step === 0 ? 0 : 55 + step * 40);
    const red = level(Math.floor(offset / 36) % 6);
    const green = level(Math.floor(offset / 6) % 6);
    const blue = level(offset % 6);
    return `rgb(${red} ${green} ${blue})`;
  }
  if (value < 256) {
    const grey = 8 + (value - 232) * 10;
    return `rgb(${grey} ${grey} ${grey})`;
  }
  return null;
}

function clamp(value: number): number {
  return Math.min(255, Math.max(0, Math.round(value)));
}
