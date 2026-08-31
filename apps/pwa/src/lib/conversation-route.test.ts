import { describe, expect, it } from 'vitest';
import { conversationIdFromPath, conversationPath } from './conversation-route';

describe('conversation routes', () => {
  it('round-trips opaque conversation IDs', () => {
    const id = 'opaque/id with spaces';

    expect(conversationIdFromPath(conversationPath(id))).toBe(id);
  });

  it('accepts only a complete conversation route', () => {
    expect(conversationIdFromPath('/c/conversation/')).toBe('conversation');
    expect(conversationIdFromPath('/')).toBeNull();
    expect(conversationIdFromPath('/c/')).toBeNull();
    expect(conversationIdFromPath('/c/conversation/more')).toBeNull();
    expect(conversationIdFromPath('/c/%')).toBeNull();
  });
});
