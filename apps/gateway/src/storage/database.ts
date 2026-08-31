import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import BetterSqlite3, { type Database } from 'better-sqlite3';
import { currentSchemaVersion, migrate } from './migrations.ts';

interface DatabaseOptions {
  epoch?: string | undefined;
  now?: (() => number) | undefined;
}

export class CrookDatabase {
  readonly handle: Database;
  readonly epoch: string;

  constructor(path: string, options: DatabaseOptions = {}) {
    if (path !== ':memory:' && !isAbsolute(path)) {
      throw new Error('CROOK_DB_PATH must be absolute');
    }
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });

    this.handle = new BetterSqlite3(path);
    this.handle.pragma('foreign_keys = ON');
    this.handle.pragma('busy_timeout = 5000');
    this.handle.pragma('synchronous = FULL');
    if (path !== ':memory:') this.handle.pragma('journal_mode = WAL');
    migrate(this.handle);

    const now = (options.now ?? Date.now)();
    this.epoch = options.epoch ?? randomUUID();
    this.handle
      .prepare(
        `INSERT INTO gateway_state(id, epoch, schema_version, started_at)
         VALUES (1, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           epoch = excluded.epoch,
           schema_version = excluded.schema_version,
           started_at = excluded.started_at`,
      )
      .run(this.epoch, currentSchemaVersion, now);
    this.handle
      .prepare(
        `UPDATE client_commands
         SET state = 'delivery_unknown', updated_at = ?
         WHERE state = 'submitting'`,
      )
      .run(now);
  }

  transaction<T>(run: () => T): T {
    return this.handle.transaction(run)();
  }

  close(): void {
    if (this.handle.open) this.handle.close();
  }
}

export function databasePath(environment: NodeJS.ProcessEnv = process.env): string {
  if (environment.CROOK_DB_PATH) {
    if (!isAbsolute(environment.CROOK_DB_PATH)) {
      throw new Error('CROOK_DB_PATH must be absolute');
    }
    return environment.CROOK_DB_PATH;
  }
  if (environment.VITEST) return ':memory:';
  const stateHome = environment.XDG_STATE_HOME ?? join(homedir(), '.local', 'state');
  return join(stateHome, 'crook', 'gateway.sqlite');
}
