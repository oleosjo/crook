import { describe, expect, it } from 'vitest';
import { newConversationId, newPartId, subagentConversationId } from './ids';

describe('conversation IDs', () => {
  it('keeps a subagent stable within its public root', () => {
    const first = subagentConversationId('root-a', 'child-a');

    expect(subagentConversationId('root-a', 'child-a')).toBe(first);
    expect(subagentConversationId('root-b', 'child-a')).not.toBe(first);
  });

  it('allocates opaque gateway-owned IDs', () => {
    expect(newConversationId()).not.toBe(newConversationId());
    expect(newPartId()).toMatch(/^p_[A-Za-z0-9_-]{24}$/);
  });
});
