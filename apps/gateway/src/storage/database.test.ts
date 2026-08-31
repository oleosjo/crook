import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import BetterSqlite3 from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import type { ConversationUpsert, PartUpsert } from '../adapters/types';
import { ChatStore } from '../chat/store';
import { CrookDatabase } from './database';
import { currentSchemaVersion, migrate } from './migrations';

const LEGACY_INITIAL_CHECKSUM = '97d158cedca80192f0f9cfaf35809a58d5dc27a331f6e25f07f918ba04f23ebd';

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

describe('durable gateway storage', () => {
  it('migrates idempotently and changes the gateway epoch on restart', async () => {
    const path = await databaseFile();
    const first = new CrookDatabase(path, { epoch: 'epoch-one' });
    expect(first.handle.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(
      first.handle.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all(),
    ).toEqual(
      expect.arrayContaining([
        { name: 'agent_bindings' },
        { name: 'ownership' },
        { name: 'conversations' },
        { name: 'parts' },
        { name: 'provider_cursors' },
        { name: 'client_commands' },
        { name: 'handoff_log' },
        { name: 'gateway_state' },
      ]),
    );
    first.close();

    const second = new CrookDatabase(path, { epoch: 'epoch-two' });
    expect(second.epoch).toBe('epoch-two');
    expect(second.handle.prepare('SELECT epoch FROM gateway_state WHERE id = 1').get()).toEqual({
      epoch: 'epoch-two',
    });
    expect(second.handle.prepare('SELECT COUNT(*) AS count FROM schema_migrations').get()).toEqual({
      count: currentSchemaVersion,
    });
    second.close();
  });

  it('upgrades databases created with the released migration 1 checksum', async () => {
    const path = await databaseFile();
    const current = new CrookDatabase(path, { epoch: 'current' });
    current.close();

    const legacy = new BetterSqlite3(path);
    legacy.exec('ALTER TABLE agent_bindings DROP COLUMN standby_capability');
    legacy.prepare('DELETE FROM schema_migrations WHERE version = 2').run();
    legacy
      .prepare('UPDATE schema_migrations SET checksum = ? WHERE version = 1')
      .run(LEGACY_INITIAL_CHECKSUM);

    expect(() => migrate(legacy)).not.toThrow();
    expect(
      legacy
        .prepare("SELECT name FROM pragma_table_info('agent_bindings') WHERE name = ?")
        .get('standby_capability'),
    ).toEqual({ name: 'standby_capability' });
    legacy.close();
  });

  it('still rejects unknown migration checksums', async () => {
    const path = await databaseFile();
    const current = new CrookDatabase(path, { epoch: 'current' });
    current.close();

    const corrupted = new BetterSqlite3(path);
    corrupted.prepare('UPDATE schema_migrations SET checksum = ? WHERE version = 1').run('unknown');
    expect(() => migrate(corrupted)).toThrow('database migration 1 does not match this gateway');
    corrupted.close();
  });

  it('restores normalized projections, cursors, and accepted commands', async () => {
    const path = await databaseFile();
    const firstDatabase = new CrookDatabase(path, { epoch: 'first' });
    const first = new ChatStore({ database: firstDatabase, now: () => 100 });
    first.upsertConversation(conversation());
    first.upsertParts('root', [textPart('assistant', 'answer')]);
    first.preparePrompt({
      conversationId: 'root',
      clientPromptId: 'prompt-1',
      echoPartId: 'echo-1',
      text: 'Continue',
    });
    first.setPromptCommandState('root', 'prompt-1', 'accepted');
    const cursor = first.snapshot('root')?.cursor;
    firstDatabase.close();

    const secondDatabase = new CrookDatabase(path, { epoch: 'second' });
    const second = new ChatStore({ database: secondDatabase, now: () => 200 });
    expect(second.snapshot('root')).toMatchObject({
      cursor,
      parts: [
        { id: 'answer', text: 'assistant' },
        { id: 'echo-1', text: 'Continue', client_prompt_id: 'prompt-1' },
      ],
    });
    expect(second.promptCommand('root', 'prompt-1')).toMatchObject({
      echo_part_id: 'echo-1',
      state: 'accepted',
    });
    secondDatabase.close();
  });

  it('restores an interrupted provider delivery as unknown without resending', async () => {
    const path = await databaseFile();
    const firstDatabase = new CrookDatabase(path, { epoch: 'first', now: () => 100 });
    const first = new ChatStore({ database: firstDatabase, now: () => 100 });
    first.upsertConversation(conversation());
    first.preparePrompt({
      conversationId: 'root',
      clientPromptId: 'prompt-unknown',
      echoPartId: 'echo-unknown',
      text: 'Possibly delivered',
    });
    firstDatabase.close();

    const secondDatabase = new CrookDatabase(path, { epoch: 'second', now: () => 200 });
    const second = new ChatStore({ database: secondDatabase });
    expect(second.promptCommand('root', 'prompt-unknown')?.state).toBe('delivery_unknown');
    expect(
      second.preparePrompt({
        conversationId: 'root',
        clientPromptId: 'prompt-unknown',
        echoPartId: 'unused',
        text: 'Possibly delivered',
      }),
    ).toEqual({ echoPartId: 'echo-unknown', created: false });
    secondDatabase.close();
  });
});

async function databaseFile(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'crook-database-'));
  directories.push(directory);
  return join(directory, 'gateway.sqlite');
}

function conversation(): ConversationUpsert {
  return {
    id: 'root',
    parent_id: null,
    root_id: 'root',
    depth: 0,
    presentation: { label: 'Test', icon: null },
    title: 'Root',
    subtitle: null,
    agent: null,
    cwd: '/workspace',
    status: 'idle',
    attention: null,
    model: null,
    tokens: null,
    features: ['prompt.text'],
  };
}

function textPart(text: string, id: string): PartUpsert {
  return {
    id,
    conversation_id: 'root',
    message_id: null,
    role: 'assistant',
    streaming: false,
    type: 'text',
    text,
    format: 'plain',
    language: null,
  };
}
