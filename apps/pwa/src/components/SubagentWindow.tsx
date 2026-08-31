import type { PermissionResponse } from '@crook/shared';
import { useEffect, useState } from 'react';
import type { ConversationNode } from '../lib/conversations';
import { ChatParts, lastActivity } from './ChatParts';
import { IconButton } from './IconButton';
import { ChevronDownIcon, CloseIcon } from './icons';
import { PermissionCard } from './PermissionCard';
import { QuestionCard } from './QuestionCard';
import { LABEL, StateMark } from './rig';

const ANCHOR = 'top-7';
const RAIL = 'left-5';

interface SubagentProps {
  node: ConversationNode;
  onPermission: (
    conversationId: string,
    permissionId: string,
    response: PermissionResponse,
    options?: { text?: string; choice_id?: string },
  ) => void;
  onClose: (conversationId: string) => void;
  onQuestion: (conversationId: string, questionId: string, answers: string[][]) => Promise<void>;
  onOpenConversation?: ((conversationId: string) => void) | undefined;
  readOnly?: boolean | undefined;
}

export function SubagentBranch({
  node,
  onPermission,
  onClose,
  onQuestion,
  onOpenConversation,
  readOnly,
}: SubagentProps) {
  if (node.children.length === 0) return null;
  return (
    <div className="relative flex shrink-0 flex-col self-start">
      <span className={`absolute left-0 ${ANCHOR} h-px w-5 bg-border`} />
      {node.children.map((child, index) => (
        <SubagentRow
          key={child.conversation.id}
          node={child}
          isFirst={index === 0}
          isLast={index === node.children.length - 1}
          onPermission={onPermission}
          onClose={onClose}
          onQuestion={onQuestion}
          onOpenConversation={onOpenConversation}
          readOnly={readOnly}
        />
      ))}
    </div>
  );
}

function SubagentRow({
  node,
  isFirst,
  isLast,
  onPermission,
  onClose,
  onQuestion,
  onOpenConversation,
  readOnly,
}: SubagentProps & { isFirst: boolean; isLast: boolean }) {
  const spine = isFirst
    ? { top: '1.75rem', bottom: isLast ? undefined : 0, height: isLast ? 0 : undefined }
    : { top: 0, bottom: isLast ? undefined : 0, height: isLast ? '1.75rem' : undefined };
  return (
    <div className="relative flex items-start pl-10">
      <span className={`absolute ${RAIL} w-px bg-border`} style={spine} />
      <span className={`absolute ${RAIL} ${ANCHOR} h-px w-5 bg-border`} />
      <SubagentCard
        node={node}
        onPermission={onPermission}
        onClose={onClose}
        onQuestion={onQuestion}
        onOpenConversation={onOpenConversation}
        readOnly={readOnly}
      />
      <SubagentBranch
        node={node}
        onPermission={onPermission}
        onClose={onClose}
        onQuestion={onQuestion}
        onOpenConversation={onOpenConversation}
        readOnly={readOnly}
      />
    </div>
  );
}

export function SubagentStack({
  node,
  onPermission,
  onClose,
  onQuestion,
  onOpenConversation,
  readOnly,
}: SubagentProps) {
  const descendants = flattenBranch(node);
  if (descendants.length === 0) return null;
  return (
    <div className="flex flex-col gap-2">
      {descendants.map(({ node: child, depth }) => (
        <div key={child.conversation.id} style={{ paddingLeft: `${depth * 0.75}rem` }}>
          {depth > 0 ? (
            <span className={`mb-1 block truncate ${LABEL}`}>
              subagent depth {child.conversation.depth}
            </span>
          ) : null}
          <SubagentCard
            node={child}
            className="w-full"
            onPermission={onPermission}
            onClose={onClose}
            onQuestion={onQuestion}
            onOpenConversation={onOpenConversation}
            readOnly={readOnly}
          />
        </div>
      ))}
    </div>
  );
}

function flattenBranch(
  node: ConversationNode,
  depth = 0,
): { node: ConversationNode; depth: number }[] {
  return node.children.flatMap(child => [
    { node: child, depth },
    ...flattenBranch(child, depth + 1),
  ]);
}

function SubagentCard({
  node,
  className = 'my-1.5 w-80',
  onPermission,
  onClose,
  onQuestion,
  onOpenConversation,
  readOnly = false,
}: SubagentProps & { className?: string }) {
  const conversation = node.conversation;
  const needsAttention = node.pending_permissions.length > 0 || node.pending_questions.length > 0;
  const [expanded, setExpanded] = useState(needsAttention);
  const busy = conversation.status === 'working' || conversation.status === 'starting';
  useEffect(() => {
    if (needsAttention) setExpanded(true);
  }, [needsAttention]);
  return (
    <div
      className={`flex ${className} shrink-0 flex-col overflow-hidden rounded-[10px] border bg-surface ${
        needsAttention ? 'border-stop/40' : busy ? 'border-edge' : 'border-border'
      }`}
    >
      <div className="flex h-11 items-center gap-2.5 px-3">
        <StateMark status={conversation.status} attention={conversation.attention} />
        <button
          type="button"
          onClick={() => setExpanded(value => !value)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          <span className="min-w-0 truncate text-[13px] font-semibold text-text">
            {conversation.title || conversation.presentation.label}
          </span>
          {conversation.agent ? (
            <span className={`shrink-0 ${LABEL}`}>{conversation.agent}</span>
          ) : null}
        </button>
        <IconButton
          icon={ChevronDownIcon}
          label={expanded ? 'collapse subagent' : 'expand subagent'}
          size="sm"
          tone="ghost"
          iconClassName={expanded ? 'rotate-180 transition-transform' : 'transition-transform'}
          onClick={() => setExpanded(value => !value)}
        />
        {!readOnly && conversation.features.includes('close') ? (
          <IconButton
            icon={CloseIcon}
            label="close subagent"
            size="sm"
            tone="ghost"
            onClick={() => onClose(conversation.id)}
          />
        ) : null}
      </div>
      {expanded ? (
        <div className="no-scrollbar flex max-h-96 flex-col gap-2.5 overflow-auto border-t border-line px-3 py-3">
          {node.parts.length === 0 ? (
            <p className="text-[11px] text-dim">No output yet.</p>
          ) : (
            <ChatParts
              parts={node.parts}
              actions={onOpenConversation ? { onOpenConversation } : undefined}
            />
          )}
          {node.pending_permissions.map(permission => (
            <PermissionCard
              key={permission.id}
              permission={permission}
              response={node.permission_responses[permission.permission_id]}
              inset
              disabled={readOnly}
              disabledLabel="Read-only while the conversation updates."
              onRespond={(response, options) =>
                onPermission(conversation.id, permission.permission_id, response, options)
              }
            />
          ))}
          {node.pending_questions.map(question => (
            <QuestionCard
              key={question.id}
              question={question}
              inset
              disabled={readOnly || conversation.control?.owner !== 'crook'}
              disabledLabel={
                conversation.control?.owner === 'herdr'
                  ? 'Respond in Herdr.'
                  : 'Read-only while the conversation updates.'
              }
              onSubmit={(questionId, answers) => onQuestion(conversation.id, questionId, answers)}
            />
          ))}
        </div>
      ) : (
        <div className="border-t border-line px-3 py-2">
          <p className="line-clamp-2 text-[11.5px] leading-relaxed text-dim">
            {needsAttention
              ? 'Waiting for a response…'
              : lastActivity(node.parts, conversation.status)}
          </p>
        </div>
      )}
    </div>
  );
}
