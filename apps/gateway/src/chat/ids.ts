import { createHash, randomBytes } from 'node:crypto';
import type { ConversationId } from '@crook/shared';

const ID_BYTES = 18;

function deterministicId(domain: string, ...values: string[]): ConversationId {
  const hash = createHash('sha256');
  hash.update(`crook-chat-v2\0${domain}\0`);
  for (const value of values) {
    hash.update(`${Buffer.byteLength(value)}:`);
    hash.update(value);
  }
  return `c_${hash.digest('base64url').slice(0, 24)}`;
}

export function subagentConversationId(
  rootId: ConversationId,
  nativeChildId: string,
): ConversationId {
  return deterministicId('subagent', rootId, nativeChildId);
}

export function newConversationId(): ConversationId {
  return `c_${randomBytes(ID_BYTES).toString('base64url')}`;
}

export function newPartId(): string {
  return `p_${randomBytes(ID_BYTES).toString('base64url')}`;
}
