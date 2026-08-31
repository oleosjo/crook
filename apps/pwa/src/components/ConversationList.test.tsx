import type { ChatStatus, Conversation } from '@crook/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { age, ConversationList } from './ConversationList';

const now = Date.now();

function conversation(
  id: string,
  status: ChatStatus,
  overrides: Partial<Conversation> = {},
): Conversation {
  return {
    id,
    parent_id: null,
    root_id: id,
    depth: 0,
    presentation: { label: 'Agent', icon: null },
    title: id,
    subtitle: null,
    agent: 'claude',
    cwd: '/workspace',
    status,
    attention: null,
    model: null,
    tokens: null,
    features: [],
    control: null,
    created_at: now,
    updated_at: now - 240_000,
    seq: 1,
    ...overrides,
  } as Conversation;
}

function render(conversations: Conversation[]) {
  return renderToStaticMarkup(
    <ConversationList conversations={conversations} onOpen={() => {}} onClose={() => {}} />,
  );
}

describe('ConversationList', () => {
  it('separates the agents still moving from the ones at rest', () => {
    const markup = render([conversation('busy', 'working'), conversation('spent', 'done')]);
    expect(markup).toContain('Resting');
    expect(markup.indexOf('busy')).toBeLessThan(markup.indexOf('Resting'));
    expect(markup.indexOf('Resting')).toBeLessThan(markup.indexOf('spent'));
  });

  it('reads a stopped agent by shape before colour', () => {
    const markup = render([conversation('stuck', 'blocked', { attention: 'permission' })]);
    expect(markup).toContain('aria-label="stopped, needs you"');
    expect(markup).toContain('▲');
  });

  it('names the row for the space, with the summary under it', () => {
    const markup = render([
      conversation('busy', 'working', {
        cwd: '/home/you/projects/crook',
        title: 'fixing the rail',
      }),
    ]);
    expect(markup).toContain('crook');
    expect(markup).not.toContain('/home/you/projects/crook<');
    expect(markup.indexOf('crook')).toBeLessThan(markup.indexOf('fixing the rail'));
    expect(markup).toContain('text-muted">fixing the rail');
  });

  it('falls back to the summary for an agent with nowhere to be', () => {
    const markup = render([conversation('adrift', 'working', { cwd: null, title: 'no space' })]);
    expect(markup).toContain('no space');
  });

  /*
   * Whether the board is live is the header's job to say, once. The row's job is
   * when the agent last moved, which a dropped socket does not make unknown.
   */
  it('says how long ago each agent moved', () => {
    const markup = render([conversation('quiet', 'idle')]);
    expect(markup).toContain('4m');
  });
});

describe('age', () => {
  it('says how long ago in at most three characters', () => {
    expect(age(now - 5_000, now)).toBe('5s');
    expect(age(now - 240_000, now)).toBe('4m');
    expect(age(now - 7_200_000, now)).toBe('2h');
    expect(age(now - 172_800_000, now)).toBe('2d');
  });

  it('never counts backwards from a clock that disagrees with the gateway', () => {
    expect(age(now + 60_000, now)).toBe('0s');
  });
});
