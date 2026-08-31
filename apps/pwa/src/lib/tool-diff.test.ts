import { describe, expect, it } from 'vitest';
import {
  countDiff,
  shortenPath,
  summarizeToolResult,
  synthesizeToolDiff,
  toolPath,
  toolSubject,
} from './tool-diff';

describe('what a tool call is about', () => {
  it('reads the command a shell call ran', () => {
    expect(toolSubject({ command: 'pnpm test auth' })).toEqual({
      kind: 'command',
      value: 'pnpm test auth',
    });
    expect(toolSubject({ argv: ['git', 'log', '--oneline'] })).toEqual({
      kind: 'command',
      value: 'git log --oneline',
    });
  });

  // A shell call usually carries `cwd` as well, and the directory it ran in is not what it was
  // about — reading the path first labelled every command with its working directory.
  it('prefers the command over the directory it ran in', () => {
    expect(toolSubject({ command: 'pnpm test', cwd: '/home/you/crook' })).toEqual({
      kind: 'command',
      value: 'pnpm test',
    });
  });

  it('falls back to the file for a call that has no command', () => {
    expect(toolSubject({ file_path: 'src/a.ts' })).toEqual({ kind: 'path', value: 'src/a.ts' });
    expect(toolSubject({ limit: 40 })).toBe(null);
    expect(toolSubject(null)).toBe(null);
  });

  // The end of a path is what identifies it, and the end is what a left-to-right truncation eats.
  it('keeps the identifying end of a long path', () => {
    expect(shortenPath('/home/you/projects/crook/src/ui/SettingsSheet.tsx')).toBe(
      '…/ui/SettingsSheet.tsx',
    );
    expect(shortenPath('src/a.ts')).toBe('src/a.ts');
  });
});

describe('synthesizing a diff from a tool call', () => {
  it('turns an edit-like call into a unified diff titled with its path', () => {
    const diff = synthesizeToolDiff({
      file_path: 'src/ui/SettingsSheet.tsx',
      old_string: '<div className="space-y-3 px-4 pb-6">',
      new_string: '<div className="flex flex-col gap-3 px-4">',
    });

    expect(diff).not.toBeNull();
    expect(diff).toContain('src/ui/SettingsSheet.tsx');
    expect(diff).toContain('-<div className="space-y-3 px-4 pb-6">');
    expect(diff).toContain('+<div className="flex flex-col gap-3 px-4">');
  });

  it('reads a write as a new file so it renders the same way as an edit', () => {
    const diff = synthesizeToolDiff({ path: 'notes.md', content: 'one\ntwo\n' });

    expect(diff).toContain('+one');
    expect(diff).toContain('+two');
  });

  // An empty frame captioned "+0 −0" claims an edit that did not happen.
  it('reports no diff when the strings match', () => {
    expect(synthesizeToolDiff({ file_path: 'a.ts', old_string: 'same', new_string: 'same' })).toBe(
      null,
    );
  });

  it('reports no diff for a call that does not change a file', () => {
    expect(synthesizeToolDiff({ command: 'pnpm test' })).toBe(null);
    expect(synthesizeToolDiff(null)).toBe(null);
  });

  it('finds the path under any of the conventional field names', () => {
    expect(toolPath({ filePath: 'a.ts' })).toBe('a.ts');
    expect(toolPath({ command: 'ls' })).toBe(null);
  });

  // The `+++`/`---` file headers are not changed lines, and counting them puts every diff one
  // add and one del above the truth.
  it('counts changed lines without counting the file headers', () => {
    const diff = [
      '--- a/file',
      '+++ b/file',
      '@@ -1,2 +1,2 @@',
      '-gone',
      '+kept',
      '+also',
      ' same',
    ].join('\n');

    expect(countDiff(diff)).toEqual({ added: 2, removed: 1 });
  });
});

describe('summarizing what a tool call came back with', () => {
  const base = { status: 'completed', output: null, error: null };

  it('quotes a short single-line result as itself', () => {
    expect(summarizeToolResult({ ...base, output: '5.6.0' })).toBe('5.6.0');
  });

  it('reports longer output by size, abbreviating thousands', () => {
    expect(summarizeToolResult({ ...base, output: 'a\nb\nc' })).toBe('3 lines');
    expect(
      summarizeToolResult({ ...base, output: Array.from({ length: 1200 }, () => 'x').join('\n') }),
    ).toBe('1.2k lines');
  });

  it('says so when a call returned nothing', () => {
    expect(summarizeToolResult({ ...base, output: '   ' })).toBe('no output');
  });

  // The cross and the error body already carry a failure; a size beside them describes the wrong
  // thing, and a running call has no result to describe yet.
  it('stays silent for failures and calls still in flight', () => {
    expect(summarizeToolResult({ ...base, output: 'partial', error: 'boom' })).toBe(null);
    expect(summarizeToolResult({ ...base, status: 'running', output: 'partial' })).toBe(null);
  });
});
