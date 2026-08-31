import type {
  Attachment,
  ControlOwner,
  Conversation,
  ConversationDiagnostics,
  ConversationId,
  PermissionResponse,
} from '@crook/shared';
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { parseAnsi } from '../lib/ansi';
import type { GatewayConfig } from '../lib/config';
import { conversationName } from '../lib/conversation-name';
import type { ChatConnectionState } from '../lib/conversation-transport';
import type { ConversationNode, PendingPrompt } from '../lib/conversations';
import { loadTerminalScale, saveTerminalScale, type TerminalScale } from '../lib/preferences';
import type { TerminalStatus } from '../lib/terminal-connection';
import { useStickyScroll } from '../lib/useStickyScroll';
import { useTerminalPane } from '../lib/useTerminalReflow';
import { ChatParts, UserBubble } from './ChatParts';
import { Composer } from './Composer';
import { ControlButton, controlActionable, RecoveryBar } from './ControlBar';
import { DiagnosticsBar } from './DiagnosticsBar';
import { GrowingField } from './GrowingField';
import { IconButton } from './IconButton';
import { ChevronDownIcon, ChevronLeftIcon, CloseIcon, ComposeIcon } from './icons';
import { PermissionCard } from './PermissionCard';
import { QuestionCard } from './QuestionCard';
import { Chip, LABEL, PATH, StateMark } from './rig';
import { SubagentBranch, SubagentStack } from './SubagentWindow';
import { TERMINAL_STATUS_TEXT, TerminalView } from './TerminalView';

/**
 * What the desk loses if control is taken right now.
 *
 * Only Herdr-owned conversations can lose anything: when Crook already holds the agent, the phone
 * is the desk. Handing back interrupts nothing either way, so it never asks.
 */
function interruptedByTakingControl(
  owner: ControlOwner,
  status: Conversation['status'] | undefined,
): 'prompt' | 'work' | null {
  if (owner !== 'herdr') return null;
  if (status === 'blocked') return 'prompt';
  return status === 'working' ? 'work' : null;
}

interface ChatActions {
  send(id: ConversationId, text: string, attachments?: Attachment[]): Promise<unknown>;
  retryPrompt(id: ConversationId, promptId: string): Promise<unknown>;
  dismissPrompt(id: ConversationId, promptId: string): Promise<void>;
  transferControl(id: ConversationId, target: ControlOwner): Promise<void>;
  /** Opens a fresh Herdr pane for a Crook-owned session that has none. */
  attachPane(id: ConversationId): Promise<void>;
  respondPermission(
    id: ConversationId,
    permissionId: string,
    response: PermissionResponse,
    options?: { text?: string; choice_id?: string },
  ): Promise<void>;
  answerQuestion(id: ConversationId, questionId: string, answers: string[][]): Promise<void>;
  interrupt(id: ConversationId): Promise<void>;
  loadEarlierHistory(id: ConversationId): Promise<void>;
  rename(id: ConversationId, title: string): Promise<void>;
  close(id: ConversationId): Promise<void>;
  refresh(id: ConversationId): Promise<void>;
  diagnostics(id: ConversationId): Promise<ConversationDiagnostics>;
}

interface ChatScreenProps {
  /** Needed to hold the session at this screen's shape — see {@link useTerminalPane}. */
  config: GatewayConfig;
  tree: ConversationNode | null;
  selectedId: ConversationId;
  loading: boolean;
  error: string | null;
  showDiagnostics: boolean;
  mutationsEnabled: boolean;
  /** Null while a drop is too young to be worth reporting — see `useReportedConnection`. */
  connection: ChatConnectionState | null;
  actions: ChatActions;
  onDismiss: () => void;
  onOpenConversation?: ((conversationId: ConversationId) => void) | undefined;
}

export function ChatScreen({
  config,
  tree,
  selectedId,
  loading,
  error: transportError,
  showDiagnostics,
  mutationsEnabled,
  connection,
  actions,
  onDismiss,
  onOpenConversation,
}: ChatScreenProps) {
  const [sending, setSending] = useState(false);
  const [transferring, setTransferring] = useState(false);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [terminalScale, setTerminalScale] = useState<TerminalScale>(loadTerminalScale);
  const node = tree ? (findConversationNode(tree, selectedId) ?? tree) : null;
  const conversation = node?.conversation ?? null;
  const control = conversation?.control ?? null;
  const owned = control?.owner === 'crook' && control.state === 'active';
  const canMutate = mutationsEnabled && owned;
  // Stopping is the one thing a Herdr-owned conversation still offers, so it rides on the feature
  // list the gateway advertises rather than on owning the conversation. Ownership in motion is
  // still off limits: there is no pane to stop mid-transfer.
  const canInterrupt =
    mutationsEnabled && control?.state === 'active' && conversation?.features.includes('interrupt');
  /** Crook owns the session but no pane is showing it, and the gateway will attach one. */
  const paneAttachable =
    mutationsEnabled && conversation?.features.includes('control.attach_pane') === true;
  /**
   * Whether there is a turn to stop right now.
   *
   * Decides both whether the composer's send button is a stop and whether the composer row appears
   * at all for an agent that cannot be prompted, so it is read once rather than twice.
   */
  const stoppable =
    canInterrupt === true &&
    conversation !== null &&
    (conversation.status === 'working' || conversation.status === 'blocked');
  const interrupt = () => {
    if (conversation) void run(() => actions.interrupt(conversation.id), 'interrupt failed');
  };
  const scrollSignal = node
    ? `${node.cursor}:${node.parts.length}:${node.pending_prompts.length}`
    : loading;
  const sticky = useStickyScroll(scrollSignal);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onDismiss();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onDismiss]);

  const run = async (action: () => Promise<unknown>, fallback: string) => {
    setError(null);
    try {
      await action();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : fallback);
    }
  };

  const submit = async (text: string, attachments?: Attachment[]) => {
    if (!conversation) return;
    setSending(true);
    sticky.stickToBottom();
    await run(() => actions.send(conversation.id, text, attachments), 'send failed');
    setSending(false);
  };

  const closeConversation = async (id: string) => {
    setError(null);
    try {
      await actions.close(id);
      if (id === conversation?.id && conversation.parent_id === null) onDismiss();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'close failed');
    }
  };

  const rename = () => {
    if (!conversation) return;
    const title = window.prompt('Conversation title', conversation.title)?.trim();
    if (title && title !== conversation.title) {
      void run(() => actions.rename(conversation.id, title), 'rename failed');
    }
  };

  const loadEarlierHistory = async () => {
    if (!conversation) return;
    setLoadingHistory(true);
    // The gateway rewrites the transcript with the older page on top, so the reply arrives as a
    // re-hydrate. Pinning the scroll would fight that; leaving it alone keeps the reading
    // position where the user left it rather than snapping to the newly loaded top.
    sticky.holdPosition();
    await run(() => actions.loadEarlierHistory(conversation.id), 'could not load earlier messages');
    setLoadingHistory(false);
  };

  const transferControl = async (target: ControlOwner) => {
    if (!conversation) return;
    setTransferring(true);
    await run(() => actions.transferControl(conversation.id, target), 'control transfer failed');
    setTransferring(false);
  };

  const attachPane = async () => {
    if (!conversation) return;
    await run(() => actions.attachPane(conversation.id), 'could not attach a pane');
  };

  /**
   * Whether there is anything at all to render in place of the empty state.
   *
   * Stated as what the conversation *has*, because the inverted form asked whether the terminal
   * scrape was `undefined` — which it is for every conversation that never had one — and so hid a
   * perfectly good transcript behind "say hello" whenever the field had not been set.
   */
  const hasContent =
    (node?.parts.length ?? 0) > 0 ||
    (node?.pending_prompts.length ?? 0) > 0 ||
    (conversation?.terminal_preview ?? null) !== null;

  const terminalPreview =
    control?.owner === 'herdr' ? (conversation?.terminal_preview ?? null) : null;
  /**
   * Whether the terminal is the whole conversation rather than a block at the top of one.
   *
   * A pane Crook only observes has no parts to scroll past the terminal and nothing to say below
   * it, so the padded message column around it was pure dead space — a gutter above the terminal
   * and another below, inside a modal it could have filled. With nothing else in the body it takes
   * the body outright and meets the header and the footer directly.
   *
   * It is also what decides between the two ways of showing a pane: a live emulator attached to it,
   * or the polled scrape. Read {@link ConversationTerminal} for why only this branch gets the
   * emulator.
   */
  const terminalOnly =
    terminalPreview !== null &&
    (node?.parts.length ?? 0) === 0 &&
    (node?.pending_prompts.length ?? 0) === 0 &&
    !conversation?.history_remaining &&
    // An error from an action taken *here* has nowhere else to go: the padded column is what
    // renders it. The transport's own error is deliberately not part of this. It is a sticky global
    // string, cleared only by a successful sync, so any transient failure anywhere in the app
    // demoted this chat from the live emulator to the polled scrape — and, because unmounting the
    // emulator kills the pty, paid a fresh login shell to come back. The connection has its own
    // reporting on the board; it does not get to decide how a pane is shown.
    error === null;
  /**
   * Reflow the session to this screen while a Herdr-owned pane is open.
   *
   * Held for as long as the scrape is on screen and released with it, so the desktop is only laid
   * out for a phone while a phone is actually reading it.
   */
  const [terminalGeometry, setTerminalGeometry] = useState<{ cols: number; rows: number } | null>(
    null,
  );
  // Kept identical when the numbers are, so a re-measure that found nothing new does not tear the
  // reflow client down and build another.
  const onTerminalGeometry = useCallback((next: { cols: number; rows: number }) => {
    setTerminalGeometry(current =>
      current && current.cols === next.cols && current.rows === next.rows ? current : next,
    );
  }, []);
  /*
   * Nothing to reflow when the emulator is showing.
   *
   * The reflow client is a *workspace* client whose whole job is to hold the session at this
   * screen's shape so the scrape arrives readable. An attached emulator makes the same claim on the
   * same pane by being attached to it, and the two would then argue: one states a window size, the
   * other states the pane's, and the pane's shape ends up belonging to whichever spoke last. So the
   * scrape's helper stands down for exactly as long as there is a real terminal instead.
   */
  const writeTerminal = useTerminalPane(
    config,
    terminalPreview === null || terminalOnly ? null : terminalGeometry,
  );
  /**
   * Whether a field on this screen currently has the keyboard.
   *
   * The keyboard takes half the screen, and it takes it from the bottom — which is where the status
   * row sits. Model, cost and how full the window is are reference, read between turns; none of it
   * is worth a line of the little that is left while someone is typing into the other half. It comes
   * back on blur.
   */
  const [typing, setTyping] = useState(false);

  /**
   * Where "back" goes, or null when there is nowhere to go back to.
   *
   * The header used to carry a permanent chevron that dismissed the modal, which duplicated the
   * X beside it and read as "leave" from inside a subagent, where the one move worth offering is
   * climbing back to the agent that spawned it. It appears only on a subagent, and steps up one
   * level — repeated taps walk a nested stack back to the top.
   */
  const backTo = onOpenConversation ? (conversation?.parent_id ?? null) : null;

  const hasSubagents =
    conversation?.features.includes('subagents') === true && (node?.children.length ?? 0) > 0;
  const subagentCount = node ? countDescendants(node) : 0;
  const branchAttention = node ? hasPendingPermission(node.children) : false;
  /*
   * A dock is up, so the transcript behind it goes quiet.
   *
   * It stays on screen rather than being replaced, because the answer to what
   * the dock is asking is usually in the last two messages above it — but it is
   * no longer the thing being read, and dimming says so without hiding it.
   */
  const docked =
    (node?.pending_permissions.length ?? 0) > 0 || (node?.pending_questions.length ?? 0) > 0;

  /*
   * Everything the footer might hold, decided once.
   *
   * The strip is a border, a background and two rows of padding, and it was drawing all three for
   * a conversation that had nothing to put in them — a Herdr-owned agent cannot be prompted, and
   * with the status word moved to the header there was nothing left. That is the band of dead
   * space along the bottom of a terminal-only screen. It now appears only when something is
   * actually going in it, which is also what lets the terminal's own input sit on the very bottom.
   */
  // Nothing has arrived yet, so the bar says which of the two lines it is still waiting for rather
  // than standing empty.
  const header = conversation
    ? conversationName(conversation)
    : { name: 'Conversation', kind: null, summary: 'Loading…' };

  const showConnectionNote = connection !== null && connection !== 'connected';
  const showContinue =
    conversation?.interrupted_turn === true &&
    conversation.features.includes('prompt.text') &&
    canMutate;
  const showComposer =
    conversation?.features.includes('prompt.text') === true && (owned || stoppable);
  /*
   * The reference row stands down for a screen that is nothing but a terminal.
   *
   * Model, spend and context are read between turns, and a pane Crook is only observing has no
   * turns here to read them between — so under a live emulator they were a strip of app-coloured
   * chrome holding the machine's own screen up off the bottom of the modal. Worse on a phone, where
   * the row is hidden while the keyboard is up and comes back on blur: every tap into the terminal
   * resized the box, which is a re-fit, a stated geometry and a repaint of the whole pane from
   * Herdr. The facts are still a tap away in the list; the terminal is the thing being used.
   */
  const showFacts =
    !typing && !terminalOnly && conversation !== null && conversationFacts(conversation).any;
  const footerVisible =
    showConnectionNote || showContinue || showComposer || showDiagnostics || showFacts;

  return (
    /*
      Padded by whatever the keyboard is covering, because `fixed` is measured against a layout
      viewport the keyboard does not change: without it the bottom of this screen — the composer, or
      the terminal's Enter, arrows and Esc — is behind the keys that raised it, with no scroll
      anywhere that could bring it back. Held here rather than on each footer so the whole column is
      laid out in the room that is left, and every surface inside keeps meeting the bottom edge.
    */
    <div className="fixed inset-0 z-40 pb-[var(--keyboard-inset)]">
      <button
        type="button"
        aria-label="close chat"
        onClick={onDismiss}
        className="absolute inset-0 animate-[overlay-in_200ms_ease-out] bg-scrim"
      />
      <div className="pointer-events-none relative h-full overflow-auto">
        <div className="flex h-full w-full sm:h-auto sm:min-h-full sm:w-max sm:min-w-full sm:items-center sm:justify-center sm:pb-[max(1.5rem,var(--safe-bottom))] sm:pl-[max(1.5rem,var(--safe-left))] sm:pr-[max(1.5rem,var(--safe-right))] sm:pt-[max(1.5rem,var(--safe-top))]">
          <div className="pointer-events-auto flex h-full w-full animate-[sheet-up_220ms_ease-out] sm:h-auto sm:w-auto sm:items-start">
            {/*
              `wrap-anywhere` sits here, on the window, rather than on the surfaces inside it.
              `overflow-wrap` is inherited, so one declaration covers the transcript, the
              permission dock and the footer — and covers whatever gets added to them later, which
              a class per component does not. What a transcript is full of is paths, URLs, flags and
              session ids: single tokens with no space to wrap at, which a word-aware break leaves
              hanging out of the column. `anywhere` also counts toward min-content width, so such a
              token cannot widen its container either, which is the difference between text that
              wraps and a whole conversation that slides sideways under it.

              It does not touch the things that are meant to scroll: `white-space: pre` forbids
              wrapping outright, so fenced code blocks and the raw terminal keep their own
              horizontal scroll, and `truncate` still ellipsises on one line.
            */}
            <div className="relative flex h-full w-full shrink-0 flex-col bg-bg pl-[var(--safe-left)] pr-[var(--safe-right)] pt-[var(--safe-top)] wrap-anywhere sm:h-[min(88dvh,46rem)] sm:w-[42rem] sm:max-w-[calc(100vw-3rem)] sm:overflow-hidden sm:rounded-[10px] sm:border sm:border-border sm:p-0 sm:shadow-2xl sm:shadow-black/60">
              <div className="flex shrink-0 flex-col border-b border-line px-3.5 py-2.5">
                <div className="flex items-center gap-2.5">
                  {backTo !== null ? (
                    <IconButton
                      icon={ChevronLeftIcon}
                      label="back to parent agent"
                      onClick={() => onOpenConversation?.(backTo)}
                    />
                  ) : null}
                  {/*
                    What the agent is doing, in the gutter the list uses, against the name of the
                    agent doing it.

                    It replaced a line under the title that spelled the status out in words. The
                    word was the widest thing in the header and the only one that changed minute
                    to minute, and it repeated what the shape beside it already said. The mark
                    alone survives in the one place the eye goes first, which is where the same
                    mark sits on every row of the list this screen was opened from.
                  */}
                  {conversation ? (
                    <StateMark
                      status={conversation.status}
                      attention={conversation.attention}
                      className="shrink-0"
                    />
                  ) : null}
                  {/*
                  Named the way the board names it: the space first, then what the agent is doing
                  under it. Arriving from a row whose name was the folder onto a screen whose name
                  was a sentence about the work read as landing somewhere else, and the space is
                  what tells you at a glance that the chat you have open is the one you meant.

                  The button still renames, and what it renames is the summary — so it says so,
                  rather than leaving the label to be inferred from whichever line is biggest.
                */}
                  <button
                    type="button"
                    aria-label="rename conversation"
                    disabled={!canMutate || !conversation?.features.includes('rename')}
                    onClick={rename}
                    className="min-w-0 flex-1 text-left disabled:cursor-default"
                  >
                    <h2 className="flex items-baseline gap-2 leading-tight">
                      <span
                        title={conversation?.cwd ?? undefined}
                        className="min-w-0 truncate text-[14.5px] font-semibold text-text"
                      >
                        {header.name}
                      </span>
                      {header.kind ? (
                        <span className={`shrink-0 ${LABEL}`}>{header.kind}</span>
                      ) : null}
                    </h2>
                    {header.summary ? (
                      <p className="truncate text-[12.5px] leading-tight text-muted">
                        {header.summary}
                      </p>
                    ) : null}
                  </button>
                  {subagentCount > 0 ? (
                    <span className={`hidden shrink-0 sm:block ${LABEL}`}>
                      {subagentCount} subagent{subagentCount === 1 ? '' : 's'}
                    </span>
                  ) : null}
                  {/*
                    Where the agent goes next, beside the name of the agent going there. It reads
                    as a fact about this conversation, so it sits with the conversation's name and
                    not among the buttons that act on the window.
                  */}
                  {control &&
                  controlActionable(control, { busy: transferring, attachable: paneAttachable }) ? (
                    <ControlButton
                      control={control}
                      disabled={!mutationsEnabled}
                      busy={transferring}
                      interrupts={interruptedByTakingControl(control.owner, conversation?.status)}
                      attachable={paneAttachable}
                      onTransfer={target => void transferControl(target)}
                      onAttachPane={() => void attachPane()}
                    />
                  ) : null}
                  {/* The X puts the window away and nothing more. It sat where every modal's
                    dismiss sits but ended the agent instead, so a tap meant to get back to the
                    list killed the run. Ending a conversation lives on its row in the list, where
                    it reads as the destructive act it is. */}
                  {/* The biggest target in the row, because it is the one reached for without
                      looking and the only one whose neighbours are destructive to mis-hit. */}
                  <IconButton
                    icon={CloseIcon}
                    label="close chat"
                    tone="subtle"
                    size="lg"
                    onClick={onDismiss}
                  />
                </div>
              </div>

              {/* The session cannot be driven from anywhere until it is recovered — the one
                  control state still worth a strip of its own. */}
              {control ? <RecoveryBar control={control} /> : null}

              {terminalOnly && conversation ? (
                <ConversationTerminal
                  config={config}
                  conversationId={conversation.id}
                  onInputFocusChange={setTyping}
                  bottomInset={!footerVisible && !typing}
                />
              ) : (
                <div
                  ref={sticky.scrollRef}
                  onScroll={sticky.onScroll}
                  /*
                   * Vertical only. The transcript is a column of prose and cards, and there is
                   * nothing to the right of it worth reaching — so anything wide enough to ask for
                   * horizontal room is either something that carries its own sideways scroll (a
                   * code block, a markdown table, the terminal scrape) or a string that should have
                   * wrapped. Letting this axis scroll turned the second case into the reader
                   * dragging the entire conversation off-centre to get back to the text.
                   */
                  className={`no-scrollbar flex-1 overflow-y-auto overflow-x-hidden overscroll-contain px-3.5 py-3 ${
                    docked ? 'opacity-40' : ''
                  }`}
                >
                  <div className="mx-auto flex max-w-2xl flex-col gap-[11px]">
                    {loading && !node ? (
                      <p className="text-xs text-dim">Loading conversation…</p>
                    ) : node === null ? (
                      <p className="text-xs text-fail-text">Conversation not found.</p>
                    ) : !hasContent ? (
                      <p className="text-xs text-dim">No conversation yet. Say hello.</p>
                    ) : (
                      <>
                        {conversation?.history_remaining ? (
                          <button
                            type="button"
                            disabled={loadingHistory}
                            onClick={() => void loadEarlierHistory()}
                            className={`mx-auto rounded-md border border-border px-2.5 py-1.5 ${LABEL} disabled:opacity-50`}
                          >
                            {loadingHistory
                              ? 'Loading earlier messages…'
                              : `Load ${conversation.history_remaining} earlier message${
                                  conversation.history_remaining === 1 ? '' : 's'
                                }`}
                          </button>
                        ) : null}
                        {terminalPreview !== null ? (
                          <TerminalPreview
                            text={terminalPreview}
                            onInput={writeTerminal}
                            onGeometry={onTerminalGeometry}
                            onInputFocusChange={setTyping}
                            scale={terminalScale}
                            onScaleChange={next => {
                              saveTerminalScale(next);
                              setTerminalScale(next);
                            }}
                          />
                        ) : null}
                        <ChatParts
                          parts={node.parts}
                          actions={{
                            onOpenConversation: onOpenConversation
                              ? id => {
                                  onOpenConversation(id);
                                }
                              : undefined,
                          }}
                        />
                        {node.pending_prompts.map(prompt => (
                          <OutboxPrompt
                            key={prompt.id}
                            prompt={prompt}
                            canRetry={canMutate}
                            onRetry={() =>
                              void run(
                                () => actions.retryPrompt(prompt.conversation_id, prompt.id),
                                'retry failed',
                              )
                            }
                            onDismiss={() =>
                              void actions.dismissPrompt(prompt.conversation_id, prompt.id)
                            }
                          />
                        ))}
                      </>
                    )}
                    {(error ?? transportError) ? (
                      <p className="text-[11px] text-fail-text">{error ?? transportError}</p>
                    ) : null}
                  </div>
                </div>
              )}

              {hasSubagents && node ? (
                <SubagentDrawer
                  count={subagentCount}
                  needsAttention={branchAttention}
                  className="sm:hidden"
                >
                  <SubagentStack
                    node={node}
                    onPermission={(id, permissionId, response, options) =>
                      void run(
                        () => actions.respondPermission(id, permissionId, response, options),
                        'permission response failed',
                      )
                    }
                    onQuestion={(id, questionId, answers) =>
                      run(
                        () => actions.answerQuestion(id, questionId, answers),
                        'question response failed',
                      )
                    }
                    onClose={id => void closeConversation(id)}
                    onOpenConversation={
                      onOpenConversation ? id => onOpenConversation(id) : undefined
                    }
                    readOnly={!canMutate}
                  />
                </SubagentDrawer>
              ) : null}

              {/*
                The docks are full-bleed: square shoulders, meeting both edges,
                hard top edge in the colour of the thing that stopped. They sit
                outside the padded footer below precisely so nothing frames them
                as one more card in a stack.
              */}
              {/*
                The docks get a ceiling and a scrollbar of their own.

                They are siblings of the transcript in a fixed-height column, so a dock taller than
                the space left simply overflowed the bottom of the screen — and what overflows first
                is the answer button, the one part of a question that has to be reachable. A
                multi-part question was unanswerable on a phone for exactly this reason. Capping the
                block and letting it scroll internally means the dock gives up height instead of
                the button.
              */}
              <div className="flex max-h-[68dvh] shrink-0 flex-col overflow-y-auto overscroll-contain">
                {node && conversation
                  ? node.pending_permissions.map(permission => (
                      <PermissionCard
                        key={permission.id}
                        permission={permission}
                        response={node.permission_responses[permission.permission_id]}
                        disabled={!canMutate}
                        disabledLabel={
                          control?.owner === 'herdr'
                            ? 'Respond in Herdr.'
                            : 'Read-only while the conversation updates.'
                        }
                        onRespond={(response, options) =>
                          void run(
                            () =>
                              actions.respondPermission(
                                conversation.id,
                                permission.permission_id,
                                response,
                                options,
                              ),
                            'permission response failed',
                          )
                        }
                      />
                    ))
                  : null}
                {node && conversation
                  ? node.pending_questions.map(question => (
                      <QuestionCard
                        key={question.id}
                        question={question}
                        disabled={!canMutate}
                        disabledLabel={
                          control?.owner === 'herdr'
                            ? 'Respond in Herdr.'
                            : 'Read-only while the conversation updates.'
                        }
                        onSubmit={(questionId, answers) =>
                          run(
                            () => actions.answerQuestion(conversation.id, questionId, answers),
                            'question response failed',
                          )
                        }
                      />
                    ))
                  : null}
              </div>

              {node && conversation && footerVisible ? (
                <div
                  /*
                   * The safe-area inset is room for the home indicator, and the keyboard is already
                   * covering it — iOS keeps reporting the inset all the same, so honouring it while
                   * typing pads the composer up off a keyboard that is flush against it. Held back
                   * to the plain padding until the field lets go.
                   */
                  className={`flex shrink-0 flex-col gap-2.5 border-t border-line bg-raise px-3 py-2.5 sm:pb-2.5 ${
                    typing ? 'pb-2.5' : 'pb-[max(var(--safe-bottom),0.625rem)]'
                  }`}
                >
                  {/*
                    Whether this is live, said once and only when it is not.

                    There used to be a third thing here — a "Catching up…" line for a transcript
                    that was connected but not yet confirmed — and it was the screen hedging rather
                    than reporting: connected is connected, and the reader has no use for a
                    distinction they cannot act on. What they can act on is a gateway that is not
                    there, which is the only case left.

                    It is repeated from the app header rather than deferred to it because this
                    screen covers the header outright, and a chat that has gone quiet with nothing
                    saying why is the state that stranded a phone.
                  */}
                  {showConnectionNote ? (
                    <p aria-live="polite" className="text-center text-[11px] text-stop">
                      {connection === 'connecting'
                        ? 'Reconnecting to the gateway…'
                        : "Can't reach the gateway — showing the last synced copy."}
                    </p>
                  ) : null}
                  {/*
                    The prompt the agent was waiting on was cancelled to take the pane, and the
                    provider's transcript now ends by telling it to stop and wait for instructions.
                    One tap picks that turn back up: the agent reconsiders and asks again here,
                    where the answer is a proper permission card rather than a terminal it can no
                    longer reach. It reconsiders rather than replays, so it may not ask the same
                    thing — which is why this offers to continue instead of claiming to resume.
                  */}
                  {showContinue ? (
                    <button
                      type="button"
                      disabled={sending}
                      onClick={() => void submit('Continue.')}
                      className="w-full rounded-[10px] border border-ask/25 bg-ask/10 px-3 py-2.5 text-left disabled:opacity-40"
                    >
                      <span className="text-[13.5px] font-semibold text-ask-text">
                        Continue this turn
                      </span>
                      <span className={`mt-0.5 block ${PATH}`}>
                        Taking control cancelled a prompt the agent was waiting on.
                      </span>
                    </button>
                  ) : null}
                  {/*
                    Mounted for as long as the conversation is Crook's to prompt, and merely
                    disabled while the transcript catches up. Keying it off `canMutate` unmounted
                    it on every resync and threw away whatever the user had typed — the one piece
                    of state in the app that cannot be re-fetched from anywhere.
                  */}
                  {/*
                    A Herdr-owned agent cannot be prompted, but it can still be stopped — so the
                    row appears for it too, with the field inert and the button live. The stop
                    stays the same object in the same corner whoever owns the agent, rather than
                    becoming a different, wider control that displaces the input.
                  */}
                  {showComposer ? (
                    <Composer
                      onSend={submit}
                      onFocusChange={setTyping}
                      disabled={sending || !canMutate}
                      allowAttachments={
                        owned && conversation.features.includes('prompt.attachments')
                      }
                      onStop={stoppable ? interrupt : undefined}
                    />
                  ) : null}
                  {showDiagnostics ? (
                    <DiagnosticsBar
                      conversationId={conversation.id}
                      revision={`${conversation.status}:${conversation.seq}`}
                      load={actions.diagnostics}
                    />
                  ) : null}
                  {showFacts ? <ConversationStatus node={node} /> : null}
                </div>
              ) : null}
            </div>

            {hasSubagents && node ? (
              <div className="hidden sm:block">
                <SubagentBranch
                  node={node}
                  onPermission={(id, permissionId, response, options) =>
                    void run(
                      () => actions.respondPermission(id, permissionId, response, options),
                      'permission response failed',
                    )
                  }
                  onQuestion={(id, questionId, answers) =>
                    run(
                      () => actions.answerQuestion(id, questionId, answers),
                      'question response failed',
                    )
                  }
                  onClose={id => void closeConversation(id)}
                  onOpenConversation={onOpenConversation ? id => onOpenConversation(id) : undefined}
                  readOnly={!canMutate}
                />
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}

function OutboxPrompt({
  prompt,
  canRetry,
  onRetry,
  onDismiss,
}: {
  prompt: PendingPrompt;
  canRetry: boolean;
  onRetry: () => void;
  onDismiss: () => void;
}) {
  const retryable = prompt.state === 'failed' || prompt.state === 'delivery_unknown';
  const label =
    prompt.state === 'submitting'
      ? 'Sending...'
      : prompt.state === 'accepted'
        ? 'Sent, syncing...'
        : prompt.state === 'delivery_unknown'
          ? 'Delivery unknown'
          : 'Failed';
  return (
    <div className="flex flex-col gap-1">
      <UserBubble text={prompt.text} pending />
      <div className={`flex justify-end gap-2.5 ${LABEL}`}>
        <span>{label}</span>
        {retryable ? (
          <button
            type="button"
            disabled={!canRetry}
            onClick={onRetry}
            className="text-ask disabled:opacity-40"
          >
            Retry
          </button>
        ) : null}
        {retryable ? (
          <button type="button" onClick={onDismiss} className="text-body">
            Dismiss
          </button>
        ) : null}
      </div>
    </div>
  );
}

const MAX_TERMINAL_FONT_PX = 12;
const MIN_TERMINAL_FONT_PX = 6;
/** Matches the `px-3` on the element below; both widths measured include it, and it does not scale. */
const TERMINAL_PADDING_PX = 24;
/**
 * The conversation's own terminal, live.
 *
 * A client attached to this conversation's pane, at this screen's size, rather than the scrape —
 * which is a photograph of a screen laid out for a desktop and can only be scaled toward
 * illegibility. Herdr gives an attached client the whole pane and no chrome, so the TUI reflows to
 * the phone and arrives readable, and what is typed goes into that pane rather than into whatever
 * the session happened to have focused.
 *
 * Only offered where the terminal is the entire body. An emulator inside the transcript would eat
 * the scroll gesture that reads the conversation around it, and a list row still wants a cheap
 * picture rather than a pty — so the scrape stays exactly where it was for both.
 *
 * The authority here is worth stating plainly: this is a real keyboard on an agent Herdr owns, and
 * Crook does not mediate a byte of it. That is the same authority the send-text strip quietly had,
 * held more honestly.
 */
function ConversationTerminal({
  config,
  conversationId,
  onInputFocusChange,
  bottomInset,
}: {
  config: GatewayConfig;
  conversationId: ConversationId;
  onInputFocusChange: (focused: boolean) => void;
  bottomInset: boolean;
}) {
  const [status, setStatus] = useState<TerminalStatus>('connecting');
  const [detail, setDetail] = useState<string | null>(null);
  const reconnectRef = useRef<(() => void) | null>(null);
  const live = status === 'connected';
  return (
    <div className="flex min-h-0 flex-1 flex-col bg-term">
      <div className="flex shrink-0 items-center gap-2.5 border-b border-term-line bg-term px-3.5 py-2">
        <span className={`${PATH} text-faint`}>TERMINAL</span>
        <span className={`min-w-0 flex-1 truncate ${LABEL} ${live ? 'text-go' : 'text-stop'}`}>
          {live ? '' : (detail ?? TERMINAL_STATUS_TEXT[status])}
        </span>
        {!live ? (
          <Chip onClick={() => reconnectRef.current?.()} className="border-[#16202A] text-faint">
            RETRY
          </Chip>
        ) : null}
      </div>
      <TerminalView
        config={config}
        options={{ conversationId }}
        reconnectRef={reconnectRef}
        onStatus={(next, message) => {
          setStatus(next);
          setDetail(message ?? null);
        }}
        footer={write => (
          <TerminalInput onInput={write} inset={bottomInset} onFocusChange={onInputFocusChange} />
        )}
      />
    </div>
  );
}

/** Matches `leading-[1.65]` on the scrape, which is what turns a font size into a row count. */
const TERMINAL_LINE_HEIGHT = 1.65;

/**
 * The terminal scrape for a pane Herdr still owns.
 *
 * Fixed height, scrolled to the bottom, and mounted for as long as the conversation has a preview
 * at all — including an empty one. The gateway trims trailing blank lines from each read, so a
 * live TUI's scrape changes line count constantly; sized to its content, the box grew and shrank on
 * every refresh and shoved the rest of the page around, which is what read as flashing. Pinned to a
 * fixed box, the same updates just replace text in place.
 *
 * Full-bleed, because it is a fixed-width grid of characters rather than prose: the message column
 * it sits in is padded for readability, and inside that padding a terminal just wraps or scrolls
 * sooner for no reason. It gives back the gutter and drops its side borders to reach both edges.
 *
 * How it is then sized is the reader's choice, because the pane's own width is not Crook's to
 * change — Herdr can only move a boundary between panes in a tab, which does nothing for a pane
 * sitting alone in one and steals width from a neighbour when it does not. `fit` scales the type
 * until the widest row fits, keeping every column aligned and on screen; a wide pane drives that
 * toward {@link MIN_TERMINAL_FONT_PX}, where it stops, since text too small to read is not a way of
 * showing it. `actual` keeps the type readable and scrolls sideways. Wrapping is not on the menu at
 * either size: it breaks the box drawing and column alignment that carry a TUI's meaning.
 */
function TerminalPreview({
  text,
  scale,
  onScaleChange,
  onGeometry,
  onInput,
  onInputFocusChange,
  bottomInset = false,
  fill = false,
}: {
  text: string;
  scale: TerminalScale;
  onScaleChange: (scale: TerminalScale) => void;
  /**
   * Types into the session behind the scrape. Absent leaves the preview read-only, which is the
   * right default anywhere the pty is not already attached — see {@link useTerminalPane} for the
   * caveat about which pane the keys land in.
   */
  onInput?: (data: string) => void;
  /** Raised while that field has the keyboard, so the screen can give it the room. */
  onInputFocusChange?: (focused: boolean) => void;
  /**
   * Whether the input strip is the last thing on the screen and so owes the home indicator its
   * room. Only true when the footer below it has nothing to say, which for a pane Crook is merely
   * observing is the usual case.
   */
  bottomInset?: boolean;
  /**
   * How many characters fit here at readable size, so the session can be reflowed to match.
   * Reported from this component because this is the box that has to hold the result.
   */
  onGeometry?: (geometry: { cols: number; rows: number }) => void;
  /**
   * Take the whole body instead of a fixed box inside the message column: the scrape meets the
   * header and the footer directly, with no gutter above or below and no borders to draw the
   * modal's own edges twice.
   */
  fill?: boolean;
}) {
  const ref = useRef<HTMLPreElement>(null);
  const spans = useMemo(() => parseAnsi(text), [text]);
  // The newest rows are at the bottom, so every new scrape has to re-pin the scroll; a box left
  // where it was shows stale rows while the terminal moves on. Sizing happens in the same pass,
  // before paint, so a wider scrape never flashes at the old size.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `text` is the signal, not an input.
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    element.style.fontSize = `${MAX_TERMINAL_FONT_PX}px`;
    if (scale === 'fit') {
      // One measurement is enough: glyph advance is linear in font size for a monospace face, so
      // the overflow ratio at the largest size gives the size that just fits. Padding is in both
      // widths and does not scale, so discount it from each rather than letting it skew the ratio.
      const available = element.clientWidth - TERMINAL_PADDING_PX;
      const widest = element.scrollWidth - TERMINAL_PADDING_PX;
      if (widest > available && available > 0) {
        const fitted = Math.floor(MAX_TERMINAL_FONT_PX * (available / widest) * 10) / 10;
        element.style.fontSize = `${Math.max(fitted, MIN_TERMINAL_FONT_PX)}px`;
      }
    }
    element.scrollTop = element.scrollHeight;
  }, [text, scale]);

  /**
   * What this box holds, in characters, at the size a reader can actually read.
   *
   * Measured against a probe rather than derived from the scrape: the scrape's own width is the
   * thing being corrected, so using it to decide the correction would just perpetuate whatever
   * shape the session already had.
   */
  useEffect(() => {
    const element = ref.current;
    if (!element || !onGeometry) return;
    const measure = () => {
      const probe = document.createElement('span');
      probe.textContent = 'M'.repeat(20);
      probe.style.cssText = 'position:absolute;visibility:hidden;white-space:pre';
      probe.style.font = getComputedStyle(element).font;
      probe.style.fontSize = `${MAX_TERMINAL_FONT_PX}px`;
      element.appendChild(probe);
      const advance = probe.getBoundingClientRect().width / 20;
      probe.remove();
      if (!(advance > 0)) return;
      const cols = Math.floor((element.clientWidth - TERMINAL_PADDING_PX) / advance);
      const rows = Math.floor(element.clientHeight / (MAX_TERMINAL_FONT_PX * TERMINAL_LINE_HEIGHT));
      // The wire rejects a degenerate geometry anyway; catching it here keeps a box that has not
      // been laid out yet from being reported as a real measurement.
      if (cols >= 2 && rows >= 2) onGeometry({ cols, rows });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [onGeometry]);
  return (
    <div className={fill ? 'relative flex min-h-0 flex-1 flex-col' : 'relative -mx-3.5'}>
      {/*
        The scrape's own bar, in the terminal's colours rather than the app's:
        below this line the pixels belong to the machine, and saying so is the
        difference between reading a terminal and reading Crook.
      */}
      <div className="flex shrink-0 items-center gap-2.5 border-b border-term-line bg-term px-3.5 py-2">
        <span className={`flex-1 ${PATH} text-faint`}>RAW TERMINAL</span>
        <Chip
          onClick={() => onScaleChange(scale === 'fit' ? 'actual' : 'fit')}
          title={
            scale === 'fit'
              ? 'show the terminal at readable size'
              : 'fit the terminal to the screen'
          }
          className="border-[#16202A] text-faint"
        >
          {scale === 'fit' ? 'FIT' : 'ACTUAL'}
        </Chip>
      </div>
      <pre
        ref={ref}
        aria-live="polite"
        className={`no-scrollbar overflow-auto whitespace-pre bg-term px-3 py-3 font-mono leading-[1.65] text-term-text ${
          fill ? 'min-h-0 flex-1' : 'h-[min(60dvh,32rem)] border-b border-term-line'
        }`}
      >
        {spans.map((span, index) => (
          <span
            // Runs have no identity of their own and the whole scrape is replaced together, so
            // position is the only key there is.
            // biome-ignore lint/suspicious/noArrayIndexKey: runs are positional by nature.
            key={index}
            style={{
              ...(span.style.color ? { color: span.style.color } : {}),
              ...(span.style.background ? { backgroundColor: span.style.background } : {}),
              ...(span.style.bold ? { fontWeight: 600 } : {}),
              ...(span.style.dim ? { opacity: 0.6 } : {}),
              ...(span.style.italic ? { fontStyle: 'italic' } : {}),
              ...(span.style.underline ? { textDecoration: 'underline' } : {}),
            }}
          >
            {span.text}
          </span>
        ))}
      </pre>
      {onInput ? (
        <TerminalInput
          onInput={onInput}
          inset={bottomInset}
          {...(onInputFocusChange ? { onFocusChange: onInputFocusChange } : {})}
        />
      ) : null}
    </div>
  );
}

/**
 * A line and four keys, for answering the TUI above it.
 *
 * Enough to get past a prompt from a phone and no more: a text line, the two arrows a menu needs,
 * Enter for the confirmations that only want one, and Esc to back out of the menu that was opened
 * by mistake. Left and right are not here — a phone answers prompts and picks list items, and the
 * text line already moves the caret. Stopping the agent is {@link ControlButton}'s, so there is no
 * Ctrl-C.
 *
 * In the terminal's colours because it belongs to the terminal — the pixels below the scrape's bar
 * are the machine's, and a Crook-coloured composer here would claim the keys go somewhere else.
 *
 * Nothing is echoed locally. Above a scrape that is polled, what was typed appears a beat later,
 * when the pty has actually taken it; above a live emulator it appears as fast as the pty echoes
 * it. Either way the terminal says what the terminal's state is, and drawing it sooner would be
 * Crook guessing.
 *
 * Kept for the emulator as much as for the scrape: a soft keyboard has no esc, no arrows and often
 * no return worth trusting, which is the whole reason these four keys exist. Against a live pty
 * they are the real byte sequences going into the pane.
 */
function TerminalInput({
  onInput,
  onFocusChange,
  inset = false,
}: {
  onInput: (data: string) => void;
  onFocusChange?: (focused: boolean) => void;
  inset?: boolean;
}) {
  const [line, setLine] = useState('');
  const [composing, setComposing] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const submit = () => {
    onInput(terminalSubmission(line));
    setLine('');
    // The line is gone, so the keyboard covering half the terminal is now covering it for nothing —
    // and the answer that was just sent is the thing the reader wants to watch land. It folds away
    // with the keyboard, and the pencil brings both back for the next one.
    setComposing(false);
    field.current?.blur();
  };
  return (
    <div
      className={`flex shrink-0 items-end gap-1.5 border-t border-term-line bg-term px-3 py-2 ${
        inset ? 'pb-[max(var(--safe-bottom),0.5rem)]' : ''
      }`}
    >
      <button
        type="button"
        onClick={() => {
          const next = !composing;
          setComposing(next);
          // Focused here rather than in an effect on `composing`, and the field is collapsed rather
          // than unmounted for the same reason: a phone only raises its keyboard for a focus that
          // happens inside the tap that asked for it. Anything later is a field that looks ready
          // and takes no typing — which is precisely how this strip read before.
          if (next) field.current?.focus();
          else field.current?.blur();
        }}
        title="compose text"
        aria-label="compose text"
        aria-pressed={composing}
        className={`rounded-md border border-term-line px-2.5 py-1.5 ${
          composing ? 'text-term-text' : 'text-faint'
        }`}
      >
        <ComposeIcon className="h-4 w-4" />
      </button>
      {/*
        The composer's field, in the terminal's clothes, folded away until it is asked for.

        A real keyboard into a real pty is the ordinary way to answer the terminal above, so a text
        line sitting open all the time was spending a strip of a small screen on the exception: a
        pasted stack trace, or a paragraph worth seeing whole before it is committed to a TUI that
        takes each character as it arrives. Kept mounted at zero width so the tap that opens it can
        also focus it.

        16px exactly, and not one pixel less: Safari zooms the page into any field it is asked to
        focus below that, and the zoom does not come back out — so a smaller, better-proportioned
        line here costs the reader the whole layout the moment they answer a prompt.
      */}
      <div className={`flex min-w-0 ${composing ? 'flex-1' : 'w-0 overflow-hidden'}`}>
        <GrowingField
          value={line}
          onChange={setLine}
          onSubmit={submit}
          maxLines={5}
          fieldRef={field}
          placeholder="compose text"
          label="Compose text"
          enterKeyHint="send"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          {...(onFocusChange ? { onFocusChange } : {})}
          className="bg-transparent py-1 font-mono text-[16px] leading-[1.35] text-term-text outline-none placeholder:text-faint"
        />
      </div>
      {/*
        The keys a TUI wants and a phone keyboard does not have. They take no focus of their own:
        a press that moves focus into the terminal is a press that raises the keyboard over the
        thing the key was pressed to watch — answering a prompt with ⏎ and getting a keyboard for
        it is the whole reason these buttons exist. Prevented on pointer-down, which is when the
        browser decides where focus goes, so whatever had it keeps it: the compose field mid-line,
        or nothing at all, in which case nothing comes up.
      */}
      <div className="ml-auto flex items-end gap-1.5">
        {TERMINAL_KEYS.map(({ label, name, sequence }) => (
          <button
            key={name}
            type="button"
            onPointerDown={event => event.preventDefault()}
            onClick={() => onInput(sequence)}
            title={name}
            aria-label={name}
            className="rounded-md border border-term-line px-2.5 py-1.5 font-mono text-xs text-faint"
          >
            {label}
          </button>
        ))}
      </div>
    </div>
  );
}

/** The bytes a TUI reads as these keys. Exported so what the buttons send can be pinned. */
export const TERMINAL_KEYS = [
  { label: '⏎', name: 'enter', sequence: '\r' },
  { label: '↑', name: 'up', sequence: '\x1b[A' },
  { label: '↓', name: 'down', sequence: '\x1b[B' },
  { label: 'esc', name: 'escape', sequence: '\x1b' },
] as const;

/**
 * What a submitted line puts on the wire.
 *
 * The carriage return is the whole point — a TUI waiting on a prompt does nothing with the text
 * until the Enter arrives. An empty line is therefore a bare Enter, which is what a yes/no
 * confirmation is usually waiting for and is the cheapest thing to offer for it.
 */
export function terminalSubmission(line: string): string {
  return `${line}\r`;
}

/**
 * What the footer row has to say about this conversation, or nothing.
 *
 * Read twice — once to draw the row and once to decide whether the footer exists at all — so the
 * two can never disagree and leave an empty bordered strip along the bottom of the screen.
 *
 * The status word is not in here: it moved to the header, where it is beside the name of the thing
 * it describes and stays put while the keyboard is up.
 */
function conversationFacts(conversation: Conversation) {
  const usage = conversation.features.includes('usage') ? conversation.tokens : null;
  const model = conversation.features.includes('model') ? conversation.model : null;
  const cost = usage?.cost_usd ?? null;
  const gauge =
    usage && usage.context_used !== null && usage.context_limit !== null
      ? { used: usage.context_used, limit: usage.context_limit }
      : null;
  return { model, cost, gauge, any: model !== null || cost !== null || gauge !== null };
}

/**
 * The gauge under the composer: what is answering this conversation and what it has spent.
 *
 * A row of machine strings, so it is mono and small and sits at the very bottom
 * — it is reference, not news, and none of it should ever pull the eye away from
 * the transcript.
 */
function ConversationStatus({ node }: { node: ConversationNode }) {
  const { model, cost, gauge, any } = conversationFacts(node.conversation);
  if (!any) return null;
  return (
    <div className={`flex items-center gap-2.5 ${LABEL}`}>
      {model ? <span className="truncate">{model}</span> : null}
      <span className="flex-1" />
      {gauge ? <ContextGauge used={gauge.used} limit={gauge.limit} /> : null}
      {cost !== null ? <span className="truncate">${cost.toFixed(4)}</span> : null}
    </div>
  );
}

/**
 * How full the context window is.
 *
 * The raw pair of numbers was arithmetic homework — the question being asked is
 * "how much room is left", and only the percentage answers it. The counts stay
 * behind it because "68%" of an unknown window is not actionable either, and
 * they are what you quote when deciding whether to start a fresh conversation.
 *
 * It goes amber at four fifths, which is roughly where a long turn stops fitting
 * and is the last point at which starting over is cheap.
 */
function ContextGauge({ used, limit }: { used: number; limit: number }) {
  if (limit <= 0) return null;
  const percent = Math.min(100, Math.round((used / limit) * 100));
  return (
    <span className={`truncate ${percent >= 80 ? 'text-stop' : 'text-faint'}`}>
      {percent}% · {thousands(used)}/{thousands(limit)}
    </span>
  );
}

function thousands(value: number): string {
  return value >= 1000 ? `${Math.round(value / 1000)}k` : `${value}`;
}

function SubagentDrawer({
  count,
  needsAttention,
  className,
  children,
}: {
  count: number;
  needsAttention: boolean;
  className?: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (needsAttention) setOpen(true);
  }, [needsAttention]);
  return (
    <div className={`shrink-0 border-t border-line ${className ?? ''}`}>
      <button
        type="button"
        onClick={() => setOpen(value => !value)}
        className="flex w-full items-center gap-2.5 px-3.5 py-2.5 text-left"
      >
        <span
          className={`shrink-0 rounded-md border px-2 py-0.5 font-mono text-[10.5px] ${
            needsAttention ? 'border-stop bg-stop font-bold text-bg' : 'border-border text-muted'
          }`}
        >
          {count}
        </span>
        <span className="min-w-0 flex-1 truncate font-mono text-[10.5px] tracking-[0.09em] text-muted">
          SUBAGENT{count === 1 ? '' : 'S'}
          {needsAttention ? ' · WAITING ON A PERMISSION' : ''}
        </span>
        <ChevronDownIcon
          className={`h-4 w-4 text-faint transition-transform ${open ? 'rotate-180' : ''}`}
        />
      </button>
      {open ? (
        <div className="no-scrollbar max-h-[45dvh] overflow-auto px-3.5 pb-3">{children}</div>
      ) : null}
    </div>
  );
}

function countDescendants(node: ConversationNode): number {
  return node.children.reduce((count, child) => count + 1 + countDescendants(child), 0);
}

function hasPendingPermission(nodes: ConversationNode[]): boolean {
  return nodes.some(
    node =>
      node.pending_permissions.length > 0 ||
      node.pending_questions.length > 0 ||
      hasPendingPermission(node.children),
  );
}

function findConversationNode(
  node: ConversationNode,
  conversationId: ConversationId,
): ConversationNode | null {
  if (node.conversation.id === conversationId) return node;
  for (const child of node.children) {
    const match = findConversationNode(child, conversationId);
    if (match) return match;
  }
  return null;
}
