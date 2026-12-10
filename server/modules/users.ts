import type { AuthSessionResponse, MetaUser, PublicUser } from '../../client/types.js';
import type { ResolvedConfig } from '../config.js';
import type { SqliteDb } from '../db/sqlite.js';
import { MetaError } from '../errors.js';
import { signAccessToken, signSignupToken } from '../auth/jwt.js';
import { normalizeEmail } from '../auth/magicLink.js';
import { normalizeAndValidateUsername } from '../auth/username.js';

interface UserRow {
  id: number;
  email: string | null;
  username: string | null;
  is_admin: number;
  is_guest: number;
  email_verified_at: string | null;
  created_at: string;
}

export class UsersService {
  constructor(
    private readonly db: SqliteDb,
    private readonly config: ResolvedConfig,
  ) {}

  isAdminEmail(email: string | null | undefined): boolean {
    const e = normalizeEmail(email);
    return Boolean(e && this.config.adminEmails.has(e));
  }

  private toDto(row: UserRow): MetaUser {
    const username = row.username == null || row.username.trim() === '' ? null : row.username;
    const hasConfiguredAdmins = this.config.adminEmails.size > 0;
    const isAdmin = hasConfiguredAdmins
      ? this.isAdminEmail(row.email)
      : Boolean(row.is_admin);
    return {
      id: Number(row.id),
      username,
      email: row.email ?? null,
      isAdmin,
      isGuest: Boolean(row.is_guest),
      needsUsername: username === null,
      createdAt: String(row.created_at),
    };
  }

  getById(id: number): MetaUser | null {
    if (!Number.isInteger(id) || id <= 0) return null;
    const row = this.db.get<UserRow>(
      `SELECT id, email, username, is_admin, is_guest, email_verified_at, created_at
       FROM users WHERE id = ? LIMIT 1;`,
      id,
    );
    return row ? this.toDto(row) : null;
  }

  getByUsername(username: string): MetaUser | null {
    const name = String(username ?? '').trim();
    if (!name) return null;
    const row = this.db.get<UserRow>(
      `SELECT id, email, username, is_admin, is_guest, email_verified_at, created_at
       FROM users WHERE username = ? COLLATE NOCASE LIMIT 1;`,
      name,
    );
    return row ? this.toDto(row) : null;
  }

  getByEmail(email: string): MetaUser | null {
    const norm = normalizeEmail(email);
    if (!norm) return null;
    const row = this.db.get<UserRow>(
      `SELECT id, email, username, is_admin, is_guest, email_verified_at, created_at
       FROM users WHERE email = ? COLLATE NOCASE LIMIT 1;`,
      norm,
    );
    return row ? this.toDto(row) : null;
  }

  search(viewerId: number, query: string, limit = 20): PublicUser[] {
    const q = String(query ?? '').trim();
    if (!q) return [];
    const lim = Math.max(1, Math.min(50, Math.floor(limit)));
    // Escape LIKE wildcards so prefix search behaves predictably.
    const escaped = q.replace(/[\\%_]/g, '\\$&');
    const rows = this.db.all<{ id: number; username: string }>(
      `SELECT u.id, u.username
       FROM users u
       WHERE u.username IS NOT NULL
         AND u.id <> ?
         AND u.username LIKE ? ESCAPE '\\' COLLATE NOCASE
         AND NOT EXISTS (
           SELECT 1 FROM user_blocks b
           WHERE (b.blocker_id = ? AND b.blocked_id = u.id)
              OR (b.blocker_id = u.id AND b.blocked_id = ?)
         )
       ORDER BY u.username COLLATE NOCASE ASC
       LIMIT ?;`,
      viewerId,
      `${escaped}%`,
      viewerId,
      viewerId,
      lim,
    );
    return rows.map((r) => ({ id: Number(r.id), username: String(r.username) }));
  }

  async findOrCreateByVerifiedEmail(email: string): Promise<{ user: MetaUser; isNew: boolean }> {
    const norm = normalizeEmail(email);
    if (!norm) {
      throw new MetaError(400, 'INVALID_EMAIL', 'Invalid email address');
    }

    const nowIso = new Date().toISOString();
    const result = this.db.transaction(() => {
      const existing = this.db.get<UserRow>(
        `SELECT id, email, username, is_admin, is_guest, email_verified_at, created_at
         FROM users WHERE email = ? COLLATE NOCASE LIMIT 1;`,
        norm,
      );
      if (existing) {
        if (!existing.email_verified_at) {
          this.db.run(`UPDATE users SET email_verified_at = ? WHERE id = ?;`, nowIso, existing.id);
          existing.email_verified_at = nowIso;
        }
        return { user: this.toDto(existing), isNew: false };
      }

      // First-user auto-admin ONLY when ADMIN_EMAILS is unset.
      let grantAdmin = 0;
      if (this.config.adminEmails.size > 0) {
        grantAdmin = this.isAdminEmail(norm) ? 1 : 0;
      } else {
        const countRow = this.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM users;`);
        grantAdmin = Number(countRow?.n ?? 0) === 0 ? 1 : 0;
      }

      const ins = this.db.run(
        `INSERT INTO users (email, username, is_admin, is_guest, email_verified_at, created_at)
         VALUES (?, NULL, ?, 0, ?, ?);`,
        norm,
        grantAdmin,
        nowIso,
        nowIso,
      );
      const inserted = this.db.get<UserRow>(
        `SELECT id, email, username, is_admin, is_guest, email_verified_at, created_at
         FROM users WHERE id = ?;`,
        Number(ins.lastInsertRowid),
      );
      if (!inserted) {
        throw new MetaError(500, 'USER_CREATE_FAILED', 'Failed to create user');
      }
      return { user: this.toDto(inserted), isNew: true };
    });

    if (result.isNew && this.config.onUserCreated) {
      await this.config.onUserCreated(result.user);
    }
    if (this.config.onUserAuthenticated) {
      await this.config.onUserAuthenticated(result.user);
    }
    return result;
  }

  issueSession(user: MetaUser): AuthSessionResponse {
    if (user.needsUsername || !user.username) {
      const { token, expiresAt } = signSignupToken(
        { userId: user.id, email: user.email },
        {
          secret: this.config.jwtSecret,
          issuer: this.config.appId,
          audience: this.config.jwtAudience,
          ttlSeconds: this.config.signupTokenTtlSeconds,
        },
      );
      return {
        ok: true,
        token,
        tokenPurpose: 'signup',
        needsUsername: true,
        expiresAt,
        user,
      };
    }

    const { token, expiresAt } = signAccessToken(
      {
        userId: user.id,
        username: user.username,
        email: user.email,
        isAdmin: user.isAdmin,
      },
      {
        secret: this.config.jwtSecret,
        issuer: this.config.appId,
        audience: this.config.jwtAudience,
        ttlSeconds: this.config.accessTokenTtlSeconds,
      },
    );
    return {
      ok: true,
      token,
      tokenPurpose: 'access',
      needsUsername: false,
      expiresAt,
      user,
    };
  }

  chooseUsername(userId: number, rawUsername: unknown): AuthSessionResponse {
    const validated = normalizeAndValidateUsername(rawUsername);
    if (!validated.ok) {
      throw new MetaError(400, 'INVALID_USERNAME', validated.error);
    }

    const updatedUser = this.db.transaction(() => {
      const current = this.db.get<UserRow>(
        `SELECT id, email, username, is_admin, is_guest, email_verified_at, created_at
         FROM users WHERE id = ? LIMIT 1;`,
        userId,
      );
      if (!current) {
        throw new MetaError(401, 'UNAUTHORIZED', 'Unauthorized');
      }
      if (current.username != null && current.username.trim() !== '') {
        throw new MetaError(409, 'USERNAME_ALREADY_SET', 'Username is already set and cannot be changed');
      }

      const taken = this.db.get<{ id: number }>(
        `SELECT id FROM users WHERE username = ? COLLATE NOCASE AND id <> ? LIMIT 1;`,
        validated.username,
        userId,
      );
      if (taken) {
        throw new MetaError(409, 'USERNAME_TAKEN', 'That username is already taken');
      }

      try {
        this.db.run(
          `UPDATE users SET username = ? WHERE id = ? AND (username IS NULL OR TRIM(username) = '');`,
          validated.username,
          userId,
        );
      } catch (err) {
        const msg = String((err as Error)?.message ?? '');
        if (msg.includes('UNIQUE')) {
          throw new MetaError(409, 'USERNAME_TAKEN', 'That username is already taken');
        }
        throw err;
      }

      const next = this.db.get<UserRow>(
        `SELECT id, email, username, is_admin, is_guest, email_verified_at, created_at
         FROM users WHERE id = ? LIMIT 1;`,
        userId,
      );
      if (!next) {
        throw new MetaError(500, 'USER_UPDATE_FAILED', 'Failed to load user');
      }
      return this.toDto(next);
    });

    return this.issueSession(updatedUser);
  }
}
