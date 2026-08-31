import { describe, expect, it } from 'vitest';
import { terminalClientFrameSchema } from './terminal';

const open = (extra: Record<string, unknown> = {}) =>
  terminalClientFrameSchema.safeParse({ type: 'terminal.open', cols: 44, rows: 30, ...extra });

describe('terminal.open', () => {
  it('opens the workspace when nothing else is named', () => {
    expect(open().success).toBe(true);
  });

  it('takes a conversation to attach to', () => {
    const result = open({ conversation_id: 'conv_123' });
    expect(result.success && result.data).toMatchObject({ conversation_id: 'conv_123' });
  });

  it('refuses a pane id, which is not the client to know', () => {
    // The whole point of naming the conversation: pane ids expire while a phone is in a pocket.
    expect(open({ pane_id: 'w6:p1P' }).success).toBe(false);
  });

  it('refuses an empty conversation id rather than falling back to the workspace', () => {
    expect(open({ conversation_id: '' }).success).toBe(false);
  });
});
