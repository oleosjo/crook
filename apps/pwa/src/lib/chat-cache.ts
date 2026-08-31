import type { ChatTreeSnapshot, Conversation } from '@crook/shared';
import type { GatewayConfig } from './config';
import { transportBaseUrl } from './config';
import type { PendingPrompt } from './conversations';

const DATABASE_NAME = 'crook-chat';
const DATABASE_VERSION = 2;

export type ChatCacheStore = 'gateways' | 'conversations' | 'snapshots' | 'prompt_outbox';

interface StoredRecord {
  key: string;
  scope: string;
}

export interface StoredGateway extends StoredRecord {
  epoch: string | null;
}

interface StoredConversation extends StoredRecord {
  conversation: Conversation;
}

interface StoredSnapshot extends StoredRecord {
  root_id: string;
  snapshot: ChatTreeSnapshot;
}

interface StoredPrompt extends StoredRecord {
  prompt: PendingPrompt;
}

export interface ChatCacheStorage {
  getAll<T extends StoredRecord>(store: ChatCacheStore): Promise<T[]>;
  put<T extends StoredRecord>(store: ChatCacheStore, value: T): Promise<void>;
  delete(store: ChatCacheStore, key: string): Promise<void>;
}

export class ChatCache {
  constructor(
    readonly scope: string,
    private readonly storage: ChatCacheStorage,
  ) {}

  async gateway(): Promise<StoredGateway | null> {
    const records = await this.scoped<StoredGateway>('gateways');
    return records.find(record => record.key === this.scope) ?? null;
  }

  async writeGateway(epoch: string | null): Promise<void> {
    await this.storage.put<StoredGateway>('gateways', {
      key: this.scope,
      scope: this.scope,
      epoch,
    });
  }

  async conversations(): Promise<Conversation[]> {
    return (await this.scoped<StoredConversation>('conversations')).map(
      record => record.conversation,
    );
  }

  async replaceConversations(conversations: Conversation[]): Promise<void> {
    const current = await this.scoped<StoredConversation>('conversations');
    const nextKeys = new Set(conversations.map(conversation => this.key(conversation.id)));
    await Promise.all([
      ...current
        .filter(record => !nextKeys.has(record.key))
        .map(record => this.storage.delete('conversations', record.key)),
      ...conversations.map(conversation =>
        this.storage.put<StoredConversation>('conversations', {
          key: this.key(conversation.id),
          scope: this.scope,
          conversation,
        }),
      ),
    ]);
  }

  async snapshotForConversation(conversationId: string): Promise<ChatTreeSnapshot | null> {
    const conversations = await this.scoped<StoredConversation>('conversations');
    const conversation = conversations.find(
      record => record.conversation.id === conversationId,
    )?.conversation;
    const rootId = conversation?.root_id ?? conversationId;
    const snapshots = await this.scoped<StoredSnapshot>('snapshots');
    return snapshots.find(record => record.root_id === rootId)?.snapshot ?? null;
  }

  async writeSnapshot(snapshot: ChatTreeSnapshot): Promise<void> {
    await Promise.all([
      this.storage.put<StoredSnapshot>('snapshots', {
        key: this.key(snapshot.root_id),
        scope: this.scope,
        root_id: snapshot.root_id,
        snapshot,
      }),
      ...snapshot.nodes.map(node =>
        this.storage.put<StoredConversation>('conversations', {
          key: this.key(node.conversation.id),
          scope: this.scope,
          conversation: node.conversation,
        }),
      ),
    ]);
  }

  async deleteSnapshot(rootId: string): Promise<void> {
    await this.storage.delete('snapshots', this.key(rootId));
  }

  async clearSnapshots(): Promise<void> {
    const snapshots = await this.scoped<StoredSnapshot>('snapshots');
    await Promise.all(snapshots.map(snapshot => this.storage.delete('snapshots', snapshot.key)));
  }

  async prompts(): Promise<PendingPrompt[]> {
    return (await this.scoped<StoredPrompt>('prompt_outbox')).map(record => record.prompt);
  }

  async writePrompt(prompt: PendingPrompt): Promise<void> {
    await this.storage.put<StoredPrompt>('prompt_outbox', {
      key: this.key(prompt.id),
      scope: this.scope,
      prompt,
    });
  }

  async deletePrompt(promptId: string): Promise<void> {
    await this.storage.delete('prompt_outbox', this.key(promptId));
  }

  private key(id: string): string {
    return `${this.scope}:${id}`;
  }

  private async scoped<T extends StoredRecord>(store: ChatCacheStore): Promise<T[]> {
    return (await this.storage.getAll<T>(store)).filter(record => record.scope === this.scope);
  }
}

export async function createChatCache(
  config: GatewayConfig,
  storage: ChatCacheStorage = new IndexedDbChatCacheStorage(),
): Promise<ChatCache> {
  return new ChatCache(await gatewayCacheScope(config), storage);
}

export async function gatewayCacheScope(config: GatewayConfig): Promise<string> {
  const material = `${transportBaseUrl(config.baseUrl)}\0${config.token}`;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(material));
  const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join(
    '',
  );
  return `gateway-v1-${hash}`;
}

export class IndexedDbChatCacheStorage implements ChatCacheStorage {
  private database: Promise<IDBDatabase> | null = null;

  getAll<T extends StoredRecord>(store: ChatCacheStore): Promise<T[]> {
    return this.request(store, 'readonly', objectStore => objectStore.getAll());
  }

  async put<T extends StoredRecord>(store: ChatCacheStore, value: T): Promise<void> {
    await this.request(store, 'readwrite', objectStore => objectStore.put(value));
  }

  async delete(store: ChatCacheStore, key: string): Promise<void> {
    await this.request(store, 'readwrite', objectStore => objectStore.delete(key));
  }

  private async request<T>(
    store: ChatCacheStore,
    mode: IDBTransactionMode,
    operation: (objectStore: IDBObjectStore) => IDBRequest<T>,
  ): Promise<T> {
    const database = await this.open();
    return new Promise<T>((resolve, reject) => {
      const transaction = database.transaction(store, mode);
      const request = operation(transaction.objectStore(store));
      let result: T;
      request.onsuccess = () => {
        result = request.result;
        if (mode === 'readonly') resolve(result);
      };
      request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
      transaction.oncomplete = () => {
        if (mode === 'readwrite') resolve(result);
      };
      transaction.onabort = () =>
        reject(transaction.error ?? new Error('IndexedDB transaction aborted'));
    });
  }

  private open(): Promise<IDBDatabase> {
    if (this.database) return this.database;
    this.database = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
      request.onupgradeneeded = () => {
        for (const store of [
          'gateways',
          'conversations',
          'snapshots',
          'prompt_outbox',
        ] satisfies ChatCacheStore[]) {
          if (!request.result.objectStoreNames.contains(store)) {
            request.result.createObjectStore(store, { keyPath: 'key' });
          }
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('Could not open IndexedDB'));
      request.onblocked = () => reject(new Error('IndexedDB upgrade blocked'));
    });
    return this.database;
  }
}
