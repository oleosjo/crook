import type { ComponentType, SVGProps } from 'react';

type Size = 'sm' | 'md' | 'lg';
type Tone = 'solid' | 'subtle' | 'ghost' | 'accent';

const SIZES: Record<Size, { box: string; icon: string }> = {
  sm: { box: 'h-7 w-7', icon: 'h-3.5 w-3.5' },
  md: { box: 'h-[30px] w-[30px]', icon: 'h-4 w-4' },
  // For the one a thumb reaches for by feel rather than by aim. 38px is not the 44 a guideline
  // asks for, but it is what a header row can give without becoming a toolbar.
  lg: { box: 'h-[38px] w-[38px]', icon: 'h-[18px] w-[18px]' },
};

const TONES: Record<Tone, string> = {
  solid: 'border border-border bg-surface text-muted active:bg-border active:text-text',
  subtle: 'border border-transparent text-dim active:bg-surface active:text-muted',
  ghost: 'text-dim active:text-muted',
  accent: 'border border-go bg-go text-bg active:opacity-80',
};

interface IconButtonProps {
  icon: ComponentType<SVGProps<SVGSVGElement>>;
  label: string;
  onClick: () => void;
  size?: Size;
  tone?: Tone;
  disabled?: boolean;
  iconClassName?: string;
}

/**
 * Every icon-only control in the app. Fixes the hit area and the icon size together
 * so buttons line up on a shared centre line wherever they appear in a header row.
 *
 * A soft-cornered square rather than a circle: the rig has square shoulders
 * everywhere else, and a row of pills in a header is the one shape that reads as
 * belonging to a different app.
 */
export function IconButton({
  icon: Glyph,
  label,
  onClick,
  size = 'md',
  tone = 'solid',
  disabled = false,
  iconClassName,
}: IconButtonProps) {
  const { box, icon } = SIZES[size];
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      className={`flex ${box} shrink-0 items-center justify-center rounded-lg transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-go/60 disabled:text-faint disabled:opacity-50 ${TONES[tone]}`}
    >
      <Glyph className={`${icon} ${iconClassName ?? ''}`} />
    </button>
  );
}
