import type { ChatPart, ToolPart } from '@crook/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ChatParts } from './ChatParts';

function tool(id: string, title: string): ToolPart {
  return {
    id,
    conversation_id: 'root',
    message_id: null,
    role: 'assistant',
    seq: 1,
    created_at: 1,
    updated_at: 1,
    streaming: false,
    type: 'tool',
    tool: 'Read',
    call_id: `call-${id}`,
    title,
    input: null,
    output: null,
    error: null,
    status: 'completed',
    started_at: null,
    ended_at: null,
    spawned_conversation_id: null,
  };
}

function text(id: string, body: string): ChatPart {
  return {
    id,
    conversation_id: 'root',
    message_id: null,
    role: 'assistant',
    seq: 1,
    created_at: 1,
    updated_at: 1,
    streaming: false,
    type: 'text',
    text: body,
    format: 'plain',
    language: null,
  };
}

describe('ChatParts', () => {
  // Each call carries its own diff or result now, so a run of them is a list of things to scan
  // rather than one thing that happened — one frame each.
  it('gives every tool call its own card', () => {
    const markup = renderToStaticMarkup(
      <ChatParts parts={[tool('a', 'Read one'), tool('b', 'Read two'), tool('c', 'Read three')]} />,
    );

    expect(markup).toContain('Read one');
    expect(markup).toContain('Read three');
    expect(markup.match(/rounded-\[10px\] border/g)).toHaveLength(3);
  });

  it('renders prose between calls in order', () => {
    const markup = renderToStaticMarkup(
      <ChatParts parts={[tool('a', 'Read one'), text('t', 'and then'), tool('b', 'Read two')]} />,
    );

    expect(markup.indexOf('Read one')).toBeLessThan(markup.indexOf('and then'));
    expect(markup.indexOf('and then')).toBeLessThan(markup.indexOf('Read two'));
  });
});
