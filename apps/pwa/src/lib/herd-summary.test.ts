import type { ChatStatus, Conversation } from '@crook/shared';
import { describe, expect, it } from 'vitest';
import { herdSummary } from './herd-summary';

function conversation(status: ChatStatus, attention: Conversation['attention'] = null) {
  return { status, attention } as Conversation;
}

describe('herdSummary', () => {
  it('leads with what is waiting on you, then what is still moving', () => {
    expect(
      herdSummary([
        conversation('blocked', 'permission'),
        conversation('blocked', 'question'),
        conversation('working'),
        conversation('starting'),
      ]),
    ).toBe('Two agents are stopped and waiting on you. Two more are working.');
  });

  it('agrees with itself about number', () => {
    expect(herdSummary([conversation('blocked', 'permission'), conversation('working')])).toBe(
      'One agent is stopped and waiting on you. One more is working.',
    );
  });

  it('says only the first half when nothing else is running', () => {
    expect(herdSummary([conversation('blocked', 'permission')])).toBe(
      'One agent is stopped and waiting on you.',
    );
  });

  // The point of the line is to answer "does anything need me?" before the list is read,
  // so the answer "no" is worth as many words as the answer "yes".
  it('says so plainly when nothing needs you', () => {
    expect(herdSummary([conversation('working'), conversation('working')])).toBe(
      'Nothing needs you. Two agents are working.',
    );
  });

  it('counts a failed agent as one that needs you, whatever its attention says', () => {
    expect(herdSummary([conversation('error')])).toBe('One agent is stopped and waiting on you.');
  });

  it('mentions the resting ones only when they are all there is', () => {
    expect(herdSummary([conversation('done'), conversation('idle')])).toBe(
      'Nothing needs you. Two agents are resting.',
    );
  });

  it('has something to say about an empty herd', () => {
    expect(herdSummary([])).toBe('No agents are running.');
  });

  // Past the point where a word is easier to read than a numeral, it stops spelling them out.
  it('falls back to numerals once the count stops reading as prose', () => {
    const many = Array.from({ length: 14 }, () => conversation('working'));
    expect(herdSummary(many)).toBe('Nothing needs you. 14 agents are working.');
  });
});
