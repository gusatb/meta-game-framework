import type { SqliteDb } from './sqlite.js';

interface Migration {
  version: number;
  name: string;
  sql: string;
}

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'initial_meta_schema',
    sql: `
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email TEXT UNIQUE COLLATE NOCASE,
        username TEXT UNIQUE COLLATE NOCASE,
        is_admin INTEGER NOT NULL DEFAULT 0,
        is_guest INTEGER NOT NULL DEFAULT 0,
        email_verified_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS magic_link_codes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email TEXT NOT NULL COLLATE NOCASE,
        code_hash TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 5,
        ip_address TEXT,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS magic_link_codes_email_created_idx
        ON magic_link_codes (email, created_at);
      CREATE INDEX IF NOT EXISTS magic_link_codes_hash_idx
        ON magic_link_codes (code_hash);
      CREATE INDEX IF NOT EXISTS magic_link_codes_ip_created_idx
        ON magic_link_codes (ip_address, created_at);

      CREATE TABLE IF NOT EXISTS magic_link_verify_attempts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ip_address TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS magic_link_verify_attempts_ip_created_idx
        ON magic_link_verify_attempts (ip_address, created_at);

      CREATE TABLE IF NOT EXISTS friendships (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id_1 INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        user_id_2 INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK (status IN ('pending', 'accepted')),
        requested_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK (user_id_1 < user_id_2),
        UNIQUE (user_id_1, user_id_2)
      );
      CREATE INDEX IF NOT EXISTS friendships_user1_idx ON friendships (user_id_1);
      CREATE INDEX IF NOT EXISTS friendships_user2_idx ON friendships (user_id_2);

      CREATE TABLE IF NOT EXISTS user_blocks (
        blocker_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        blocked_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        PRIMARY KEY (blocker_id, blocked_id),
        CHECK (blocker_id <> blocked_id)
      );
      CREATE INDEX IF NOT EXISTS user_blocks_blocked_idx ON user_blocks (blocked_id);

      CREATE TABLE IF NOT EXISTS lobbies (
        id TEXT PRIMARY KEY,
        code TEXT NOT NULL UNIQUE COLLATE NOCASE,
        host_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        visibility TEXT NOT NULL CHECK (visibility IN ('open', 'private')),
        status TEXT NOT NULL CHECK (status IN ('waiting', 'started', 'finished', 'cancelled')),
        min_players INTEGER NOT NULL DEFAULT 2,
        max_players INTEGER NOT NULL DEFAULT 4,
        settings_json TEXT NOT NULL DEFAULT '{}',
        match_id TEXT UNIQUE,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS lobbies_open_waiting_idx
        ON lobbies (visibility, status, created_at DESC);
      CREATE INDEX IF NOT EXISTS lobbies_status_idx
        ON lobbies (status);

      CREATE TABLE IF NOT EXISTS lobby_members (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        lobby_id TEXT NOT NULL REFERENCES lobbies(id) ON DELETE CASCADE,
        seat_index INTEGER NOT NULL,
        kind TEXT NOT NULL DEFAULT 'user' CHECK (kind IN ('user', 'reserved')),
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        label TEXT,
        metadata_json TEXT,
        is_ready INTEGER NOT NULL DEFAULT 0,
        joined_at TEXT NOT NULL,
        UNIQUE (lobby_id, seat_index),
        CHECK (
          (kind = 'user' AND user_id IS NOT NULL) OR
          (kind = 'reserved' AND user_id IS NULL AND label IS NOT NULL)
        )
      );
      CREATE UNIQUE INDEX IF NOT EXISTS lobby_members_lobby_user_uidx
        ON lobby_members (lobby_id, user_id)
        WHERE user_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS lobby_members_user_idx
        ON lobby_members (user_id)
        WHERE user_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS lobby_invites (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        lobby_id TEXT NOT NULL REFERENCES lobbies(id) ON DELETE CASCADE,
        from_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        to_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        to_email TEXT COLLATE NOCASE,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'accepted', 'declined', 'cancelled', 'expired')),
        created_at TEXT NOT NULL,
        resolved_at TEXT
      );
      CREATE INDEX IF NOT EXISTS lobby_invites_to_pending_idx
        ON lobby_invites (to_user_id, status);
      CREATE INDEX IF NOT EXISTS lobby_invites_lobby_idx
        ON lobby_invites (lobby_id, status);

      CREATE TABLE IF NOT EXISTS chat_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        channel TEXT NOT NULL,
        sender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        body TEXT NOT NULL,
        deleted_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS chat_messages_channel_id_idx
        ON chat_messages (channel, id DESC);

      CREATE TABLE IF NOT EXISTS dm_read_state (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        channel TEXT NOT NULL,
        last_read_message_id INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (user_id, channel)
      );
    `,
  },
  {
    version: 2,
    name: 'magic_link_tokens_and_email_failure_cap',
    sql: `
      ALTER TABLE magic_link_codes ADD COLUMN link_token_hash TEXT;
      CREATE INDEX IF NOT EXISTS magic_link_codes_link_token_hash_idx
        ON magic_link_codes (link_token_hash);

      CREATE TABLE IF NOT EXISTS magic_link_email_verify_failures (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email TEXT NOT NULL COLLATE NOCASE,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS magic_link_email_verify_failures_email_created_idx
        ON magic_link_email_verify_failures (email, created_at);
    `,
  },
];

export function runMetaMigrations(db: SqliteDb): number[] {
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta_schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const rows = db.all<{ version: number }>('SELECT version FROM meta_schema_migrations;');
  const applied = new Set(rows.map((r) => Number(r.version)));
  const newlyApplied: number[] = [];

  for (const m of MIGRATIONS) {
    if (applied.has(m.version)) continue;
    db.transaction(() => {
      db.exec(m.sql);
      db.run(
        'INSERT INTO meta_schema_migrations (version, name, applied_at) VALUES (?, ?, ?);',
        m.version,
        m.name,
        new Date().toISOString(),
      );
    });
    newlyApplied.push(m.version);
  }

  return newlyApplied;
}
