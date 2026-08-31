import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Prose } from './Markdown';

describe('Prose', () => {
  it('keeps the number a list was written to start at', () => {
    // An answer of "400." is, to markdown, an ordered list starting at 400. Dropping `start`
    // renumbered it from 1, so the agent's number reached the reader as a different one.
    const markup = renderToStaticMarkup(<Prose>400.</Prose>);
    expect(markup).toContain('start="400"');
    expect(markup).not.toContain('<ol class');
  });

  it('leaves an ordinary list alone', () => {
    const markup = renderToStaticMarkup(<Prose>{'1. first\n2. second'}</Prose>);
    expect(markup).toContain('first');
    expect(markup).toContain('second');
    expect(markup).not.toContain('start=');
  });
});
