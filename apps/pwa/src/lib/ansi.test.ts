import { describe, expect, it } from 'vitest';
import { parseAnsi } from './ansi';

describe('parseAnsi', () => {
  it('returns one unstyled run for text with no escapes', () => {
    expect(parseAnsi('plain terminal text')).toEqual([{ text: 'plain terminal text', style: {} }]);
  });

  it('reads the truecolor and 256-colour forms Herdr actually emits', () => {
    // Sampled from a live Claude pane: reset, bold, dim, `38;2;R;G;B` and `38;5;N`.
    const spans = parseAnsi(
      '\x1b[0m\x1b[1m\x1b[38;2;255;107;128mred\x1b[0m \x1b[38;5;6mcyan\x1b[0m',
    );

    expect(spans).toEqual([
      { text: 'red', style: { bold: true, color: 'rgb(255 107 128)' } },
      { text: ' ', style: {} },
      { text: 'cyan', style: { color: '#22d3ee' } },
    ]);
  });

  it('resolves the 256-colour cube and its greyscale ramp', () => {
    expect(parseAnsi('\x1b[38;5;196mx')[0]?.style.color).toBe('rgb(255 0 0)');
    expect(parseAnsi('\x1b[38;5;231mx')[0]?.style.color).toBe('rgb(255 255 255)');
    expect(parseAnsi('\x1b[38;5;232mx')[0]?.style.color).toBe('rgb(8 8 8)');
    expect(parseAnsi('\x1b[38;5;255mx')[0]?.style.color).toBe('rgb(238 238 238)');
  });

  it('separates foreground from background and clears each on its own', () => {
    const spans = parseAnsi('\x1b[31m\x1b[42mboth\x1b[39mbg\x1b[49mnone');

    expect(spans.map(span => span.style)).toEqual([
      { color: '#f87171', background: '#4ade80' },
      { background: '#4ade80' },
      {},
    ]);
  });

  it('swaps the pair on inverse so the renderer never has to know about it', () => {
    const spans = parseAnsi('\x1b[31m\x1b[7mselected');

    expect(spans[0]?.style).toMatchObject({ color: '#020617', background: '#f87171' });
  });

  it('clears intensity, italics and underline independently', () => {
    const spans = parseAnsi('\x1b[1m\x1b[3m\x1b[4mall\x1b[22mweight\x1b[23mitalic\x1b[24mnone');

    expect(spans.map(span => span.style)).toEqual([
      { bold: true, italic: true, underline: true },
      { bold: undefined, dim: undefined, italic: true, underline: true },
      { bold: undefined, dim: undefined, italic: undefined, underline: true },
      { bold: undefined, dim: undefined, italic: undefined, underline: undefined },
    ]);
  });

  it('treats a bare reset as a reset', () => {
    expect(parseAnsi('\x1b[1mbold\x1b[mplain')[1]?.style).toEqual({});
  });

  it('carries style across newlines, the way a terminal does', () => {
    const spans = parseAnsi('\x1b[32mfirst\nsecond');

    expect(spans).toEqual([{ text: 'first\nsecond', style: { color: '#4ade80' } }]);
  });

  it('coalesces the repeated restatements a TUI makes into one run', () => {
    // A TUI re-states its colour constantly; a span per statement would be thousands of nodes.
    const restated = Array.from({ length: 50 }, () => '\x1b[38;5;2mx').join('');

    expect(parseAnsi(restated)).toHaveLength(1);
  });

  it('drops a malformed colour rather than inventing one', () => {
    expect(parseAnsi('\x1b[38;5mx')[0]?.style.color).toBeUndefined();
    expect(parseAnsi('\x1b[38;9;1mx')[0]?.style.color).toBeUndefined();
  });
});
