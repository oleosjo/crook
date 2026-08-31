import type { ReactNode } from 'react';
import { IconButton } from './IconButton';
import { CloseIcon } from './icons';
import { LABEL } from './rig';

interface SheetProps {
  open: boolean;
  title: string;
  onClose: () => void;
  /**
   * The colour of the edge it rises on, and of its title: `go` for something you
   * are about to start, `ask` for something it needs you to decide first.
   */
  tone?: 'plain' | 'go' | 'ask';
  children: ReactNode;
}

const EDGE = { plain: 'border-t-edge', go: 'border-t-go', ask: 'border-t-ask' } as const;
const TITLE = { plain: '', go: 'text-go', ask: 'text-ask' } as const;

/**
 * A sheet rises over the screen it was launched from, with square shoulders and
 * a hard top edge.
 *
 * Rounded shoulders and a backdrop blur made it a card floating in front of the
 * app; the app is a rectangle the size of a phone, and everything docked to the
 * bottom of it meets both edges the way the composer and the asks do.
 */
export function Sheet({ open, title, onClose, tone = 'plain', children }: SheetProps) {
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-40 flex flex-col justify-end">
      <button
        type="button"
        aria-label="close"
        className="absolute inset-0 animate-[overlay-in_200ms_ease-out] bg-scrim"
        onClick={onClose}
      />
      <div
        className={`no-scrollbar relative max-h-[85dvh] animate-[sheet-up_220ms_ease-out] overflow-y-auto border-t-2 bg-raise pb-[max(1.25rem,var(--safe-bottom))] pl-[max(0px,var(--safe-left))] pr-[max(0px,var(--safe-right))] ${EDGE[tone]}`}
      >
        <div className="sticky top-0 z-10 flex items-center justify-between bg-raise px-4 pb-2 pt-4">
          <h2 className={`${LABEL} ${TITLE[tone]}`}>{title}</h2>
          <IconButton icon={CloseIcon} label="close sheet" tone="subtle" onClick={onClose} />
        </div>
        <div className="px-4 pt-1">{children}</div>
      </div>
    </div>
  );
}
