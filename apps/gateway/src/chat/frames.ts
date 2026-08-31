import {
  type ChatFrame,
  type Conversation,
  type ConversationId,
  chatFrameSchema,
} from '@crook/shared';

const CHAT_PROTOCOL_VERSION = 3;

export function helloFrame(epoch: string): ChatFrame {
  return {
    type: 'gateway.hello',
    protocol: CHAT_PROTOCOL_VERSION,
    features: ['chat.v3'],
    epoch,
  };
}

export function listFrame(conversations: Conversation[]): ChatFrame {
  return { type: 'gateway.chat.list', conversations };
}

export function conversationFrame(conversation: Conversation): ChatFrame {
  return { type: 'gateway.chat.conversation', conversation };
}

export function removedFrame(conversationId: ConversationId, reason: 'closed' | 'gone'): ChatFrame {
  return { type: 'gateway.chat.removed', conversation_id: conversationId, reason };
}

export function partsFrame(
  conversationId: ConversationId,
  cursor: number,
  parts: Extract<ChatFrame, { type: 'gateway.chat.parts' }>['parts'],
): ChatFrame {
  return { type: 'gateway.chat.parts', conversation_id: conversationId, cursor, parts };
}

export function resetFrame(conversationId: ConversationId): ChatFrame {
  return { type: 'gateway.chat.reset', conversation_id: conversationId };
}

export function syncedFrame(
  requestId: string,
  rootId: ConversationId,
  epoch: string,
  cursors: Record<ConversationId, number>,
): ChatFrame {
  return {
    type: 'gateway.chat.synced',
    request_id: requestId,
    root_id: rootId,
    epoch,
    cursors,
  };
}

export function serializeChatFrame(frame: ChatFrame): string {
  return JSON.stringify(chatFrameSchema.parse(frame));
}
