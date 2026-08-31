import type { ChatTreeSnapshot, Conversation } from '@crook/shared';
import { describe, expect, it } from 'vitest';
import {
  ChatCache,
  type ChatCacheStorage,
  type ChatCacheStore,
  gatewayCacheScope,
} from './chat-cache';
import type { PendingPrompt } from './conversations';

describe('ChatCache', () => {
  it('isolates every store by gateway scope and never persists the token', async () => {
    const storage = new MemoryStorage();
    const firstScope = await gatewayCacheScope({
      baseUrl: 'https://gateway.example/',
      token: 'first-secret-token',
    });
    const secondScope = await gatewayCacheScope({
      baseUrl: 'https://gateway.example',
      token: 'second-secret-token',
    });
    const first = new ChatCache(firstScope, storage);
    const second = new ChatCache(secondScope, storage);

    await first.writeGateway('epoch-1');
    await first.replaceConversations([conversation('root')]);
    await first.writeSnapshot(snapshot(4));
    await first.writePrompt(prompt('prompt-1'));

    expect(firstScope).not.toBe(secondScope);
    expect(firstScope).not.toContain('first-secret-token');
    expect(JSON.stringify(storage.values())).not.toContain('first-secret-token');
    expect(await second.gateway()).toBeNull();
    expect(await second.conversations()).toEqual([]);
    expect(await second.snapshotForConversation('root')).toBeNull();
    expect(await second.prompts()).toEqual([]);
  });

  it('clears snapshots for only the current scope on an epoch reset', async () => {
    const storage = new MemoryStorage();
    const first = new ChatCache('first', storage);
    const second = new ChatCache('second', storage);
    await first.replaceConversations([conversation('root')]);
    await second.replaceConversations([conversation('root')]);
    await first.writeSnapshot(snapshot(1));
    await second.writeSnapshot(snapshot(2));

    await first.clearSnapshots();

    expect(await first.snapshotForConversation('root')).toBeNull();
    expect((await second.snapshotForConversation('root'))?.nodes[0]?.cursor).toBe(2);
  });

  it('round-trips and explicitly removes durable outbox entries', async () => {
    const cache = new ChatCache('scope', new MemoryStorage());
    const value = prompt('prompt-1');
    await cache.writePrompt(value);
    expect(await cache.prompts()).toEqual([value]);

    await cache.deletePrompt(value.id);
    expect(await cache.prompts()).toEqual([]);
  });
});

class MemoryStorage implements ChatCacheStorage {
  private readonly stores = new Map<ChatCacheStore, Map<string, Record<string, unknown>>>();

  async getAll<T>(store: ChatCacheStore): Promise<T[]> {
    return [...(this.stores.get(store)?.values() ?? [])] as T[];
  }

  async put<T extends { key: string }>(store: ChatCacheStore, value: T): Promise<void> {
    const records = this.stores.get(store) ?? new Map<string, Record<string, unknown>>();
    records.set(value.key, structuredClone(value) as Record<string, unknown>);
    this.stores.set(store, records);
  }

  async delete(store: ChatCacheStore, key: string): Promise<void> {
    this.stores.get(store)?.delete(key);
  }

  values(): unknown[] {
    return [...this.stores.values()].flatMap(store => [...store.values()]);
  }
}

function prompt(id: string): PendingPrompt {
  return {
    id,
    conversation_id: 'root',
    text: 'hello',
    attachments: [],
    created_at: 1,
    echo_part_id: null,
    state: 'delivery_unknown',
    error: 'offline',
  };
}

function snapshot(cursor: number): ChatTreeSnapshot {
  return {
    root_id: 'root',
    nodes: [
      {
        conversation: conversation('root'),
        parts: [],
        pending_permissions: [],
        cursor,
        truncated_before_seq: null,
      },
    ],
  };
}

function conversation(id: string): Conversation {
  return {
    id,
    parent_id: null,
    root_id: id,
    depth: 0,
    presentation: { label: 'Agent', icon: null },
    title: id,
    subtitle: null,
    agent: null,
    cwd: '/tmp',
    status: 'idle',
    attention: null,
    model: null,
    tokens: null,
    features: ['prompt.text'],
    created_at: 1,
    updated_at: 1,
    seq: 0,
  };
}
