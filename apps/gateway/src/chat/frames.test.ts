import { chatFrameSchema } from '@crook/shared';
import { describe, expect, it } from 'vitest';
import { helloFrame, resetFrame, serializeChatFrame } from './frames';

describe('chat frame builders', () => {
  it('builds schema-valid public frames', () => {
    expect(chatFrameSchema.parse(helloFrame('epoch'))).toEqual(helloFrame('epoch'));
    expect(JSON.parse(serializeChatFrame(resetFrame('conversation')))).toEqual({
      type: 'gateway.chat.reset',
      conversation_id: 'conversation',
    });
  });
});
