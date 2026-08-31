/**
 * Telling a tap on the terminal apart from a drag across it, and turning the drag into scrolling.
 *
 * A finger on a terminal means one of two things and the emulator cannot tell which: opening the
 * keyboard to type, or moving the screen to read what has gone past. Focusing on touch-down settled
 * it in favour of the keyboard every time, so reading a TUI on a phone meant half the screen
 * disappearing behind keys the reader did not ask for, and no way to scroll at all.
 *
 * So the gesture is measured before it is answered: a touch that stays put is a tap and raises the
 * keyboard, and a touch that travels is a scroll and does not. What the scroll is *made of* is the
 * awkward part. Herdr's pane has no scrollback here on purpose — the buffer lives in Herdr, and a
 * second, staler copy in the browser would only be something to get lost in — so there is nothing
 * locally to move. What the pane does have is mouse reporting turned on, which means the program
 * inside it scrolls itself when it is told about a wheel. A finger dragged up a phone screen is
 * exactly that message, once per cell of travel.
 *
 * Rate is not a detail. Every report is answered with a repaint of the pane, streamed back over the
 * socket, and a handful delivered at once is enough to bury the renderer — which is what a burst of
 * five did while this was being worked out. Hence a step per cell crossed, a floor on the gap
 * between steps, and a ceiling on how much unspent travel can be banked while waiting.
 */

/** How far a finger may wander and still have meant to tap. Roughly a fingertip's own wobble. */
export const TAP_SLOP_PX = 8;
/** Past this a touch is a press or an abandoned gesture, not a tap asking for the keyboard. */
export const TAP_MS = 700;
/** The floor on the gap between scroll reports, whatever the finger is doing. */
export const STEP_MS = 40;
/** How much travel may be banked unspent, so a throttled drag resumes rather than lurches. */
export const MAX_CARRY_CELLS = 3;

export interface Drag {
  startX: number;
  startY: number;
  startedAt: number;
  lastY: number;
  /** Travel not yet paid out as a step, in pixels. */
  carry: number;
  lastStepAt: number;
  /** Latched once the finger has left the slop, and never unlatched: a drag that returns to where
   * it started was still a drag, and releasing there should not raise the keyboard. */
  moved: boolean;
}

export function startDrag(x: number, y: number, now: number): Drag {
  return { startX: x, startY: y, startedAt: now, lastY: y, carry: 0, lastStepAt: 0, moved: false };
}

/**
 * Takes the finger's new position and answers with the scroll steps owed, signed the way a wheel
 * is: positive to move the content down, which is a finger travelling up the screen.
 */
export function advanceDrag(drag: Drag, x: number, y: number, now: number, cell: number): number {
  if (Math.abs(x - drag.startX) > TAP_SLOP_PX || Math.abs(y - drag.startY) > TAP_SLOP_PX) {
    drag.moved = true;
  }
  const travel = y - drag.lastY;
  drag.lastY = y;
  if (cell <= 0) return 0;
  const bank = MAX_CARRY_CELLS * cell;
  drag.carry = Math.max(-bank, Math.min(bank, drag.carry + travel));
  if (now - drag.lastStepAt < STEP_MS) return 0;
  const steps = Math.trunc(drag.carry / cell);
  if (steps === 0) return 0;
  drag.carry -= steps * cell;
  drag.lastStepAt = now;
  return -steps;
}

/** Whether the touch that is ending was the kind that asks for a keyboard. */
export function isTap(drag: Drag, now: number): boolean {
  return !drag.moved && now - drag.startedAt <= TAP_MS;
}
