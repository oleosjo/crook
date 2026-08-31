import type { ChatPart, PermissionPart, TextPart } from '@crook/shared';
import { useState } from 'react';
import { Prose } from './Markdown';
import { LABEL, PATH } from './rig';
import { ToolCard, type ToolCardActions } from './ToolCard';

const COLLAPSE_THRESHOLD_LINES = 6;

/*
 * Every part is its own object, tool calls included.
 *
 * Consecutive calls were briefly drawn as one framed run, on the theory that six reads are one
 * thing the agent did. They are not: each call now carries a diff or a result on its face, so a
 * run is six things worth reading separately, and sharing a frame made them a wall to be scrolled
 * past rather than six items to be scanned.
 */
export function ChatParts({
  parts,
  actions,
}: {
  parts: ChatPart[];
  actions?: ToolCardActions | undefined;
}) {
  return parts.map(part => <ChatPartView key={part.id} part={part} actions={actions} />);
}

function ChatPartView({
  part,
  actions,
}: {
  part: ChatPart;
  actions?: ToolCardActions | undefined;
}) {
  switch (part.type) {
    case 'text':
      return <TextPartView part={part} />;
    case 'thinking':
      return <ThinkingPartView part={part} />;
    case 'tool':
      return <ToolCard part={part} actions={actions} />;
    case 'permission':
      return part.state === 'pending' ? null : <ResolvedPermission permission={part} />;
    case 'status':
      // A status is the transcript talking about itself — a compaction, a
      // restart. Centred and small, the way a date divider is: it is a mark in
      // the stream, not a turn in it.
      return <p className={`self-center text-center ${LABEL}`}>{part.text ?? part.event}</p>;
    case 'error':
      return <ErrorPartView part={part} />;
    case 'unknown':
      return (
        <div className="rounded-[10px] border border-border bg-surface px-3 py-2.5">
          <p className={LABEL}>{part.label}</p>
          {part.text ? (
            <p className="mt-1.5 whitespace-pre-wrap text-xs leading-relaxed text-muted">
              {part.text}
            </p>
          ) : null}
        </div>
      );
  }
}

export function lastActivity(parts: ChatPart[], status: string): string {
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const part = parts[index];
    if (!part) continue;
    if (part.type === 'tool') return part.title;
    if (part.type === 'text' && part.text.trim()) return part.text.trim().slice(0, 120);
    if (part.type === 'error') return part.text.slice(0, 120);
    if (part.type === 'status' && part.text) return part.text.slice(0, 120);
  }
  return status === 'working' ? 'Starting…' : 'No output yet';
}

function TextPartView({ part }: { part: TextPart }) {
  if (!part.text.trim()) return null;
  if (part.role === 'user') return <UserBubble text={part.text} pending={false} />;
  if (part.format === 'markdown') return <Prose>{part.text}</Prose>;
  if (part.format === 'code') {
    return (
      <div className="overflow-hidden rounded-[10px] border border-border bg-surface">
        {part.language ? (
          <div className={`border-b border-line px-3 py-1.5 ${LABEL}`}>{part.language}</div>
        ) : null}
        <pre className="overflow-x-auto whitespace-pre p-3 font-mono text-xs leading-relaxed text-body">
          {part.text}
        </pre>
      </div>
    );
  }
  return (
    <p className="whitespace-pre-wrap break-words text-[15px] leading-[1.6] text-prose">
      {part.text}
    </p>
  );
}

/**
 * Thinking, folded shut past a few lines.
 *
 * Deliberately not amber, whatever it used to be: amber means an agent has
 * stopped and needs you, and spending it on a reasoning aside taught the reader
 * to glance past the one colour that is supposed to be unignorable.
 */
function ThinkingPartView({ part }: { part: Extract<ChatPart, { type: 'thinking' }> }) {
  const [expanded, setExpanded] = useState(false);
  if (!part.text.trim()) return null;
  const lines = part.text.split('\n');
  const collapse = lines.length > COLLAPSE_THRESHOLD_LINES;
  const showBody = !collapse || expanded;
  return (
    <div className="border-l-2 border-border pl-3">
      {collapse ? (
        <button
          type="button"
          onClick={() => setExpanded(value => !value)}
          className={`mb-1.5 flex items-center gap-2 ${LABEL}`}
        >
          <span>thinking · {lines.length} lines</span>
          <span className="text-dim">{expanded ? 'hide' : 'show'}</span>
        </button>
      ) : null}
      {showBody ? (
        <div className="italic opacity-70">
          <Prose>{part.text}</Prose>
        </div>
      ) : null}
    </div>
  );
}

function ErrorPartView({ part }: { part: Extract<ChatPart, { type: 'error' }> }) {
  return (
    <div className="flex items-center gap-2.5 rounded-[10px] border border-fail/25 px-3 py-2.5">
      <span aria-hidden="true" className="shrink-0 text-xs text-fail">
        ✕
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-[13.5px] leading-snug text-fail-text">{part.text}</p>
        {part.recoverable ? (
          /* Says what the error is, not what to press: the header's refresh button is gone, and
             the transport re-reads the conversation on its own when the socket comes back. */
          <p className={`mt-0.5 ${PATH} text-fail-text/60`}>
            recoverable · the agent is still there
          </p>
        ) : null}
      </div>
    </div>
  );
}

/** What you said. The one bubble in the app, and the only right-aligned thing in it. */
export function UserBubble({ text, pending = false }: { text: string; pending?: boolean }) {
  return (
    <div className="flex justify-end">
      <div
        className={`max-w-[80%] whitespace-pre-wrap break-words rounded-xl rounded-br-[3px] bg-said px-3.5 py-2.5 text-[14.5px] leading-snug text-said-text ${
          pending ? 'opacity-60' : ''
        }`}
      >
        {text}
      </div>
    </div>
  );
}

function ResolvedPermission({ permission }: { permission: PermissionPart }) {
  const state =
    permission.state === 'answered_elsewhere'
      ? 'Answered elsewhere'
      : permission.state === 'expired'
        ? 'Expired'
        : permission.answered_with
          ? (permission.options.find(option => option.id === permission.answered_with)?.label ??
            'Answered')
          : 'Answered';
  return (
    <p className="rounded-[10px] border border-border px-3 py-2.5 text-[11.5px] text-dim">
      {permission.prompt} · {state}
    </p>
  );
}
