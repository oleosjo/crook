import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { StateMark } from './rig';

const mark = (status: Parameters<typeof StateMark>[0]['status']) =>
  renderToStaticMarkup(<StateMark status={status} />);

describe('StateMark colour', () => {
  // Colour is reserved for the marks that want you; the circle is grey whatever it is reporting,
  // so a board of working agents is not as loud as a board of stopped ones.
  it.each(['idle', 'working', 'done'] as const)('draws %s in grey, in no state colour', status => {
    const markup = mark(status);
    expect(markup).toContain('text-muted');
    for (const tone of ['text-go', 'text-stop', 'text-ask', 'text-fail']) {
      expect(markup).not.toContain(tone);
    }
  });
});

describe('StateMark', () => {
  // The one moving thing in the app: "is it still going?" is the question this screen exists to
  // answer, and a shape that holds still answers it a beat later than one that does not.
  it('draws working as a half-filled circle that flips side to side', () => {
    const markup = mark('working');
    expect(markup).toContain('aria-label="working"');
    expect(markup).toContain('<path');
    expect(markup).toContain('moon-flip');
    expect(markup).toContain('motion-reduce:animate-none');
  });

  it.each(['idle', 'done'] as const)('leaves %s still — only working moves', status => {
    expect(mark(status)).not.toContain('moon-flip');
  });

  it('draws starting the same way, since both are the agent being busy', () => {
    expect(mark('starting')).toContain('<path');
  });

  it('empties the circle for an agent that is resting', () => {
    const markup = mark('idle');
    expect(markup).toContain('aria-label="idle"');
    expect(markup).not.toContain('fill="currentColor"');
  });

  it('fills the circle for a turn that finished, in place of the old tick', () => {
    const markup = mark('done');
    expect(markup).toContain('aria-label="done"');
    expect(markup).not.toContain('✓');
    expect(markup).toContain('fill="currentColor"');
    expect(markup).not.toContain('text-go');
  });

  // The rows that want you are the only coloured thing left in the gutter.
  it('keeps colour for the marks that mean an agent has stopped', () => {
    expect(renderToStaticMarkup(<StateMark status="blocked" />)).toContain('text-stop');
    expect(renderToStaticMarkup(<StateMark status="error" />)).toContain('text-fail');
    expect(renderToStaticMarkup(<StateMark status="idle" attention="question" />)).toContain(
      'text-ask',
    );
  });
});
