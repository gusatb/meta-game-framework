import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import {
  createMetaGame,
  MAGIC_CODE_ALPHABET,
  MAGIC_CODE_LENGTH,
  normalizeAndValidateUsername,
  normalizeEmail,
  normalizeMagicCode,
  signAccessToken,
  signMatchToken,
  signSignupToken,
  verifyAccessToken,
  verifyMatchToken,
  verifySignupToken,
} from '../server/index.js';

const SECRET = 'super-secret-signing-key-for-tests-1234';

function makeMeta(overrides: Partial<Parameters<typeof createMetaGame>[0]> = {}) {
  const db = new DatabaseSync(':memory:');
  return createMetaGame({
    appId: 'test-game',
    jwtSecret: SECRET,
    appBaseUrl: 'http://localhost:5173',
    db,
    devAuthLog: true,
    quiet: true,
    ...overrides,
  });
}

describe('HS256 JWT (node:crypto)', () => {
  it('signs and verifies access, signup, and match tokens with strict iss/aud/purpose checks', () => {
    const access = signAccessToken(
      { userId: 7, username: 'alice', email: 'alice@example.com', isAdmin: false },
      { secret: SECRET, issuer: 'game-a', audience: 'web', ttlSeconds: 3600 },
    );
    const verified = verifyAccessToken(access.token, {
      secret: SECRET,
      issuer: 'game-a',
      audience: 'web',
    });
    expect(verified.sub).toBe('7');
    expect(verified.username).toBe('alice');
    expect(verified.iss).toBe('game-a');
    expect(verified.purpose).toBe('access');

    // Wrong issuer rejected even with identical secret
    expect(() =>
      verifyAccessToken(access.token, { secret: SECRET, issuer: 'game-b', audience: 'web' }),
    ).toThrow(/issuer mismatch/i);

    // Wrong audience rejected
    expect(() =>
      verifyAccessToken(access.token, { secret: SECRET, issuer: 'game-a', audience: 'mobile' }),
    ).toThrow(/audience mismatch/i);

    // Wrong purpose rejected
    expect(() =>
      verifySignupToken(access.token, { secret: SECRET, issuer: 'game-a', audience: 'web' }),
    ).toThrow(/expected signup token/i);

    // Signup token works for verifySignupToken, rejected by verifyAccessToken
    const signup = signSignupToken(
      { userId: 8, email: 'bob@example.com' },
      { secret: SECRET, issuer: 'game-a', ttlSeconds: 900 },
    );
    expect(verifySignupToken(signup.token, { secret: SECRET, issuer: 'game-a' }).sub).toBe('8');
    expect(() => verifyAccessToken(signup.token, { secret: SECRET, issuer: 'game-a' })).toThrow(
      /expected access token/i,
    );

    // Per-player match token
    const match = signMatchToken(
      {
        userId: 7,
        seat: 0,
        matchId: 'm_123',
        lobbyId: 'lob_123',
        host: { id: 7, username: 'alice' },
        players: [
          { id: 7, username: 'alice', seat: 0, kind: 'user' },
          { id: null, username: 'Bot', seat: 1, kind: 'reserved', metadata: { diff: 'hard' } },
        ],
        settings: { speed: 'fast' },
      },
      { secret: SECRET, issuer: 'game-a', ttlSeconds: 86400 },
    );
    const mv = verifyMatchToken(match.token, { secret: SECRET, issuer: 'game-a' });
    expect(mv.sub).toBe('7');
    expect(mv.host).toEqual({ id: '7', username: 'alice' });
    expect(mv.seat).toBe(0);
    expect(mv.players[0]?.id).toBe('7');
    expect(mv.players[0]?.id === verified.sub).toBe(true);
    expect(mv.players[1]?.id).toBeNull();
    expect(mv.settings).toEqual({ speed: 'fast' });
  });

  it('rejects expired, tampered, and alg:none tokens', () => {
    const expired = signAccessToken(
      { userId: 1, username: 'alice', email: 'a@b.com', isAdmin: false },
      { secret: SECRET, issuer: 'game-a', ttlSeconds: 10, nowSeconds: 1000 },
    );
    expect(() =>
      verifyAccessToken(expired.token, { secret: SECRET, issuer: 'game-a', nowSeconds: 1010 }),
    ).toThrow(/expired/i);

    // Tampered signature
    const [h, p] = expired.token.split('.');
    const tampered = `${h}.${p}.AAAA`;
    expect(() =>
      verifyAccessToken(tampered, { secret: SECRET, issuer: 'game-a', nowSeconds: 1005 }),
    ).toThrow(/signature/i);

    // alg:none downgrade attack
    const noneHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    expect(() =>
      verifyAccessToken(`${noneHeader}.${p}.`, { secret: SECRET, issuer: 'game-a', nowSeconds: 1005 }),
    ).toThrow(/algorithm/i);
  });
});

describe('Magic-link codes, lockout, rate limits & users', () => {
  it('validates emails, 4-char unambiguous codes, and usernames', () => {
    expect(normalizeEmail('  Alice@Example.COM ')).toBe('alice@example.com');
    expect(normalizeEmail('bad-email')).toBeNull();
    expect(normalizeMagicCode(' ab-3k ')).toBe('AB3K');
    expect(normalizeMagicCode('AB0I')).toBeNull(); // 0 and I excluded
    expect(normalizeAndValidateUsername('Alice_1').ok).toBe(true);
    expect(normalizeAndValidateUsername('1bad').ok).toBe(false);
    expect(normalizeAndValidateUsername('ab').ok).toBe(false);
  });

  it('enforces 5-wrong-guess lockout per code and single-use consumption', () => {
    const meta = makeMeta({ magicCodeMaxAttempts: 5, magicVerifyMaxPerIp: 50 });
    const { code } = meta.magicLinks.issueCode('alice@example.com', '127.0.0.1');
    expect(code).toHaveLength(MAGIC_CODE_LENGTH);
    for (const ch of code) expect(MAGIC_CODE_ALPHABET).toContain(ch);

    const wrongCode = code === 'AAAA' ? 'BBBB' : 'AAAA';
    // 4 wrong guesses → INVALID_CODE
    for (let i = 0; i < 4; i += 1) {
      expect(() =>
        meta.magicLinks.verifyCode({ code: wrongCode, email: 'alice@example.com', ipAddress: '127.0.0.1' }),
      ).toThrow(/invalid or has expired/i);
    }
    // 5th wrong guess → CODE_LOCKED
    expect(() =>
      meta.magicLinks.verifyCode({ code: wrongCode, email: 'alice@example.com', ipAddress: '127.0.0.1' }),
    ).toThrow(/too many wrong guesses/i);

    // Even the real code is now locked out!
    expect(() =>
      meta.magicLinks.verifyCode({ code, email: 'alice@example.com', ipAddress: '127.0.0.1' }),
    ).toThrow(/too many wrong guesses/i);

    // Issuing a fresh code works once and cannot be reused
    const fresh = meta.magicLinks.issueCode('alice@example.com', '127.0.0.1');
    expect(
      meta.magicLinks.verifyCode({ code: fresh.code, email: 'alice@example.com', ipAddress: '127.0.0.1' }),
    ).toEqual({ email: 'alice@example.com' });
    expect(() =>
      meta.magicLinks.verifyCode({ code: fresh.code, email: 'alice@example.com', ipAddress: '127.0.0.1' }),
    ).toThrow(/already used/i);

    meta.close();
  });

  it('rejects code-only verification, enforces link token single-use & expiry, and stores HMAC-SHA256 hashes', async () => {
    const crypto = await import('node:crypto');
    const meta = makeMeta({ magicCodeMaxAttempts: 5, magicVerifyMaxPerIp: 50 });
    const issued = meta.magicLinks.issueCode('token@example.com', '127.0.0.1');

    // Token has >= 32 bytes of entropy (base64url length >= 43)
    expect(Buffer.from(issued.token, 'base64url').length).toBeGreaterThanOrEqual(32);

    // Stored hashes are neither plaintext nor plain SHA-256
    const stored = meta.db.get<{ code_hash: string; link_token_hash: string }>(
      `SELECT code_hash, link_token_hash FROM magic_link_codes WHERE email = ? ORDER BY id DESC LIMIT 1;`,
      'token@example.com',
    )!;
    const plainCodeSha = crypto.createHash('sha256').update(issued.code).digest('hex');
    const plainTokenSha = crypto.createHash('sha256').update(issued.token).digest('hex');
    expect(stored.code_hash).not.toBe(issued.code);
    expect(stored.code_hash).not.toBe(plainCodeSha);
    expect(stored.link_token_hash).not.toBe(issued.token);
    expect(stored.link_token_hash).not.toBe(plainTokenSha);

    // Code-only verification (without email) is rejected
    expect(() =>
      meta.magicLinks.verifyCode({ code: issued.code, ipAddress: '127.0.0.1' }),
    ).toThrow(/email is required/i);

    // Verifying by link token succeeds once and invalidates both token and paired code
    expect(meta.magicLinks.verifyToken({ token: issued.token, ipAddress: '127.0.0.1' })).toEqual({
      email: 'token@example.com',
    });
    expect(() =>
      meta.magicLinks.verifyToken({ token: issued.token, ipAddress: '127.0.0.1' }),
    ).toThrow(/already used/i);
    expect(() =>
      meta.magicLinks.verifyCode({ code: issued.code, email: 'token@example.com', ipAddress: '127.0.0.1' }),
    ).toThrow(/already used/i);

    // Expired code and expired link token are both rejected
    const expired = meta.magicLinks.issueCode('expired@example.com', '127.0.0.1');
    const pastIso = new Date(Date.now() - 60_000).toISOString();
    meta.db.run(`UPDATE magic_link_codes SET expires_at = ? WHERE email = ?;`, pastIso, 'expired@example.com');
    expect(() =>
      meta.magicLinks.verifyCode({ code: expired.code, email: 'expired@example.com', ipAddress: '127.0.0.1' }),
    ).toThrow(/invalid or has expired/i);
    expect(() =>
      meta.magicLinks.verifyToken({ token: expired.token, ipAddress: '127.0.0.1' }),
    ).toThrow(/invalid or has expired/i);

    // Locking the code via 5 wrong guesses also invalidates its paired link token
    const locked = meta.magicLinks.issueCode('lock@example.com', '127.0.0.1');
    const wrong = locked.code === 'AAAA' ? 'BBBB' : 'AAAA';
    for (let i = 0; i < 5; i += 1) {
      expect(() =>
        meta.magicLinks.verifyCode({ code: wrong, email: 'lock@example.com', ipAddress: '127.0.0.1' }),
      ).toThrow();
    }
    expect(() =>
      meta.magicLinks.verifyToken({ token: locked.token, ipAddress: '127.0.0.1' }),
    ).toThrow(/sign-in link is no longer valid/i);

    meta.close();
  });

  it('caps failed code verifications per email independent of IP address', () => {
    const meta = makeMeta({
      magicCodeMaxAttempts: 5,
      magicVerifyMaxPerIp: 100,
      magicVerifyMaxFailuresPerEmail: 4,
    });
    const issued = meta.magicLinks.issueCode('victim@example.com', '10.0.0.1');
    const wrong = issued.code === 'AAAA' ? 'BBBB' : 'AAAA';

    // Rotate IPs on every attempt so per-IP limit never triggers
    for (let i = 0; i < 4; i += 1) {
      expect(() =>
        meta.magicLinks.verifyCode({
          code: wrong,
          email: 'victim@example.com',
          ipAddress: `10.0.0.${i + 2}`,
        }),
      ).toThrow(/invalid or has expired/i);
    }

    // 5th attempt from yet another IP hits the per-email failure cap (429)
    expect(() =>
      meta.magicLinks.verifyCode({
        code: issued.code,
        email: 'victim@example.com',
        ipAddress: '10.0.0.99',
      }),
    ).toThrow(/too many failed sign-in attempts/i);

    meta.close();
  });

  it('invokes onUserCreated once and onUserAuthenticated on every sign-in', async () => {
    const onUserCreated = vi.fn();
    const onUserAuthenticated = vi.fn();
    const meta = makeMeta({ onUserCreated, onUserAuthenticated });

    await meta.users.findOrCreateByVerifiedEmail('hook@example.com');
    await meta.users.findOrCreateByVerifiedEmail('hook@example.com');
    expect(onUserCreated).toHaveBeenCalledTimes(1);
    expect(onUserAuthenticated).toHaveBeenCalledTimes(2);

    meta.close();
  });

  it('enforces per-email and per-IP rate limits', () => {
    const meta = makeMeta({ magicLinkMaxPerEmail: 2, magicLinkMaxPerIp: 3 });
    meta.magicLinks.assertRequestRateLimit('a@x.com', '1.2.3.4');
    meta.magicLinks.issueCode('a@x.com', '1.2.3.4');
    meta.magicLinks.assertRequestRateLimit('a@x.com', '1.2.3.4');
    meta.magicLinks.issueCode('a@x.com', '1.2.3.4');
    expect(() => meta.magicLinks.assertRequestRateLimit('a@x.com', '1.2.3.4')).toThrow(/too many/i);

    // Different email, same IP hits IP limit on 4th
    meta.magicLinks.issueCode('b@x.com', '1.2.3.4');
    expect(() => meta.magicLinks.assertRequestRateLimit('c@x.com', '1.2.3.4')).toThrow(/too many/i);
    meta.close();
  });

  it('promotes first user to admin with loud warning when ADMIN_EMAILS is unset, and overrides when set', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const metaAuto = makeMeta({ quiet: false, adminEmails: '' });
    expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/WARNING: ADMIN_EMAILS is not configured/));
    warnSpy.mockRestore();

    const first = await metaAuto.users.findOrCreateByVerifiedEmail('first@example.com');
    const second = await metaAuto.users.findOrCreateByVerifiedEmail('second@example.com');
    expect(first.user.isAdmin).toBe(true);
    expect(second.user.isAdmin).toBe(false);
    metaAuto.close();

    // When ADMIN_EMAILS is configured, first user is NOT auto-admin unless listed
    const metaExplicit = makeMeta({ adminEmails: 'boss@example.com' });
    const u1 = await metaExplicit.users.findOrCreateByVerifiedEmail('regular@example.com');
    const u2 = await metaExplicit.users.findOrCreateByVerifiedEmail('boss@example.com');
    expect(u1.user.isAdmin).toBe(false);
    expect(u2.user.isAdmin).toBe(true);
    metaExplicit.close();
  });

  it('shares an injected DatabaseSync handle with host FK tables, supports guest-ready nullable email, and preserves handle on close()', async () => {
    const sharedDb = new DatabaseSync(':memory:');
    const meta = createMetaGame({
      appId: 'shared-db-game',
      jwtSecret: SECRET,
      appBaseUrl: 'http://localhost:5173',
      db: sharedDb,
      quiet: true,
    });

    // Host creates its own table referencing framework's users(id) in the same SQLite file
    sharedDb.exec(`
      CREATE TABLE host_profiles (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        bio TEXT NOT NULL
      );
    `);

    const { user } = await meta.users.findOrCreateByVerifiedEmail('alice@example.com');
    sharedDb.prepare('INSERT INTO host_profiles (user_id, bio) VALUES (?, ?);').run(user.id, 'hello');

    // Guest-ready schema: multiple NULL emails allowed and is_guest defaults to 0
    const now = new Date().toISOString();
    sharedDb.prepare('INSERT INTO users (email, username, is_guest, created_at) VALUES (NULL, ?, 1, ?);').run('Guest1', now);
    sharedDb.prepare('INSERT INTO users (email, username, is_guest, created_at) VALUES (NULL, ?, 1, ?);').run('Guest2', now);

    // Framework migrations tracked in meta_schema_migrations
    const mig = sharedDb.prepare('SELECT version FROM meta_schema_migrations ORDER BY version ASC;').all() as { version: number }[];
    expect(mig.map((r) => r.version)).toEqual([1, 2]);

    // Closing meta does NOT close the injected host db handle
    meta.close();
    const row = sharedDb.prepare('SELECT bio FROM host_profiles WHERE user_id = ?;').get(user.id) as { bio: string };
    expect(row.bio).toBe('hello');
    sharedDb.close();
  });
});
