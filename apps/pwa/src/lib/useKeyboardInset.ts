import { useEffect } from 'react';

/**
 * How much of the screen the software keyboard is covering, published as `--keyboard-inset`.
 *
 * A phone keyboard does not resize the page. It shrinks the *visual* viewport and leaves the layout
 * viewport — and so every `position: fixed` full-screen surface in here — exactly the height it was,
 * with its bottom edge underneath the keys. On a screen whose bottom strip is the controls, that is
 * the controls gone: the terminal's arrows and Esc sit below a keyboard raised by the very field
 * that needs them. Nothing scrolls them back, because the document does not scroll at all.
 *
 * So the overlap is measured and handed to CSS, for the fixed surfaces to hold as bottom padding.
 * The screen is then laid out in the space actually visible, and its own flex column pushes the
 * footer up to the top of the keyboard where it can be tapped.
 *
 * `offsetTop` is in the sum because iOS may also scroll the visual viewport down over the layout
 * one, which carries part of a fixed surface's bottom edge back into view on its own. What is
 * wanted is the gap between that edge and the bottom of what can be seen, so the scroll comes off
 * the keyboard's height rather than adding to it.
 *
 * Only ever grows the padding, never negative: pinch-zoom shrinks the visual viewport too, and that
 * is a reader looking closer rather than a keyboard to get out of the way of.
 */
export function useKeyboardInset(): void {
  useEffect(() => trackKeyboardInset(window), []);
}

/**
 * The measuring itself, given a window, returning the way to stop.
 *
 * Separate from the hook so it can be driven directly by a test: what is worth pinning here is the
 * arithmetic on a viewport that moves, not React's effect running.
 */
export function trackKeyboardInset(view: Window): () => void {
  const viewport = view.visualViewport;
  if (!viewport) return () => {};
  const root = view.document.documentElement;
  const apply = () => {
    const covered = view.innerHeight - viewport.height - viewport.offsetTop;
    root.style.setProperty('--keyboard-inset', `${Math.max(0, Math.round(covered))}px`);
  };
  apply();
  // `scroll` as well as `resize`: on iOS the keyboard's arrival and the viewport sliding over the
  // page are separate events, and only the second one reports the final offset.
  viewport.addEventListener('resize', apply);
  viewport.addEventListener('scroll', apply);
  return () => {
    viewport.removeEventListener('resize', apply);
    viewport.removeEventListener('scroll', apply);
    root.style.removeProperty('--keyboard-inset');
  };
}
