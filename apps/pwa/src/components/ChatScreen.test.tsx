import type { Conversation, TokenUsage } from '@crook/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ChatConnectionState } from '../lib/conversation-transport';
import type { ConversationNode } from '../lib/conversations';
import { ChatScreen, TERMINAL_KEYS, terminalSubmission } from './ChatScreen';

const now = Date.now();

function conversation(overrides: Partial<Conversation> = {}): Conversation {
  return {
    id: 'root',
    parent_id: null,
    root_id: 'root',
    depth: 0,
    presentation: { label: 'Agent', icon: null },
    title: 'Cached conversation',
    subtitle: null,
    agent: 'claude',
    cwd: '/workspace',
    status: 'idle',
    attention: null,
    model: null,
    tokens: null,
    features: ['prompt.text'],
    control: { owner: 'herdr', state: 'active', target: null, available_targets: ['crook'] },
    created_at: now,
    updated_at: now,
    seq: 1,
    ...overrides,
  };
}

function node(overrides: Partial<Conversation> = {}): ConversationNode {
  return {
    conversation: conversation(overrides),
    parts: [],
    pending_permissions: [],
    pending_questions: [],
    permission_responses: {},
    pending_prompts: [],
    children: [],
    cursor: 1,
    truncated_before_seq: null,
  };
}

function usage(overrides: Partial<TokenUsage> = {}): TokenUsage {
  return {
    input: 0,
    output: 0,
    cache_read: 0,
    cache_write: 0,
    context_used: 136_192,
    context_limit: 200_000,
    cost_usd: null,
    ...overrides,
  };
}

function render(tree: ConversationNode, connection: ChatConnectionState = 'connected') {
  return renderToStaticMarkup(
    <ChatScreen
      config={{ baseUrl: 'http://gateway.test', token: 'token' }}
      tree={tree}
      selectedId="root"
      loading={false}
      error={null}
      showDiagnostics={false}
      mutationsEnabled={false}
      connection={connection}
      actions={{} as unknown as Parameters<typeof ChatScreen>[0]['actions']}
      onDismiss={() => {}}
    />,
  );
}

/*
 * Named the way the board names it, so opening a row does not read as landing somewhere else.
 */
describe('what the bar calls the conversation', () => {
  it('leads with the space and puts the summary under it', () => {
    const markup = render(node({ cwd: '/home/you/projects/crook', title: 'fixing the rail' }));
    expect(markup).toContain('>crook</span>');
    expect(markup.indexOf('crook</span>')).toBeLessThan(markup.indexOf('fixing the rail'));
    expect(markup).toContain('text-muted">fixing the rail');
  });

  it('falls back to the summary for an agent with nowhere to be', () => {
    expect(render(node({ cwd: null, title: 'no space' }))).toContain('>no space</span>');
  });
});

/*
 * A connected transcript says nothing about being connected. The state that stranded a phone was
 * the opposite one: the app open on a cached copy, every control disabled, and — because this
 * screen covers the app header — nothing anywhere on it naming the reason.
 */
describe('whether the chat says it is live', () => {
  it('says nothing while the socket is up', () => {
    const markup = render(node());
    expect(markup).not.toContain('gateway');
  });

  it('says it is reconnecting while the socket is coming back', () => {
    expect(render(node(), 'connecting')).toContain('Reconnecting to the gateway…');
  });

  it('says it cannot reach the gateway rather than promising a sync', () => {
    // The apostrophe comes back HTML-escaped, so the assertion starts after it.
    expect(render(node(), 'disconnected')).toContain(
      'reach the gateway — showing the last synced copy.',
    );
  });
});

/*
 * The question the reader is actually asking of this row is "how much room is left", and two raw
 * counts made them do the division. The counts stay, behind the answer, because a percentage of an
 * unrecorded window size is not something you can act on either.
 */
describe('the context gauge under the composer', () => {
  it('says how full the window is, with the counts behind it', () => {
    const markup = render(node({ features: ['prompt.text', 'usage'], tokens: usage() }));
    expect(markup).toContain('68%');
    expect(markup).toContain('136k/200k');
  });

  it('warns once the window is nearly spent', () => {
    const markup = render(
      node({ features: ['prompt.text', 'usage'], tokens: usage({ context_used: 170_000 }) }),
    );
    expect(markup).toContain('85%');
    expect(markup).toContain('text-stop');
  });

  // A gauge needs a denominator. Guessing one is worse than saying nothing, since the reader has no
  // way to tell an invented 200k from a measured one.
  it('says nothing when the provider never reported a limit', () => {
    const markup = render(
      node({ features: ['prompt.text', 'usage'], tokens: usage({ context_limit: null }) }),
    );
    expect(markup).not.toContain('136k');
  });

  it('says nothing when the provider does not report usage at all', () => {
    const markup = render(node({ tokens: usage() }));
    expect(markup).not.toContain('68%');
  });
});

/*
 * A pane Crook is only observing is all terminal, and the terminal is what the reader came for: it
 * has to reach the bottom edge of the window. What was holding it up was the reference row — model,
 * spend, context — which has nothing to say about a conversation with no turns in it, and which
 * hides itself while the keyboard is up, resizing the pane on every tap into it.
 */
describe('a screen that is nothing but a terminal', () => {
  const pane = () =>
    node({
      features: ['usage', 'model'],
      model: 'claude-opus-4',
      tokens: usage(),
      terminal_preview: '$ ',
    });

  it('gives the terminal the bottom edge rather than a row of reference', () => {
    const markup = render(pane());
    expect(markup).not.toContain('68%');
    expect(markup).not.toContain('claude-opus-4');
  });

  it('still shows them once the conversation has a transcript around the terminal', () => {
    const tree = pane();
    const markup = render({
      ...tree,
      parts: [
        {
          id: 'p1',
          conversation_id: 'root',
          message_id: null,
          role: 'assistant',
          seq: 1,
          created_at: now,
          updated_at: now,
          streaming: false,
          type: 'text',
          text: 'Hello',
          format: 'plain',
          language: null,
        },
      ],
    });
    expect(markup).toContain('68%');
    expect(markup).toContain('claude-opus-4');
  });
});

/*
 * There is no DOM in this suite, so these pin the bytes the controls are built from rather than
 * simulating the tap. What goes on the wire is the part worth pinning: a missing carriage return
 * leaves the answer sitting unsent in the TUI's prompt, and a wrong CSI moves the wrong way.
 */
describe('what the terminal input strip sends', () => {
  it('ends a submitted line with the carriage return the TUI is waiting on', () => {
    expect(terminalSubmission('yes')).toBe('yes\r');
  });

  it('sends a bare Enter for an empty line', () => {
    expect(terminalSubmission('')).toBe('\r');
  });

  it('sends the right bytes for each key', () => {
    expect(Object.fromEntries(TERMINAL_KEYS.map(key => [key.name, key.sequence]))).toEqual({
      up: '\x1b[A',
      down: '\x1b[B',
      escape: '\x1b',
      enter: '\r',
    });
  });
});
