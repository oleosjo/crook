/**
 * Trims a raw terminal read down to what a phone can carry, without breaking its colours.
 *
 * Herdr returns the visible screen with SGR sequences left in, so every measurement this makes has
 * to be about what a reader would *see* rather than about how many bytes say it. A full-width TUI
 * pads every row to the terminal width, and colouring that padding means a "blank" row is no
 * longer an empty string and a screenful of 144-column rows is several times its visible size in
 * bytes. Measuring raw length instead would trim colour off the end of live rows and cut the
 * transcript short in proportion to how colourful it was.
 */

// Built from source strings rather than written as regex literals: escape sequences are the whole
// subject here, and a literal control character in a pattern is worth flagging everywhere else.
const ESC = '\\u001b';
const BEL = '\\u0007';

/** Colour and style. The only escape worth carrying to a reader, and the only one Herdr emits. */
const SGR_SOURCE = `${ESC}\\[[0-9;]*m`;

/**
 * Everything else: cursor movement, erasures, OSC strings, single-character escapes. None of it
 * means anything in a screen that has already been rendered, and printing it verbatim would put
 * literal garbage in the chat, so it is dropped rather than passed through.
 */
const OTHER_ESCAPE_SOURCE = `${ESC}(?:\\[[0-9;?]*[ -/]*[@-~]|\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)?|[@-Z\\\\-_])`;

const TOKEN_PATTERN = new RegExp(`(${SGR_SOURCE})|(${OTHER_ESCAPE_SOURCE})`, 'g');

export interface BoundedPreview {
  text: string;
  /** Whether anything was dropped for length, as opposed to merely tidied. */
  truncated: boolean;
}

interface Token {
  sgr: boolean;
  value: string;
}

/**
 * @param limit Largest preview to publish, counted in visible characters.
 */
export function boundTerminalPreview(preview: string, limit: number): BoundedPreview {
  const lines = preview.replaceAll('\r\n', '\n').replaceAll('\r', '').split('\n').map(tokenize);
  for (const line of lines) trimTrailingSpaces(line);
  while (lines.length > 0 && visibleLength(lines[lines.length - 1] ?? []) === 0) lines.pop();

  // Whole lines are dropped from the top rather than characters from the front. A terminal row is
  // the unit that carries meaning — half a row of a box-drawn panel is worse than no row — and
  // cutting mid-line would land inside an escape sequence and corrupt everything after it.
  let total = lines.reduce((sum, line) => sum + visibleLength(line) + 1, 0);
  let truncated = false;
  while (lines.length > 1 && total > limit) {
    total -= visibleLength(lines.shift() ?? []) + 1;
    truncated = true;
  }

  return { text: lines.map(render).join('\n'), truncated };
}

/** Visible characters only; escapes take no space on screen and must take none in the budget. */
export function visibleTextLength(value: string): number {
  return visibleLength(tokenize(value));
}

function tokenize(line: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  TOKEN_PATTERN.lastIndex = 0;
  let match = TOKEN_PATTERN.exec(line);
  while (match) {
    if (match.index > index) tokens.push({ sgr: false, value: line.slice(index, match.index) });
    if (match[1] !== undefined) tokens.push({ sgr: true, value: match[1] });
    index = match.index + match[0].length;
    match = TOKEN_PATTERN.exec(line);
  }
  if (index < line.length) tokens.push({ sgr: false, value: line.slice(index) });
  return tokens;
}

function render(tokens: Token[]): string {
  return tokens.map(token => token.value).join('');
}

function visibleLength(tokens: Token[]): number {
  let length = 0;
  for (const token of tokens) if (!token.sgr) length += token.value.length;
  return length;
}

/**
 * Removes the padding a full-width TUI writes to the end of every row, leaving the colour changes
 * that sit among it in place. Dropping those along with the spaces would leave the next row
 * inheriting a colour the terminal had already reset.
 */
function trimTrailingSpaces(tokens: Token[]): void {
  for (let index = tokens.length - 1; index >= 0; index -= 1) {
    const token = tokens[index];
    if (!token || token.sgr) continue;
    const trimmed = token.value.replace(/[ \t]+$/, '');
    token.value = trimmed;
    if (trimmed.length > 0) return;
  }
}
