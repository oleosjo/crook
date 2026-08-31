/**
 * What a tool call can be summarised as before you open it.
 *
 * Two questions, both answered from the generic `input`/`output` contract rather than from which
 * adapter produced the call: did this change a file, and if so what does the change look like; and
 * if it did not, what is the one fact about the result worth putting in the header.
 *
 * Branching is by *field-name convention* — the same rule `ToolInputView` follows — so a tool the
 * gateway starts emitting tomorrow gets a diff and a summary the moment its fields match, with no
 * list of known tool names to keep up to date.
 */

import { createPatch } from 'diff';

export const PATH_KEYS = [
  'path',
  'file_path',
  'filePath',
  'file',
  'directory',
  'dir',
  'cwd',
  'root',
] as const;

const OLD_STRING_KEYS = ['old_string', 'old_str', 'oldString', 'search'];
const NEW_STRING_KEYS = ['new_string', 'new_str', 'newString', 'replace'];
const CONTENT_KEYS = ['content', 'contents', 'body'];

function firstPresent(keys: readonly string[], available: string[]): string | undefined {
  return keys.find(key => available.includes(key));
}

const COMMAND_KEYS = ['command', 'cmd', 'script', 'shell'] as const;

/** The path a tool call is about, for titling a diff. */
export function toolPath(input: Record<string, unknown>): string | null {
  for (const key of PATH_KEYS) {
    const value = input[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return null;
}

export interface ToolSubject {
  kind: 'path' | 'command';
  value: string;
}

/**
 * What the call is *about* — the file it touched or the command it ran.
 *
 * This is what belongs on the card's bar. The adapter-authored `title` is a sentence about the
 * call ("edit SettingsSheet.tsx"), which is the same information with a verb in front of it and
 * the useful half at risk of being the half that gets truncated. Where a subject can be read off
 * the input, it is the better label; where it cannot, the title still is.
 */
export function toolSubject(input: Record<string, unknown> | null): ToolSubject | null {
  if (!input) return null;
  // Command first: a shell call often carries `cwd` too, and the directory is not the subject.
  for (const key of COMMAND_KEYS) {
    const value = input[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      return { kind: 'command', value: value.trim() };
    }
  }
  const argv = input.argv;
  if (Array.isArray(argv) && argv.every(item => typeof item === 'string') && argv.length > 0) {
    return { kind: 'command', value: argv.join(' ') };
  }
  const path = toolPath(input);
  return path ? { kind: 'path', value: path } : null;
}

/**
 * A path with only its last few segments, so the end — which is the part that identifies it —
 * survives truncation on a narrow screen.
 */
export function shortenPath(path: string, segments = 2): string {
  const parts = path.split('/').filter(part => part.length > 0);
  if (parts.length <= segments) return path;
  return `…/${parts.slice(-segments).join('/')}`;
}

/**
 * A unified diff for an edit-like call, or null if this call did not change a file.
 *
 * Edit-like tools ship `old_string` and `new_string` (Claude's Edit, OpenCode's str_replace, …);
 * write-only tools ship `content` and are rendered as a new file, so both arrive in the transcript
 * as the same object rather than as two raw strings the reader has to diff by eye.
 */
export function synthesizeToolDiff(input: Record<string, unknown> | null): string | null {
  if (!input) return null;
  const keys = Object.keys(input);
  const name = toolPath(input) ?? 'file';
  const oldKey = firstPresent(OLD_STRING_KEYS, keys);
  const newKey = firstPresent(NEW_STRING_KEYS, keys);
  if (oldKey && newKey) {
    const before = input[oldKey];
    const after = input[newKey];
    if (typeof before !== 'string' || typeof after !== 'string') return null;
    // Identical strings produce a patch with no add or del lines, which would render as an empty
    // frame claiming an edit happened. Nothing changed, so there is no diff to show.
    if (before === after) return null;
    return createPatch(name, before, after, '/dev/null', '/dev/null', { context: 3 });
  }
  const contentKey = firstPresent(CONTENT_KEYS, keys);
  if (contentKey) {
    const content = input[contentKey];
    if (typeof content === 'string' && content.length > 0) {
      return createPatch(name, '', content, '/dev/null', '/dev/null', { context: 3 });
    }
  }
  return null;
}

export interface DiffCounts {
  added: number;
  removed: number;
}

/** Added and removed line counts, for the header of a card whose body is a diff. */
export function countDiff(text: string): DiffCounts {
  let added = 0;
  let removed = 0;
  for (const line of text.split('\n')) {
    // `+++`/`---` are the file headers, not changed lines.
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) added += 1;
    else if (line.startsWith('-')) removed += 1;
  }
  return { added, removed };
}

function abbreviate(count: number): string {
  return count >= 1000 ? `${(count / 1000).toFixed(1)}k` : String(count);
}

/**
 * The one fact about a finished call worth showing without opening it.
 *
 * A short single-line result is quoted as itself — a version number, an exit code, a count the
 * tool already worked out — because paraphrasing it as "1 line" throws away the only thing it
 * said. Anything longer is reported by size, which is the honest summary of output this cannot
 * read: it says how much there is to open, not what it means.
 */
export function summarizeToolResult(part: {
  status: string;
  output: string | null;
  error: string | null;
}): string | null {
  // A failure is already carried by the cross and the error body; a size beside it would be
  // describing the wrong thing.
  if (part.error !== null && part.error.length > 0) return null;
  if (part.status === 'running' || part.status === 'pending') return null;
  if (part.output === null) return null;
  const trimmed = part.output.trim();
  if (trimmed.length === 0) return 'no output';
  const lines = trimmed.split('\n');
  if (lines.length === 1 && trimmed.length <= 24) return trimmed;
  return `${abbreviate(lines.length)} line${lines.length === 1 ? '' : 's'}`;
}
