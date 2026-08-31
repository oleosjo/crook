import type { ChatStatus, Conversation, ConversationId } from '@crook/shared';
import { useEffect, useState } from 'react';
import { conversationName } from '../lib/conversation-name';
import { resting } from '../lib/herd-summary';
import { IconButton } from './IconButton';
import { MoreIcon } from './icons';
import { LABEL, PATH, railClass, StateMark } from './rig';

interface ConversationListProps {
  conversations: Conversation[];
  /** Subagents the client happens to know about, keyed by the agent that spawned them. */
  subagents?: Record<ConversationId, Conversation[]>;
  onOpen: (conversationId: string) => void;
  onClose: (conversationId: string) => void;
  authoritative?: boolean;
  allowMutations?: boolean;
}

const STATUS_RANK: Record<ChatStatus, number> = {
  blocked: 0,
  error: 1,
  working: 2,
  starting: 3,
  done: 4,
  idle: 5,
  unknown: 6,
};

/**
 * The line under the name for an agent that has stopped.
 *
 * A stopped agent's row is the one row on the board that has to say what it is
 * stopped *on*, because the whole reason to look at the board is to find out
 * whether anything needs you and what for.
 */
const ATTENTION_NOTE: Record<NonNullable<Conversation['attention']>, string> = {
  permission: 'needs permission to continue',
  question: 'asking you a question',
  error: 'stopped on an error',
};

export function ConversationList({
  conversations,
  subagents = {},
  onOpen,
  onClose,
  authoritative = true,
  allowMutations = true,
}: ConversationListProps) {
  /**
   * Which row has its menu open, if any.
   *
   * Ending an agent used to be a bare X on the row, one thumb-width from the row itself and with
   * nothing between a mis-tap and a dead agent. It moves behind a three-dot handle so the
   * destructive action costs a deliberate second tap and says what it does in words.
   */
  const [menuFor, setMenuFor] = useState<string | null>(null);

  useEffect(() => {
    if (menuFor === null) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuFor(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [menuFor]);

  const sorted = [...conversations].sort(
    (left, right) =>
      STATUS_RANK[left.status] - STATUS_RANK[right.status] || right.updated_at - left.updated_at,
  );
  const active = sorted.filter(conversation => !resting(conversation));
  const asleep = sorted.filter(resting);

  if (sorted.length === 0) {
    return (
      <p className="px-4 py-6 text-sm text-muted">
        {authoritative ? 'No conversations running.' : 'Reading the herd…'}
      </p>
    );
  }

  const row = (conversation: Conversation, quiet: boolean) => (
    <Row
      key={conversation.id}
      conversation={conversation}
      subagents={subagents[conversation.id] ?? []}
      quiet={quiet}
      canClose={allowMutations && conversation.features.includes('close')}
      menuOpen={menuFor === conversation.id}
      onToggleMenu={() => setMenuFor(menuFor === conversation.id ? null : conversation.id)}
      onCloseMenu={() => setMenuFor(null)}
      onOpen={onOpen}
      onClose={onClose}
    />
  );

  return (
    <div>
      {active.map(conversation => row(conversation, false))}
      {asleep.length > 0 ? (
        <>
          {/*
            Not a filter and not a fold — the resting agents stay on the board,
            because "nothing came back from the nightly bump" is worth seeing.
            They are just told apart from the ones still moving.
          */}
          <div className="px-3.5 pb-1.5 pt-3.5">
            <span className={LABEL}>Resting</span>
          </div>
          {asleep.map(conversation => row(conversation, true))}
        </>
      ) : null}
    </div>
  );
}

function Row({
  conversation,
  subagents,
  quiet,
  canClose,
  menuOpen,
  onToggleMenu,
  onCloseMenu,
  onOpen,
  onClose,
}: {
  conversation: Conversation;
  subagents: Conversation[];
  quiet: boolean;
  canClose: boolean;
  menuOpen: boolean;
  onToggleMenu: () => void;
  onCloseMenu: () => void;
  onOpen: (conversationId: string) => void;
  onClose: (conversationId: string) => void;
}) {
  const attention = conversation.attention;
  const failed = conversation.status === 'error' || attention === 'error';
  const { name, kind, summary } = conversationName(conversation);
  return (
    <>
      <div
        className={`relative flex border-b border-l-2 border-b-line ${railClass(
          attention,
          conversation.status,
        )} ${quiet ? 'opacity-80' : ''}`}
      >
        {/* Centred down the row rather than pinned to the first line: a row is one to three
            lines tall depending on what the agent wants, and a mark hanging off the top of the
            tall ones read as belonging to the name instead of to the row. */}
        <div className="flex w-[34px] shrink-0 items-center justify-center">
          <StateMark status={conversation.status} attention={attention} />
        </div>
        <button
          type="button"
          onClick={() => onOpen(conversation.id)}
          className="flex min-w-0 flex-1 flex-col gap-1 py-3 pr-3.5 text-left"
        >
          <span className="flex items-baseline gap-2">
            <span className="flex min-w-0 flex-1 items-baseline gap-2">
              <span
                title={conversation.cwd ?? undefined}
                /* A resting agent keeps the full ink and gives up only the weight: it is
                   still a name to read, not a thing being hidden. */
                className={`min-w-0 truncate text-base ${quiet ? 'font-medium' : 'font-semibold'} ${
                  failed ? 'text-[#D9C8C4]' : 'text-text'
                }`}
              >
                {name}
              </span>
              {/*
                Which agent, beside where it is: two agents in the same space are
                one row apart, and the kind is the only thing telling them apart.
              */}
              {kind ? <span className={`shrink-0 ${LABEL}`}>{kind}</span> : null}
            </span>
            {/*
              The age is the truth about the row — it is when the agent last
              moved, and that does not become unknown because the socket dropped.
            */}
            <span className={`shrink-0 ${PATH}`}>{age(conversation.updated_at)}</span>
          </span>
          {/*
            What the agent is doing, under where it is doing it. This is the one grey line a calm
            row gets: the live activity used to have its own line below, and two greys stacked under
            a name is a paragraph, not a row. What it is up to this second is a line the chat itself
            shows; what the turn is *about* is what the board is for.
          */}
          {summary ? <span className="truncate text-[13.5px] text-muted">{summary}</span> : null}
          {attention === 'permission' ? (
            <span className="mt-0.5 truncate rounded-md bg-stop/10 px-2.5 py-[7px] font-mono text-xs text-stop">
              {conversation.subtitle ?? ATTENTION_NOTE.permission}
            </span>
          ) : attention !== null ? (
            <span className={`mt-0.5 truncate text-[13.5px] ${failed ? 'text-fail' : 'text-body'}`}>
              {conversation.subtitle ?? ATTENTION_NOTE[attention]}
            </span>
          ) : null}
        </button>
        {canClose ? (
          <div className="flex items-start pr-2 pt-2.5">
            <IconButton
              icon={MoreIcon}
              label={`actions for ${conversation.title || conversation.presentation.label}`}
              size="sm"
              tone="subtle"
              onClick={onToggleMenu}
            />
          </div>
        ) : null}
        {menuOpen ? (
          <>
            {/* A tap anywhere else puts the menu away, the way a tap outside any popover
                should — without it the only way out is the handle you came in by. */}
            <button
              type="button"
              aria-label="dismiss menu"
              className="fixed inset-0 z-20 cursor-default"
              onClick={onCloseMenu}
            />
            <div className="absolute right-3 top-11 z-30 min-w-40 overflow-hidden rounded-[10px] border border-border bg-surface py-1 shadow-xl shadow-black/60">
              <button
                type="button"
                onClick={() => {
                  onCloseMenu();
                  onClose(conversation.id);
                }}
                className="flex w-full items-center px-3 py-2 text-left text-sm text-fail-text active:bg-border"
              >
                Close agent
              </button>
            </div>
          </>
        ) : null}
      </div>
      {/*
        A subagent is the same row, indented. It is not a different kind of
        thing, and giving it its own card taught the reader that it was.
      */}
      {subagents.map(child => (
        <button
          key={child.id}
          type="button"
          onClick={() => onOpen(child.id)}
          className={`flex w-full border-b border-b-line border-l-2 pl-5 text-left ${railClass(
            child.attention,
            child.status,
          )} ${quiet ? 'opacity-80' : ''}`}
        >
          <span className="flex w-[34px] shrink-0 items-center justify-center">
            <StateMark status={child.status} attention={child.attention} className="opacity-90" />
          </span>
          <span className="flex min-w-0 flex-1 flex-col gap-1 py-2.5 pr-3.5">
            <span className="flex items-baseline gap-2">
              <span className="min-w-0 flex-1 truncate text-[14.5px] font-medium text-[#C3D2CE]">
                ↳ {child.title || child.presentation.label}
              </span>
              <span className={`shrink-0 ${PATH}`}>{age(child.updated_at)}</span>
            </span>
            <span className={`truncate ${PATH}`}>
              subagent{child.subtitle ? ` · ${child.subtitle}` : ''}
            </span>
          </span>
        </button>
      ))}
    </>
  );
}

/**
 * How long ago, in the fewest characters that are still true. Rows are read in a
 * column down the side of the board, so every one of them is at most three
 * characters wide and none of them says "ago".
 */
export function age(timestamp: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - timestamp) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}
