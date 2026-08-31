import { describe, expect, it } from 'vitest';
import { advanceDrag, isTap, MAX_CARRY_CELLS, STEP_MS, startDrag, TAP_MS } from './terminal-drag';

const CELL = 15;

/** Drags a finger from the start point through each offset, collecting the steps that came out. */
function drag(offsets: { y: number; at: number; x?: number }[]) {
  const gesture = startDrag(100, 500, 0);
  const steps = offsets.map(({ y, at, x = 100 }) => advanceDrag(gesture, x, 500 + y, at, CELL));
  return { gesture, steps, total: steps.reduce((a, b) => a + b, 0) };
}

describe('telling a tap from a drag', () => {
  it('calls a touch that stayed put a tap', () => {
    const { gesture } = drag([
      { y: 3, at: 20 },
      { y: -2, at: 40 },
    ]);
    expect(isTap(gesture, 120)).toBe(true);
  });

  it('does not call a long press a tap', () => {
    const gesture = startDrag(100, 500, 0);
    expect(isTap(gesture, TAP_MS + 1)).toBe(false);
  });

  // The keyboard is the cost of getting this wrong: a swipe that ends where it began is still a
  // swipe, and answering it with a keyboard is the behaviour being fixed.
  it('stays a drag once it has travelled, even if the finger comes back', () => {
    const { gesture } = drag([
      { y: -60, at: 50 },
      { y: 0, at: 100 },
    ]);
    expect(isTap(gesture, 120)).toBe(false);
  });
});

describe('what a drag is worth in scroll steps', () => {
  it('pays out one step per cell, scrolling down as the finger goes up', () => {
    const { total } = drag([{ y: -CELL * 3, at: STEP_MS }]);
    expect(total).toBe(3);
  });

  it('scrolls up when the finger goes down', () => {
    const { total } = drag([{ y: CELL * 2, at: STEP_MS }]);
    expect(total).toBe(-2);
  });

  it('says nothing for travel shorter than a cell', () => {
    const { steps } = drag([
      { y: -5, at: STEP_MS },
      { y: -9, at: STEP_MS * 2 },
    ]);
    expect(steps).toEqual([0, 0]);
  });

  // Every step is a repaint of the pane streamed back over the socket. A finger moving at sixty
  // frames a second must not become sixty of them.
  it('holds the floor on the gap between steps', () => {
    const { steps } = drag([
      { y: -CELL, at: STEP_MS },
      { y: -CELL * 2, at: STEP_MS + 1 },
      { y: -CELL * 3, at: STEP_MS + 2 },
    ]);
    expect(steps[0]).toBe(1);
    expect(steps.slice(1)).toEqual([0, 0]);
  });

  it('pays the banked travel out on the next step it is allowed', () => {
    const { steps } = drag([
      { y: -CELL, at: STEP_MS },
      { y: -CELL * 2, at: STEP_MS + 1 },
      { y: -CELL * 3, at: STEP_MS * 3 },
    ]);
    expect(steps).toEqual([1, 0, 2]);
  });

  // A flung finger, or one held through a stall, must not arrive as a burst the renderer has to
  // answer all at once — which is exactly what wedged the tab this was written for.
  it('banks no more than a few cells however far the finger flew', () => {
    const { steps } = drag([
      { y: -CELL * 40, at: 1 },
      { y: -CELL * 40, at: STEP_MS * 2 },
    ]);
    for (const step of steps) expect(step).toBeLessThanOrEqual(MAX_CARRY_CELLS);
  });

  it('says nothing at all before the emulator has a cell size to measure in', () => {
    const gesture = startDrag(100, 500, 0);
    expect(advanceDrag(gesture, 100, 400, STEP_MS, 0)).toBe(0);
  });
});
