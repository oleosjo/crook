import { describe, expect, it } from 'vitest';
import { boundTerminalPreview, visibleTextLength } from './terminal-preview.ts';

const LIMIT = 6_000;

describe('terminal preview bounding', () => {
  it('keeps colour while trimming the padding a full-width TUI writes around it', () => {
    const padded = `\x1b[0m\x1b[38;5;2mdone\x1b[0m          `;

    expect(boundTerminalPreview(padded, LIMIT)).toEqual({
      text: '\x1b[0m\x1b[38;5;2mdone\x1b[0m',
      truncated: false,
    });
  });

  it('drops trailing rows that are blank once their colour is discounted', () => {
    const screen = ['\x1b[38;2;255;107;128merror\x1b[0m', '\x1b[0m     \x1b[0m', '   '].join(
      '\r\n',
    );

    expect(boundTerminalPreview(screen, LIMIT).text).toBe('\x1b[38;2;255;107;128merror\x1b[0m');
  });

  it('measures the budget in visible characters, not in the bytes that colour them', () => {
    // Four visible characters per row, wrapped in far more markup than that.
    const row = '\x1b[1m\x1b[38;2;177;185;249mrow!\x1b[0m';
    const screen = Array.from({ length: 10 }, () => row).join('\n');

    // Ten rows of four visible characters plus a newline each is 50; the raw string is far longer.
    const kept = boundTerminalPreview(screen, 50);

    expect(kept.truncated).toBe(false);
    expect(kept.text.split('\n')).toHaveLength(10);
    expect(screen.length).toBeGreaterThan(200);
  });

  it('drops whole rows from the top rather than cutting one in half', () => {
    const screen = ['first', 'second', 'third'].map(text => `\x1b[32m${text}\x1b[0m`).join('\n');

    const kept = boundTerminalPreview(screen, 7);

    expect(kept.truncated).toBe(true);
    expect(kept.text).toBe('\x1b[32mthird\x1b[0m');
  });

  it('never returns nothing at all, however small the budget', () => {
    const kept = boundTerminalPreview(['one', 'two'].join('\n'), 1);

    expect(kept.text).toBe('two');
  });

  it('discards escapes that would print as garbage and keeps the ones that mean colour', () => {
    // Cursor positioning and an OSC title, neither of which means anything in a rendered screen.
    const noisy = '\x1b[2J\x1b[1;1H\x1b]0;a title\x07\x1b[38;5;6mtext\x1b[0m';

    expect(boundTerminalPreview(noisy, LIMIT).text).toBe('\x1b[38;5;6mtext\x1b[0m');
  });

  it('normalizes the CRLF endings Herdr reports without leaving bare carriage returns', () => {
    expect(boundTerminalPreview('one\r\ntwo', LIMIT).text).toBe('one\ntwo');
  });

  it('counts what a reader sees', () => {
    expect(visibleTextLength('\x1b[1m\x1b[38;2;1;2;3mfive!\x1b[0m')).toBe(5);
  });
});
