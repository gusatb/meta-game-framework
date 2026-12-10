import crypto from 'node:crypto';
import type { ResolvedConfig } from '../config.js';
import type { SqliteDb } from '../db/sqlite.js';
import { MetaError } from '../errors.js';
import { timingSafeEqualString } from './jwt.js';

export const MAGIC_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const MAGIC_CODE_LENGTH = 4;
export const MAGIC_LINK_TOKEN_BYTES = 32;

const BASE64URL_TOKEN_REGEX = /^[A-Za-z0-9_-]{32,128}$/;

export function normalizeEmail(raw: unknown): string | null {
  const email = String(raw ?? '').trim().toLowerCase();
  if (!email || email.length > 320) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  return email;
}

export function normalizeMagicCode(raw: unknown): string | null {
  const code = String(raw ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  if (code.length !== MAGIC_CODE_LENGTH) return null;
  for (const ch of code) {
    if (!MAGIC_CODE_ALPHABET.includes(ch)) return null;
  }
  return code;
}

export function normalizeMagicLinkToken(raw: unknown): string | null {
  const token = String(raw ?? '').trim();
  if (!BASE64URL_TOKEN_REGEX.test(token)) return null;
  return token;
}

export function deriveMagicHmacKey(jwtSecret: string): Buffer {
  return crypto
    .createHmac('sha256', jwtSecret)
    .update('meta-game:magic-link-v1', 'utf8')
    .digest();
}

export function hashMagicSecret(hmacKey: Buffer, domain: 'code' | 'token', value: string): string {
  return crypto
    .createHmac('sha256', hmacKey)
    .update(`${domain}:${value}`, 'utf8')
    .digest('hex');
}

export function generateMagicCode(): string {
  let out = '';
  for (let i = 0; i < MAGIC_CODE_LENGTH; i += 1) {
    out += MAGIC_CODE_ALPHABET[crypto.randomInt(0, MAGIC_CODE_ALPHABET.length)];
  }
  return out;
}

export function generateMagicLinkToken(): string {
  return crypto.randomBytes(MAGIC_LINK_TOKEN_BYTES).toString('base64url');
}

interface MagicCodeRow {
  id: number;
  email: string;
  code_hash: string;
  link_token_hash: string | null;
  attempts: number;
  max_attempts: number;
  expires_at: string;
  used_at: string | null;
}

export class MagicLinkService {
  private readonly hmacKey: Buffer;

  constructor(
    private readonly db: SqliteDb,
    private readonly config: ResolvedConfig,
  ) {
    this.hmacKey = deriveMagicHmacKey(config.jwtSecret);
  }

  private hashCode(code: string): string {
    return hashMagicSecret(this.hmacKey, 'code', code);
  }

  private hashLinkToken(token: string): string {
    return hashMagicSecret(this.hmacKey, 'token', token);
  }

  assertRequestRateLimit(email: string, ipAddress: string | null): void {
    const since = new Date(Date.now() - this.config.magicRateWindowMs).toISOString();

    const byEmail = this.db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM magic_link_codes WHERE email = ? AND created_at >= ?;`,
      email,
      since,
    );
    if (Number(byEmail?.n ?? 0) >= this.config.magicLinkMaxPerEmail) {
      throw new MetaError(429, 'RATE_LIMIT', 'Too many sign-in emails requested. Try again later.');
    }

    const ip = String(ipAddress ?? '').trim();
    if (ip) {
      const byIp = this.db.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM magic_link_codes WHERE ip_address = ? AND created_at >= ?;`,
        ip,
        since,
      );
      if (Number(byIp?.n ?? 0) >= this.config.magicLinkMaxPerIp) {
        throw new MetaError(429, 'RATE_LIMIT', 'Too many sign-in emails requested. Try again later.');
      }
    }
  }

  assertVerifyRateLimit(ipAddress: string | null): void {
    const ip = String(ipAddress ?? '').trim().slice(0, 64);
    if (!ip) return;
    const since = new Date(Date.now() - this.config.magicRateWindowMs).toISOString();
    const row = this.db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM magic_link_verify_attempts WHERE ip_address = ? AND created_at >= ?;`,
      ip,
      since,
    );
    if (Number(row?.n ?? 0) >= this.config.magicVerifyMaxPerIp) {
      throw new MetaError(429, 'RATE_LIMIT', 'Too many sign-in attempts. Try again later.');
    }
  }

  assertEmailVerifyRateLimit(email: string): void {
    const since = new Date(Date.now() - this.config.magicRateWindowMs).toISOString();
    const row = this.db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM magic_link_email_verify_failures WHERE email = ? AND created_at >= ?;`,
      email,
      since,
    );
    if (Number(row?.n ?? 0) >= this.config.magicVerifyMaxFailuresPerEmail) {
      throw new MetaError(429, 'RATE_LIMIT', 'Too many failed sign-in attempts for this email. Try again later.');
    }
  }

  recordVerifyAttempt(ipAddress: string | null): void {
    const ip = String(ipAddress ?? '').trim().slice(0, 64);
    if (!ip) return;
    this.db.run(
      `INSERT INTO magic_link_verify_attempts (ip_address, created_at) VALUES (?, ?);`,
      ip,
      new Date().toISOString(),
    );
  }

  private recordEmailVerifyFailure(email: string): void {
    this.db.run(
      `INSERT INTO magic_link_email_verify_failures (email, created_at) VALUES (?, ?);`,
      email,
      new Date().toISOString(),
    );
  }

  issueCode(email: string, ipAddress: string | null): { code: string; token: string; expiresAt: string } {
    const nowIso = new Date().toISOString();
    const expiresAt = new Date(Date.now() + this.config.magicCodeTtlMs).toISOString();
    const ip = ipAddress ? String(ipAddress).trim().slice(0, 64) : null;

    return this.db.transaction(() => {
      // Invalidate any previously active code and link token for this email.
      this.db.run(
        `UPDATE magic_link_codes
         SET used_at = COALESCE(used_at, ?)
         WHERE email = ? AND used_at IS NULL AND expires_at > ?;`,
        nowIso,
        email,
        nowIso,
      );

      const code = generateMagicCode();
      const token = generateMagicLinkToken();
      const codeHash = this.hashCode(code);
      const linkTokenHash = this.hashLinkToken(token);

      this.db.run(
        `INSERT INTO magic_link_codes (email, code_hash, link_token_hash, attempts, max_attempts, ip_address, expires_at, created_at)
         VALUES (?, ?, ?, 0, ?, ?, ?, ?);`,
        email,
        codeHash,
        linkTokenHash,
        this.config.magicCodeMaxAttempts,
        ip,
        expiresAt,
        nowIso,
      );
      return { code, token, expiresAt };
    });
  }

  verifyCode(params: { code: string; email?: string | null; ipAddress?: string | null }): { email: string } {
    const ip = params.ipAddress ?? null;
    this.assertVerifyRateLimit(ip);
    this.recordVerifyAttempt(ip);

    const emailRaw = params.email == null ? '' : String(params.email).trim();
    if (!emailRaw) {
      throw new MetaError(400, 'EMAIL_REQUIRED', 'Email is required to verify a sign-in code.');
    }
    const emailNorm = normalizeEmail(emailRaw);
    if (!emailNorm) {
      throw new MetaError(400, 'INVALID_EMAIL', 'Enter a valid email address.');
    }

    this.assertEmailVerifyRateLimit(emailNorm);

    const normalizedCode = normalizeMagicCode(params.code);
    const nowIso = new Date().toISOString();

    const outcome = this.db.transaction((): { ok: true; email: string } | { ok: false; err: MetaError } => {
      const row = this.db.get<MagicCodeRow>(
        `SELECT id, email, code_hash, link_token_hash, attempts, max_attempts, expires_at, used_at
         FROM magic_link_codes
         WHERE email = ?
         ORDER BY id DESC
         LIMIT 1;`,
        emailNorm,
      );

      if (!row) {
        this.recordEmailVerifyFailure(emailNorm);
        return {
          ok: false,
          err: new MetaError(400, 'INVALID_CODE', 'This sign-in code is invalid or has expired.'),
        };
      }
      if (row.attempts >= row.max_attempts) {
        this.recordEmailVerifyFailure(emailNorm);
        return {
          ok: false,
          err: new MetaError(400, 'CODE_LOCKED', 'Too many wrong guesses for this code. Request a new one.'),
        };
      }
      if (row.used_at) {
        this.recordEmailVerifyFailure(emailNorm);
        return {
          ok: false,
          err: new MetaError(400, 'USED_CODE', 'This sign-in code was already used.'),
        };
      }
      if (row.expires_at <= nowIso) {
        this.recordEmailVerifyFailure(emailNorm);
        return {
          ok: false,
          err: new MetaError(400, 'EXPIRED_CODE', 'This sign-in code is invalid or has expired.'),
        };
      }

      const candidateHash = normalizedCode ? this.hashCode(normalizedCode) : '';
      if (!candidateHash || !timingSafeEqualString(candidateHash, row.code_hash)) {
        const nextAttempts = row.attempts + 1;
        const lockedNow = nextAttempts >= row.max_attempts ? nowIso : null;
        this.db.run(
          `UPDATE magic_link_codes
           SET attempts = ?, used_at = COALESCE(used_at, ?)
           WHERE id = ?;`,
          nextAttempts,
          lockedNow,
          row.id,
        );
        this.recordEmailVerifyFailure(emailNorm);
        if (nextAttempts >= row.max_attempts) {
          return {
            ok: false,
            err: new MetaError(400, 'CODE_LOCKED', 'Too many wrong guesses for this code. Request a new one.'),
          };
        }
        return {
          ok: false,
          err: new MetaError(400, 'INVALID_CODE', 'This sign-in code is invalid or has expired.'),
        };
      }

      const updated = this.db.run(
        `UPDATE magic_link_codes SET used_at = ? WHERE id = ? AND used_at IS NULL;`,
        nowIso,
        row.id,
      );
      if (Number(updated.changes) === 0) {
        return {
          ok: false,
          err: new MetaError(400, 'USED_CODE', 'This sign-in code was already used.'),
        };
      }
      return { ok: true, email: row.email };
    });

    if (!outcome.ok) throw outcome.err;
    return { email: outcome.email };
  }

  verifyToken(params: { token: string; ipAddress?: string | null }): { email: string } {
    const ip = params.ipAddress ?? null;
    this.assertVerifyRateLimit(ip);
    this.recordVerifyAttempt(ip);

    const normalizedToken = normalizeMagicLinkToken(params.token);
    if (!normalizedToken) {
      throw new MetaError(400, 'INVALID_TOKEN', 'This sign-in link is invalid or has expired.');
    }

    const tokenHash = this.hashLinkToken(normalizedToken);
    const nowIso = new Date().toISOString();

    const outcome = this.db.transaction((): { ok: true; email: string } | { ok: false; err: MetaError } => {
      const row = this.db.get<MagicCodeRow>(
        `SELECT id, email, code_hash, link_token_hash, attempts, max_attempts, expires_at, used_at
         FROM magic_link_codes
         WHERE link_token_hash = ?
         ORDER BY id DESC
         LIMIT 1;`,
        tokenHash,
      );

      if (!row || !row.link_token_hash || !timingSafeEqualString(tokenHash, row.link_token_hash)) {
        return {
          ok: false,
          err: new MetaError(400, 'INVALID_TOKEN', 'This sign-in link is invalid or has expired.'),
        };
      }
      if (row.attempts >= row.max_attempts) {
        return {
          ok: false,
          err: new MetaError(400, 'CODE_LOCKED', 'This sign-in link is no longer valid. Request a new one.'),
        };
      }
      if (row.used_at) {
        return {
          ok: false,
          err: new MetaError(400, 'USED_TOKEN', 'This sign-in link was already used.'),
        };
      }
      if (row.expires_at <= nowIso) {
        return {
          ok: false,
          err: new MetaError(400, 'EXPIRED_TOKEN', 'This sign-in link is invalid or has expired.'),
        };
      }

      const updated = this.db.run(
        `UPDATE magic_link_codes SET used_at = ? WHERE id = ? AND used_at IS NULL;`,
        nowIso,
        row.id,
      );
      if (Number(updated.changes) === 0) {
        return {
          ok: false,
          err: new MetaError(400, 'USED_TOKEN', 'This sign-in link was already used.'),
        };
      }
      return { ok: true, email: row.email };
    });

    if (!outcome.ok) throw outcome.err;
    return { email: outcome.email };
  }
}
