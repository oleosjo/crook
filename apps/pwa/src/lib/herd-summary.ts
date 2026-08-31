import type { Conversation } from '@crook/shared';

/**
 * The herd in one sentence, above the list.
 *
 * The board is read to answer one question — is anything waiting on me? — and a
 * list of rows makes you count to answer it. This says the count in words, so
 * the answer arrives before any row is read, and the list becomes the place you
 * go to act on it rather than the place you go to work it out.
 */

const WORDS = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten'];

/** Spelled out while a word is quicker to read than a numeral, and a numeral after that. */
function count(value: number): string {
  return WORDS[value] ?? String(value);
}

function agents(value: number): string {
  return value === 1 ? 'agent is' : 'agents are';
}

/**
 * An agent has stopped and cannot go on without you.
 *
 * The one definition of "waiting", shared by the sentence above the board and by
 * the filter chip under it. Two of these drifting apart is a board that says two
 * agents need you and then shows you three.
 */
export function waiting(conversation: Conversation): boolean {
  return (
    conversation.attention !== null ||
    conversation.status === 'blocked' ||
    conversation.status === 'error'
  );
}

export function working(conversation: Conversation): boolean {
  return conversation.status === 'working' || conversation.status === 'starting';
}

/** Neither waiting nor working: done, idle, or never heard from. */
export function resting(conversation: Conversation): boolean {
  return !waiting(conversation) && !working(conversation);
}

export function herdSummary(conversations: Conversation[]): string {
  if (conversations.length === 0) return 'No agents are running.';

  const stopped = conversations.filter(waiting).length;
  const busy = conversations.filter(
    conversation => !waiting(conversation) && working(conversation),
  ).length;

  if (stopped > 0) {
    const first = `${count(stopped)} ${agents(stopped)} stopped and waiting on you.`;
    if (busy === 0) return first;
    // "Two more" rather than "Two agents", because the second half is counting
    // the remainder of a herd the first half already introduced.
    return `${first} ${count(busy)} ${busy === 1 ? 'more is' : 'more are'} working.`;
  }
  if (busy > 0) return `Nothing needs you. ${count(busy)} ${agents(busy)} working.`;
  const asleep = conversations.length;
  return `Nothing needs you. ${count(asleep)} ${agents(asleep)} resting.`;
}
