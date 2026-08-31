import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Composer } from './Composer';

describe('Composer', () => {
  // A single-line input scrolls sideways and hides the start of what you wrote. The field the
  // reply is composed in has to show the whole reply.
  it('composes into a wrapping field rather than a one-line input', () => {
    const markup = renderToStaticMarkup(<Composer onSend={() => {}} />);

    expect(markup).toContain('<textarea');
    expect(markup).toContain('rows="1"');
    expect(markup).toContain('resize-none');
    expect(markup).not.toContain('type="text"');
  });

  // The field is sized to its content, so below the cap there is nothing to scroll and a scrollbar
  // is just a rounding error made visible.
  it('hides the scrollbar until the field has stopped growing', () => {
    const markup = renderToStaticMarkup(<Composer onSend={() => {}} />);

    expect(markup).toContain('overflow-hidden');
    expect(markup).not.toContain('overflow-y-auto');
  });

  it('offers send when there is nothing to stop', () => {
    const markup = renderToStaticMarkup(<Composer onSend={() => {}} />);

    expect(markup).toContain('aria-label="send prompt"');
    expect(markup).not.toContain('aria-label="stop agent"');
  });

  // The two must never both be present: one button, in one place, whose meaning is whatever the
  // agent is currently doing.
  it('replaces send with stop while a turn is interruptible', () => {
    const markup = renderToStaticMarkup(<Composer onSend={() => {}} onStop={() => {}} />);

    expect(markup).toContain('aria-label="stop agent"');
    expect(markup).not.toContain('aria-label="send prompt"');
  });
});
