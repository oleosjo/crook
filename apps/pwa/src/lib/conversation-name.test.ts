import type { Conversation } from '@crook/shared';
import { describe, expect, it } from 'vitest';
import { conversationName } from './conversation-name';

describe('conversationName', () => {
  it('names an agent for the space it is working in, and keeps the summary underneath', () => {
    const { name, summary } = conversationName(
      conversation({ cwd: '/home/you/projects/crook', title: 'Fixing the indicators' }),
    );
    expect(name).toBe('crook');
    expect(summary).toBe('Fixing the indicators');
  });

  /*
   * The agent's own status line arrives one poll at a time, spinner frame and all, which made the
   * summary flicker on every row — a second working indicator, in the middle of the sentence the
   * reader is trying to read. The circle beside the name is the only thing that says a turn is
   * running.
   */
  it.each([
    ['✻ Cogitating…', 'Cogitating…'],
    ['· Herding files', 'Herding files'],
    ['✽  Thinking about the diff', 'Thinking about the diff'],
    ['⠹ Running tests', 'Running tests'],
    ['◐ Reading rig.tsx', 'Reading rig.tsx'],
  ])('strips the spinner frame from %s', (title, expected) => {
    expect(conversationName(conversation({ title })).summary).toBe(expected);
  });

  it('leaves a title that merely starts with a word alone', () => {
    expect(conversationName(conversation({ title: 'Cogitating…' })).summary).toBe('Cogitating…');
  });

  // A title that was nothing but a spinner leaves no summary rather than a stray space.
  it('drops a summary that was only a spinner', () => {
    expect(conversationName(conversation({ title: '✻ ', presentation: LABEL })).summary).toBe(
      'Agent',
    );
  });
});

const LABEL = { label: 'Agent', icon: null } as const;

function conversation(overrides: Partial<Conversation> = {}): Conversation {
  return {
    id: 'c1',
    parent_id: null,
    root_id: 'c1',
    depth: 0,
    presentation: LABEL,
    title: '',
    subtitle: null,
    agent: null,
    cwd: '/tmp/work',
    status: 'working',
    attention: null,
    model: null,
    tokens: null,
    features: ['prompt.text'],
    created_at: 0,
    updated_at: 0,
    seq: 0,
    ...overrides,
  };
}
