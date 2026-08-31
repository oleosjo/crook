import { describe, expect, it } from 'vitest';
import { trackKeyboardInset } from './useKeyboardInset';

/**
 * A window whose visual viewport can be moved and which reports the moves, as a phone's does, with
 * just enough of a root element to read back what was written to it.
 */
function stubWindow(innerHeight: number) {
  const listeners: Record<string, Set<() => void>> = { resize: new Set(), scroll: new Set() };
  const properties = new Map<string, string>();
  const viewport = {
    height: innerHeight,
    offsetTop: 0,
    addEventListener: (type: string, fn: () => void) => listeners[type]?.add(fn),
    removeEventListener: (type: string, fn: () => void) => listeners[type]?.delete(fn),
  };
  const view = {
    innerHeight,
    visualViewport: viewport,
    document: {
      documentElement: {
        style: {
          setProperty: (name: string, value: string) => properties.set(name, value),
          removeProperty: (name: string) => properties.delete(name),
        },
      },
    },
  } as unknown as Window;
  return {
    view,
    listeners,
    inset: () => properties.get('--keyboard-inset'),
    move(next: { height?: number; offsetTop?: number }, type = 'resize') {
      if (next.height !== undefined) viewport.height = next.height;
      if (next.offsetTop !== undefined) viewport.offsetTop = next.offsetTop;
      for (const fn of listeners[type] ?? []) fn();
    },
  };
}

describe('trackKeyboardInset', () => {
  it('is zero with the whole window visible', () => {
    const phone = stubWindow(800);
    trackKeyboardInset(phone.view);
    expect(phone.inset()).toBe('0px');
  });

  it('reports what a raised keyboard covers', () => {
    const phone = stubWindow(800);
    trackKeyboardInset(phone.view);
    phone.move({ height: 500 });
    expect(phone.inset()).toBe('300px');
  });

  // A visual viewport iOS has slid down the page has already carried part of the fixed surface's
  // bottom edge back into view, so the padding it still needs is that much less.
  it('takes the offset of a scrolled viewport off the inset', () => {
    const phone = stubWindow(800);
    trackKeyboardInset(phone.view);
    phone.move({ height: 500 });
    phone.move({ offsetTop: 40 }, 'scroll');
    expect(phone.inset()).toBe('260px');
  });

  it('stays at zero for a pinch-zoomed viewport taller than the window', () => {
    const phone = stubWindow(800);
    trackKeyboardInset(phone.view);
    phone.move({ height: 1000 });
    expect(phone.inset()).toBe('0px');
  });

  it('lets go of the variable and the listeners when it stops', () => {
    const phone = stubWindow(800);
    const stop = trackKeyboardInset(phone.view);
    phone.move({ height: 500 });
    expect(phone.inset()).toBe('300px');

    stop();

    expect(phone.inset()).toBeUndefined();
    expect(phone.listeners.resize?.size).toBe(0);
    expect(phone.listeners.scroll?.size).toBe(0);
  });
});
