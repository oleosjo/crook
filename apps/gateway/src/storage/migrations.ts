import { createHash } from 'node:crypto';
import type { Database } from 'better-sqlite3';

interface Migration {
  version: number;
  name: string;
  sql: string;
  compatibleChecksums?: readonly string[];
}

const migrations: Migration[] = [
  {
    version: 1,
    name: 'initial_durable_gateway_state',
    compatibleChecksums: ['97d158cedca80192f0f9cfaf35809a58d5dc27a331f6e25f07f918ba04f23ebd'],
    sql: `
      CREATE TABLE gateway_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        epoch TEXT NOT NULL,
        schema_version INTEGER NOT NULL CHECK (schema_version >= 0),
        started_at INTEGER NOT NULL CHECK (started_at >= 0)
      );

      CREATE TABLE conversations (
        conversation_id TEXT PRIMARY KEY,
        parent_id TEXT,
        root_id TEXT NOT NULL,
        depth INTEGER NOT NULL CHECK (depth >= 0),
        cursor INTEGER NOT NULL CHECK (cursor >= 0),
        truncated_before_seq INTEGER CHECK (truncated_before_seq >= 0),
        payload TEXT NOT NULL,
        created_at INTEGER NOT NULL CHECK (created_at >= 0),
        updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
        FOREIGN KEY (parent_id) REFERENCES conversations(conversation_id) ON DELETE CASCADE
      );
      CREATE INDEX conversations_root_depth
        ON conversations(root_id, depth, created_at, conversation_id);

      CREATE TABLE parts (
        conversation_id TEXT NOT NULL,
        part_id TEXT NOT NULL,
        position INTEGER NOT NULL CHECK (position >= 0),
        seq INTEGER NOT NULL CHECK (seq >= 0),
        payload TEXT NOT NULL,
        created_at INTEGER NOT NULL CHECK (created_at >= 0),
        updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
        PRIMARY KEY (conversation_id, part_id),
        UNIQUE (conversation_id, position),
        FOREIGN KEY (conversation_id) REFERENCES conversations(conversation_id) ON DELETE CASCADE
      );
      CREATE INDEX parts_conversation_seq ON parts(conversation_id, seq);

      CREATE TABLE agent_bindings (
        conversation_id TEXT PRIMARY KEY,
        provider TEXT NOT NULL CHECK (provider IN ('claude', 'opencode')),
        provider_instance_id TEXT NOT NULL,
        continuation_key TEXT NOT NULL,
        native_session_id TEXT NOT NULL,
        canonical_cwd TEXT NOT NULL,
        provider_home TEXT NOT NULL,
        herdr_session TEXT,
        standby_id TEXT,
        created_at INTEGER NOT NULL CHECK (created_at >= 0),
        updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
      );
      CREATE UNIQUE INDEX agent_bindings_native_session
        ON agent_bindings(provider, provider_instance_id, native_session_id);

      CREATE TABLE ownership (
        conversation_id TEXT PRIMARY KEY,
        owner TEXT NOT NULL CHECK (owner IN ('herdr', 'crook')),
        handoff_state TEXT NOT NULL CHECK (handoff_state IN (
          'HERDR_OWNED', 'ACQUIRING', 'HERDR_DRAINING', 'STANDBY_STARTING',
          'CROOK_STARTING', 'CROOK_OWNED', 'RETURN_REQUESTED', 'CROOK_DRAINING',
          'NATIVE_STARTING', 'ROLLBACK_TO_HERDR', 'RECOVERY_REQUIRED',
          'SESSION_MISSING', 'CONFIG_MISMATCH', 'ORPHANED_PANE', 'SPLIT_BRAIN_DETECTED'
        )),
        target_owner TEXT CHECK (target_owner IN ('herdr', 'crook')),
        ownership_epoch INTEGER NOT NULL CHECK (ownership_epoch >= 0),
        lease_nonce TEXT NOT NULL,
        current_pane_id TEXT,
        observed_terminal_id TEXT,
        runtime_fence TEXT,
        last_error TEXT,
        updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
        FOREIGN KEY (conversation_id) REFERENCES agent_bindings(conversation_id) ON DELETE CASCADE
      );

      CREATE TABLE provider_cursors (
        conversation_id TEXT PRIMARY KEY,
        provider TEXT NOT NULL CHECK (provider IN ('claude', 'opencode')),
        version INTEGER NOT NULL CHECK (version >= 1),
        cursor TEXT NOT NULL,
        updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
        FOREIGN KEY (conversation_id) REFERENCES agent_bindings(conversation_id) ON DELETE CASCADE
      );

      CREATE TABLE client_commands (
        conversation_id TEXT NOT NULL,
        client_prompt_id TEXT NOT NULL,
        echo_part_id TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        payload TEXT NOT NULL,
        state TEXT NOT NULL CHECK (
          state IN ('submitting', 'accepted', 'delivery_unknown', 'failed', 'reconciled')
        ),
        last_error TEXT,
        created_at INTEGER NOT NULL CHECK (created_at >= 0),
        updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
        PRIMARY KEY (conversation_id, client_prompt_id),
        UNIQUE (echo_part_id),
        FOREIGN KEY (conversation_id) REFERENCES conversations(conversation_id) ON DELETE CASCADE
      );
      CREATE INDEX client_commands_state ON client_commands(state, updated_at);

      CREATE TABLE handoff_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id TEXT NOT NULL,
        ownership_epoch INTEGER NOT NULL CHECK (ownership_epoch >= 0),
        expected_state TEXT,
        from_state TEXT,
        to_state TEXT,
        diagnostic_code TEXT,
        message TEXT NOT NULL,
        details TEXT,
        applied INTEGER NOT NULL CHECK (applied IN (0, 1)),
        created_at INTEGER NOT NULL CHECK (created_at >= 0)
      );
      CREATE INDEX handoff_log_conversation
        ON handoff_log(conversation_id, ownership_epoch, id);
    `,
  },
  {
    version: 2,
    name: 'standby_capabilities',
    sql: `
      ALTER TABLE agent_bindings ADD COLUMN standby_capability TEXT;
    `,
  },
  {
    version: 3,
    name: 'dismissed_native_sessions',
    sql: `
      CREATE TABLE dismissed_sessions (
        provider TEXT NOT NULL CHECK (provider IN ('claude', 'opencode')),
        native_session_id TEXT NOT NULL,
        dismissed_at INTEGER NOT NULL CHECK (dismissed_at >= 0),
        PRIMARY KEY (provider, native_session_id)
      );
    `,
  },
  {
    version: 4,
    name: 'drop_dismissed_native_sessions',
    // Closing a conversation now closes the Herdr pane behind it, so there is no longer a live
    // agent for a tombstone to suppress. Any rows left over would only hide agents that are still
    // running.
    sql: 'DROP TABLE IF EXISTS dismissed_sessions;',
  },
  {
    version: 5,
    name: 'binding_permission_bypass',
    // Carries `--dangerously-skip-permissions` across a handoff. Existing bindings default to 0,
    // which is what they were already doing.
    sql: `
      ALTER TABLE agent_bindings ADD COLUMN bypass_permissions INTEGER NOT NULL DEFAULT 0
        CHECK (bypass_permissions IN (0, 1));
    `,
  },
];

interface AppliedMigration {
  version: number;
  name: string;
  checksum: string;
}

export function migrate(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      checksum TEXT NOT NULL,
      applied_at INTEGER NOT NULL CHECK (applied_at >= 0)
    )
  `);

  const applied = database
    .prepare('SELECT version, name, checksum FROM schema_migrations ORDER BY version')
    .all() as AppliedMigration[];
  const latestVersion = migrations.at(-1)?.version ?? 0;
  const newer = applied.find(entry => entry.version > latestVersion);
  if (newer) throw new Error(`database schema ${newer.version} is newer than this gateway`);

  for (const migration of migrations) {
    const checksum = createHash('sha256').update(migration.sql).digest('hex');
    const existing = applied.find(entry => entry.version === migration.version);
    if (existing) {
      if (
        existing.name !== migration.name ||
        (existing.checksum !== checksum &&
          !migration.compatibleChecksums?.includes(existing.checksum))
      ) {
        throw new Error(`database migration ${migration.version} does not match this gateway`);
      }
      continue;
    }
    database.transaction(() => {
      database.exec(migration.sql);
      database
        .prepare(
          'INSERT INTO schema_migrations(version, name, checksum, applied_at) VALUES (?, ?, ?, ?)',
        )
        .run(migration.version, migration.name, checksum, Date.now());
    })();
  }
}

export const currentSchemaVersion = migrations.at(-1)?.version ?? 0;
