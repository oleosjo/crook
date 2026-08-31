import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

interface GrowingFieldProps {
  value: string;
  onChange: (value: string) => void;
  /** Enter without shift. The button beside the field calls the same thing. */
  onSubmit: () => void;
  /** How many lines it may grow to before it keeps the rest behind its own scrollbar. */
  maxLines: number;
  placeholder?: string;
  label: string;
  disabled?: boolean;
  enterKeyHint?: 'send';
  autoCapitalize?: 'off' | 'sentences';
  autoCorrect?: 'off';
  spellCheck?: boolean;
  /** Looks only — every caller styles its own field. The sizing is this component's. */
  className?: string;
  /** So a caller can put the keyboard away after a send. */
  fieldRef?: RefObject<HTMLTextAreaElement | null>;
  /** Both edges, so a screen can get out of the keyboard's way while the field has it. */
  onFocusChange?: (focused: boolean) => void;
}

/**
 * A text field the height of what is in it.
 *
 * A textarea has no intrinsic "fit the content" height, so it is measured on every change:
 * collapsed to nothing first, because the scrollHeight of an already tall box only ever grows. The
 * ceiling is stated in lines and read off the field's own computed style rather than assumed, which
 * is what lets the same component sit in the composer at the app's type scale and in the terminal
 * strip at the terminal's without either one carrying a magic pixel count.
 *
 * Whether it can scroll is tracked rather than left to `overflow-y-auto`, which decides for itself
 * and gets it wrong by a rounded pixel: a field sized exactly to its content would show a scrollbar
 * for a line it was not actually clipping. Below the cap the box is the content, so there is
 * nothing to scroll and the bar has no business being there.
 */
export function GrowingField({
  value,
  onChange,
  onSubmit,
  maxLines,
  placeholder,
  label,
  disabled = false,
  enterKeyHint,
  autoCapitalize,
  autoCorrect,
  spellCheck,
  className = '',
  fieldRef,
  onFocusChange,
}: GrowingFieldProps) {
  const fallback = useRef<HTMLTextAreaElement>(null);
  const input = fieldRef ?? fallback;
  const [scrolls, setScrolls] = useState(false);

  const measure = useCallback(() => {
    const field = input.current;
    if (!field) return;
    /*
     * A field with no width has no height worth measuring.
     *
     * The terminal strip keeps this mounted at zero width while it is folded away, so the tap that
     * opens it can also focus it — and a zero-width box wraps its placeholder one character per
     * line, which measured as far past the cap and left the collapsed field standing five lines
     * tall. That is a band of black between the terminal and its own arrow keys, on every screen
     * showing a pane. Left at its natural single row until it is given room.
     */
    if (field.offsetWidth === 0) {
      field.style.height = '';
      setScrolls(false);
      return;
    }
    field.style.height = 'auto';
    const natural = field.scrollHeight;
    const style = getComputedStyle(field);
    const line = Number.parseFloat(style.lineHeight);
    // Padding and borders are inside `scrollHeight`, so the cap has to carry them too or the field
    // stops a line early.
    const frame =
      Number.parseFloat(style.paddingTop) +
      Number.parseFloat(style.paddingBottom) +
      Number.parseFloat(style.borderTopWidth) +
      Number.parseFloat(style.borderBottomWidth);
    const cap = Number.isFinite(line) ? Math.round(maxLines * line + frame) : natural;
    field.style.height = `${Math.min(natural, cap)}px`;
    setScrolls(natural > cap);
  }, [input, maxLines]);

  // The body reads the DOM rather than `value`, but `value` is what changed the DOM — dropping it
  // from the deps, as the exhaustive-deps rule asks, stops the field growing at all.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `value` is the trigger, not an input
  useLayoutEffect(measure, [value, measure]);

  /*
   * Re-measured whenever the box it wraps into changes width: unfolding from zero is one such
   * change, and so is a rotated phone or a resized window, where the same text needs a different
   * number of lines. Width only — the height is this component's own output, and reacting to it
   * would be reacting to itself.
   */
  useEffect(() => {
    const field = input.current;
    if (!field) return;
    let width = field.offsetWidth;
    const observer = new ResizeObserver(entries => {
      const next = entries[0]?.contentRect.width ?? width;
      if (next === width) return;
      width = next;
      measure();
    });
    observer.observe(field);
    return () => observer.disconnect();
  }, [input, measure]);

  return (
    <textarea
      ref={input}
      rows={1}
      value={value}
      onChange={event => onChange(event.target.value)}
      onKeyDown={event => {
        // Enter still sends: on a phone that is what the key is for, and it is the habit every
        // other chat has trained. A deliberate newline is Shift+Enter, which only exists on the
        // keyboard that can ask for it.
        if (event.key === 'Enter' && !event.shiftKey) {
          event.preventDefault();
          onSubmit();
        }
      }}
      onFocus={() => onFocusChange?.(true)}
      onBlur={() => onFocusChange?.(false)}
      placeholder={placeholder}
      aria-label={label}
      disabled={disabled}
      {...(enterKeyHint ? { enterKeyHint } : {})}
      {...(autoCapitalize ? { autoCapitalize } : {})}
      {...(autoCorrect ? { autoCorrect } : {})}
      {...(spellCheck === undefined ? {} : { spellCheck })}
      className={`min-w-0 flex-1 resize-none whitespace-pre-wrap break-words ${
        scrolls ? 'overflow-y-auto' : 'overflow-hidden'
      } ${className}`}
    />
  );
}
