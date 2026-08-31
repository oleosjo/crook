import type { Conversation } from '@crook/shared';

/**
 * What to call an agent, on the board and at the top of its chat.
 *
 * One rule, in one place, because the two screens are read one after the other: you find a row and
 * you open it, and if the row is named for the folder and the screen is named for the work, opening
 * it reads as landing somewhere else.
 *
 * The rule is that the name is *where the agent is*, not what it is doing. A column of agent titles
 * is a column of sentences that all start differently and all change under you — you cannot find
 * "the one in crook" by reading it, because the name is not the thing you know about it. The space
 * is the stable handle: it is what you would say out loud, it is the same on the next glance, and
 * it groups the list the way your head already groups it. What the agent is doing is still worth a
 * line, but it is the changing detail, so it goes underneath in the quiet text rather than on top.
 */
export interface ConversationName {
  /** The bold line: the space, or the summary when the agent is nowhere in particular. */
  name: string;
  /** Which agent it is, beside the name — two agents in one space are told apart by nothing else. */
  kind: string | null;
  /** What it is doing, for the quiet line. Null when it is already being used as the name. */
  summary: string | null;
}

/**
 * The name of the space an agent is working in: the last segment of its directory.
 *
 * The rest of the path is the same twenty characters of home directory on every row, spending the
 * width that the name itself needs. What identifies a checkout is its folder, and a worktree is
 * named for the branch in it — so the last segment is the whole of what a person calls the place.
 */
export function spaceName(cwd: string | null | undefined): string | null {
  if (cwd === null || cwd === undefined) return null;
  const parts = cwd.split('/').filter(part => part.length > 0);
  // Only the root has no segments, and it is a real place to be working in.
  return parts.at(-1) ?? '/';
}

/**
 * The frame of a spinner, left in the title by the agent's own status line.
 *
 * A CLI draws its "still going" as a character it swaps a few times a second, and that title
 * reaches us one poll at a time — so the glyph lands in the summary and the summary flickers.
 * That is a second working indicator, in the worst possible place: in the middle of the sentence
 * the reader is trying to read, on every row at once. The app has exactly one thing that says a
 * turn is running, and it is the circle beside the name.
 *
 * The set is the frames the agents in the field actually use — Claude's asterisks, and the
 * braille and clock-face wheels most other tools spin — followed by the space that separated the
 * glyph from the words.
 */
const SPINNER_FRAME = /^[·✢✳∗✻✽◐◓◑◒◴◵◶◷⠁-⠿⣀-⣿]+\s*/u;

export function conversationName(conversation: Conversation): ConversationName {
  // Stripped before the fallback, not after: a title that was nothing but a spinner frame is an
  // empty title, and an empty title is what the agent's own label is there for.
  const title = conversation.title.replace(SPINNER_FRAME, '');
  const summary = title || conversation.presentation.label;
  const space = spaceName(conversation.cwd);
  return {
    // An agent with nowhere to be still has to be called something, so it keeps its summary as a
    // name rather than leaving the line blank.
    name: space ?? summary,
    kind: conversation.agent ?? conversation.presentation.label,
    // Nothing is gained by printing the same words twice, quieter the second time.
    summary: space === null ? null : summary || null,
  };
}
