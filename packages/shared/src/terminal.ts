import { z } from 'zod';

/**
 * The wire contract for Crook's own terminal.
 *
 * Deliberately its own protocol on its own socket rather than more members of the chat frame union.
 * The two carry nothing in common: chat frames are a projection of conversations the gateway owns,
 * and these are bytes to and from a pty. Folding them together would mean every chat client parsed
 * terminal frames it will never see, and a change to one contract could break the other.
 *
 * What travels here is a stream of terminal bytes, not text with meaning. The gateway does not
 * interpret it and neither does the transport — only the emulator at each end does.
 */

/** Bounds on the geometry a client may ask for, so a bad measurement cannot ask for a 0-column pty. */
const COLS = z.number().int().min(2).max(500);
const ROWS = z.number().int().min(2).max(300);

export const terminalClientFrameSchema = z.discriminatedUnion('type', [
  /**
   * Attach. A live session is adopted rather than replaced — that is the point of it outliving the
   * socket, since a phone drops this connection every time it is put in a pocket.
   */
  z
    .object({
      type: z.literal('terminal.open'),
      cols: COLS,
      rows: ROWS,
      /**
       * Which pty to attach to. Named so a client that only wants the session reflowed to its shape
       * does not fight the one someone is reading in the terminal sheet — two attachments to one
       * pty disagree about size, and both are legitimately open at once.
       */
      session: z.string().min(1).max(64).optional(),
      /**
       * Attach to the pane this conversation is being watched in, rather than to the workspace.
       *
       * The conversation is named instead of the pane deliberately. The gateway is the only side
       * that knows which pane an agent is in, and that answer changes underneath a phone that is
       * asleep in a pocket — so a client holding a pane id holds something that goes quietly wrong,
       * and would attach a reader to whatever now lives at that address. Naming the conversation
       * asks the question at the moment it is answered, and a conversation with no observed pane
       * gets a `terminal.error` saying so instead of somebody else's terminal.
       *
       * Takes precedence over `session`, which it supplies: the pty is keyed by the pane it is a
       * client of, so two readers of one conversation share it and two conversations never collide.
       */
      conversation_id: z.string().min(1).max(128).optional(),
      /**
       * What the geometry describes.
       *
       * `window` is the Herdr client itself, which is what a reader of the terminal sheet wants —
       * they are looking at the whole interface, sidebar included, and it has to fit their screen.
       *
       * `pane` is the pane inside it. Crook's scrape shows one pane and none of the chrome around
       * it, so a client sized to the panel spends part of that width on a sidebar the reader never
       * sees and hands the pane the remainder — the scrape then arrives too narrow for the box
       * built for it, which is dead gutter down one side. Asking for a pane size makes the gateway
       * measure the chrome and request a window big enough to leave the pane exactly this wide.
       */
      target: z.enum(['window', 'pane']).optional(),
    })
    .strict(),
  z.object({ type: z.literal('terminal.input'), data: z.string() }).strict(),
  /**
   * `force` re-states a size that has not changed, which is not a no-op.
   *
   * Herdr keeps one pty per pane and every attached client shares it, so the last client to state a
   * size wins for all of them. A phone that attaches and then falls silent gets reflowed back to the
   * desktop's shape the moment the desktop redraws, and nothing on the phone changed, so nothing
   * would normally be sent. Re-stating is how the reader in front of you takes the size back.
   */
  z
    .object({
      type: z.literal('terminal.resize'),
      cols: COLS,
      rows: ROWS,
      force: z.boolean().optional(),
    })
    .strict(),
  /**
   * Done with it — end the session rather than leaving it attached.
   *
   * Distinct from the socket simply closing, which is what a pocketed phone does and must not
   * destroy anything. This is the reader saying so, and it matters beyond tidiness: while a client
   * is attached the shared pty stays reflowed to its shape, so a desktop only gets its own layout
   * back once this client is gone.
   */
  z.object({ type: z.literal('terminal.close') }).strict(),
  z.object({ type: z.literal('ping') }).strict(),
]);

export const terminalServerFrameSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('terminal.ready'),
      session_id: z.string(),
      cols: COLS,
      rows: ROWS,
      /** Recent output, so a reattach shows what was on screen rather than an empty box. */
      backlog: z.string(),
      /** False when this call started the process, true when it adopted one already running. */
      resumed: z.boolean(),
    })
    .strict(),
  z.object({ type: z.literal('terminal.output'), data: z.string() }).strict(),
  z
    .object({
      type: z.literal('terminal.exit'),
      code: z.number().nullable(),
      signal: z.number().nullable(),
    })
    .strict(),
  z.object({ type: z.literal('terminal.error'), message: z.string() }).strict(),
]);

export type TerminalClientFrame = z.infer<typeof terminalClientFrameSchema>;
export type TerminalServerFrame = z.infer<typeof terminalServerFrameSchema>;
