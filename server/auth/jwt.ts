import crypto from 'node:crypto';
import type {
  AccessTokenPayload,
  MatchTokenPayload,
  MatchTokenPlayer,
  SignupTokenPayload,
} from '../../client/types.js';
import { MetaError } from '../errors.js';

export type TokenPurpose = 'access' | 'signup' | 'match';

export interface JwtVerifyOptions {
  secret: string;
  issuer: string;
  purpose: TokenPurpose;
  audience?: string;
  nowSeconds?: number;
}

const HEADER_B64 = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' }), 'utf8').toString('base64url');

function base64UrlEncodeJson(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}

function base64UrlDecodeJson(segment: string): Record<string, unknown> | null {
  if (!segment || !/^[A-Za-z0-9_-]+$/.test(segment)) return null;
  try {
    const raw = Buffer.from(segment, 'base64url').toString('utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function hmacSha256(signingInput: string, secret: string): Buffer {
  return crypto.createHmac('sha256', secret).update(signingInput, 'utf8').digest();
}

export function timingSafeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function signHs256Jwt(
  payload: Record<string, unknown>,
  secret: string,
): string {
  const bodyB64 = base64UrlEncodeJson(payload);
  const signingInput = `${HEADER_B64}.${bodyB64}`;
  const sigB64 = hmacSha256(signingInput, secret).toString('base64url');
  return `${signingInput}.${sigB64}`;
}

export function verifyHs256Jwt<T extends object>(
  token: string,
  opts: JwtVerifyOptions,
): T {
  const raw = String(token ?? '').trim();
  const parts = raw.split('.');
  if (parts.length !== 3) {
    throw new MetaError(401, 'INVALID_TOKEN', 'Malformed token');
  }
  const [headerB64, payloadB64, sigB64] = parts as [string, string, string];

  const header = base64UrlDecodeJson(headerB64);
  if (!header || header.alg !== 'HS256') {
    throw new MetaError(401, 'INVALID_TOKEN', 'Unsupported token algorithm');
  }

  if (!/^[A-Za-z0-9_-]+$/.test(sigB64)) {
    throw new MetaError(401, 'INVALID_TOKEN', 'Invalid token signature encoding');
  }
  const providedSig = Buffer.from(sigB64, 'base64url');
  const expectedSig = hmacSha256(`${headerB64}.${payloadB64}`, opts.secret);
  if (
    providedSig.length !== expectedSig.length ||
    !crypto.timingSafeEqual(providedSig, expectedSig)
  ) {
    throw new MetaError(401, 'INVALID_TOKEN', 'Invalid token signature');
  }

  const payload = base64UrlDecodeJson(payloadB64);
  if (!payload) {
    throw new MetaError(401, 'INVALID_TOKEN', 'Invalid token payload');
  }

  const now = opts.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
    throw new MetaError(401, 'INVALID_TOKEN', 'Token missing exp');
  }
  if (now >= payload.exp) {
    throw new MetaError(401, 'TOKEN_EXPIRED', 'Token expired');
  }
  if (payload.nbf !== undefined) {
    if (typeof payload.nbf !== 'number' || !Number.isFinite(payload.nbf) || now < payload.nbf) {
      throw new MetaError(401, 'INVALID_TOKEN', 'Token not yet valid');
    }
  }

  if (typeof payload.iss !== 'string' || payload.iss !== opts.issuer) {
    throw new MetaError(401, 'INVALID_ISSUER', 'Token issuer mismatch');
  }

  if (opts.audience !== undefined) {
    if (typeof payload.aud !== 'string' || payload.aud !== opts.audience) {
      throw new MetaError(401, 'INVALID_AUDIENCE', 'Token audience mismatch');
    }
  }

  if (payload.purpose !== opts.purpose) {
    throw new MetaError(401, 'INVALID_PURPOSE', `Expected ${opts.purpose} token`);
  }

  return payload as unknown as T;
}

export function signAccessToken(
  params: {
    userId: number;
    username: string;
    email: string | null;
    isAdmin: boolean;
  },
  opts: {
    secret: string;
    issuer: string;
    audience?: string;
    ttlSeconds: number;
    nowSeconds?: number;
  },
): { token: string; expiresAt: string; payload: AccessTokenPayload } {
  const iat = opts.nowSeconds ?? Math.floor(Date.now() / 1000);
  const exp = iat + opts.ttlSeconds;
  const payload: AccessTokenPayload = {
    purpose: 'access',
    iss: opts.issuer,
    ...(opts.audience ? { aud: opts.audience } : {}),
    sub: String(params.userId),
    username: params.username,
    email: params.email,
    is_admin: params.isAdmin,
    iat,
    exp,
  };
  return {
    token: signHs256Jwt(payload as unknown as Record<string, unknown>, opts.secret),
    expiresAt: new Date(exp * 1000).toISOString(),
    payload,
  };
}

export function signSignupToken(
  params: {
    userId: number;
    email: string | null;
  },
  opts: {
    secret: string;
    issuer: string;
    audience?: string;
    ttlSeconds: number;
    nowSeconds?: number;
  },
): { token: string; expiresAt: string; payload: SignupTokenPayload } {
  const iat = opts.nowSeconds ?? Math.floor(Date.now() / 1000);
  const exp = iat + opts.ttlSeconds;
  const payload: SignupTokenPayload = {
    purpose: 'signup',
    iss: opts.issuer,
    ...(opts.audience ? { aud: opts.audience } : {}),
    sub: String(params.userId),
    email: params.email,
    iat,
    exp,
  };
  return {
    token: signHs256Jwt(payload as unknown as Record<string, unknown>, opts.secret),
    expiresAt: new Date(exp * 1000).toISOString(),
    payload,
  };
}

export interface SignMatchTokenPlayerInput {
  id: number | string | null;
  username: string;
  seat: number;
  kind: 'user' | 'reserved';
  metadata?: Record<string, unknown> | null;
}

export function signMatchToken(
  params: {
    userId: number | string;
    seat: number;
    matchId: string;
    lobbyId: string;
    host: { id: number | string; username: string };
    players: SignMatchTokenPlayerInput[];
    settings: Record<string, unknown>;
  },
  opts: {
    secret: string;
    issuer: string;
    audience?: string;
    ttlSeconds: number;
    nowSeconds?: number;
  },
): { token: string; expiresAt: string; payload: MatchTokenPayload } {
  const iat = opts.nowSeconds ?? Math.floor(Date.now() / 1000);
  const exp = iat + opts.ttlSeconds;
  const players: MatchTokenPlayer[] = params.players.map((p) => ({
    id: p.id === null ? null : String(p.id),
    username: p.username,
    seat: p.seat,
    kind: p.kind,
    ...(p.metadata !== undefined ? { metadata: p.metadata } : {}),
  }));
  const payload: MatchTokenPayload = {
    purpose: 'match',
    iss: opts.issuer,
    ...(opts.audience ? { aud: opts.audience } : {}),
    sub: String(params.userId),
    seat: params.seat,
    match_id: params.matchId,
    lobby_id: params.lobbyId,
    host: { id: String(params.host.id), username: params.host.username },
    players,
    settings: params.settings,
    iat,
    exp,
  };
  return {
    token: signHs256Jwt(payload as unknown as Record<string, unknown>, opts.secret),
    expiresAt: new Date(exp * 1000).toISOString(),
    payload,
  };
}

function isValidSubjectId(sub: unknown): sub is string {
  return typeof sub === 'string' && /^[1-9]\d*$/.test(sub);
}

export function verifyAccessToken(
  token: string,
  opts: { secret: string; issuer: string; audience?: string; nowSeconds?: number },
): AccessTokenPayload {
  const payload = verifyHs256Jwt<AccessTokenPayload>(token, {
    ...opts,
    purpose: 'access',
  });
  if (!isValidSubjectId(payload.sub)) {
    throw new MetaError(401, 'INVALID_TOKEN', 'Invalid token subject');
  }
  if (typeof payload.username !== 'string' || !payload.username.trim()) {
    throw new MetaError(401, 'INVALID_TOKEN', 'Access token missing username');
  }
  return payload;
}

export function verifySignupToken(
  token: string,
  opts: { secret: string; issuer: string; audience?: string; nowSeconds?: number },
): SignupTokenPayload {
  const payload = verifyHs256Jwt<SignupTokenPayload>(token, {
    ...opts,
    purpose: 'signup',
  });
  if (!isValidSubjectId(payload.sub)) {
    throw new MetaError(401, 'INVALID_TOKEN', 'Invalid token subject');
  }
  return payload;
}

export function verifyMatchToken(
  token: string,
  opts: { secret: string; issuer: string; audience?: string; nowSeconds?: number },
): MatchTokenPayload {
  const payload = verifyHs256Jwt<MatchTokenPayload>(token, {
    ...opts,
    purpose: 'match',
  });
  if (!isValidSubjectId(payload.sub)) {
    throw new MetaError(401, 'INVALID_TOKEN', 'Invalid match token subject');
  }
  if (typeof payload.match_id !== 'string' || !payload.match_id) {
    throw new MetaError(401, 'INVALID_TOKEN', 'Invalid match_id');
  }
  if (typeof payload.seat !== 'number' || !Number.isInteger(payload.seat) || payload.seat < 0) {
    throw new MetaError(401, 'INVALID_TOKEN', 'Invalid seat');
  }
  return payload;
}
