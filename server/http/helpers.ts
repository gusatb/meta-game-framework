import type { IncomingMessage, ServerResponse } from 'node:http';
import type { MetaUser } from '../../client/types.js';
import type { ResolvedConfig } from '../config.js';
import { MetaError } from '../errors.js';
import {
  timingSafeEqualString,
  verifyAccessToken,
  verifySignupToken,
} from '../auth/jwt.js';
import type { MagicLinkService } from '../auth/magicLink.js';
import type { UsersService } from '../modules/users.js';
import type { FriendsService } from '../modules/friends.js';
import type { PresenceService } from '../modules/presence.js';
import type { LobbiesService } from '../modules/lobbies.js';
import type { ChatService } from '../modules/chat.js';
import type { MetaWsHub } from '../ws/hub.js';
import type { OriginChecker } from './cors.js';

export interface RouteDeps {
  config: ResolvedConfig;
  origins: OriginChecker;
  magicLinks: MagicLinkService;
  users: UsersService;
  friends: FriendsService;
  presence: PresenceService;
  lobbies: LobbiesService;
  chat: ChatService;
  wsHub: MetaWsHub;
}

export interface RouteContext extends RouteDeps {
  readBody(req: IncomingMessage): Promise<Record<string, unknown>>;
  requireAccessUser(req: IncomingMessage): MetaUser;
  optionalAccessUser(req: IncomingMessage): MetaUser | null;
  requireSignupOrAccessUser(req: IncomingMessage): { user: MetaUser; purpose: 'signup' | 'access' };
  requireServiceAuth(req: IncomingMessage): void;
}

export type SubRouter = (
  ctx: RouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  subPath: string,
  query: URLSearchParams,
) => Promise<boolean>;

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  const payload = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(payload, 'utf8'));
  res.end(payload);
}

export async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<Record<string, unknown>> {
  const preParsed = (req as IncomingMessage & { body?: unknown }).body;
  if (preParsed && typeof preParsed === 'object' && !Array.isArray(preParsed)) {
    return preParsed as Record<string, unknown>;
  }

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      total += buf.length;
      if (total > maxBytes) {
        fail(
          new MetaError(
            413,
            'PAYLOAD_TOO_LARGE',
            `Request body exceeds ${maxBytes} byte limit`,
          ),
        );
        // Drain remaining bytes so the HTTP 413 response flushes instead of resetting TCP.
        req.resume();
        return;
      }
      chunks.push(buf);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new MetaError(400, 'INVALID_JSON', 'Request body must be a JSON object'));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new MetaError(400, 'INVALID_JSON', 'Malformed JSON body'));
      }
    });

    req.on('error', (err) => fail(err));
  });
}

export function extractBearer(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return null;
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

export function getClientIp(req: IncomingMessage, trustedProxyHops: number): string | null {
  if (trustedProxyHops > 0) {
    const raw = req.headers['x-forwarded-for'];
    const combined = Array.isArray(raw) ? raw.join(',') : typeof raw === 'string' ? raw : '';
    if (combined.trim()) {
      const parts = combined
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      // Count trusted proxy hops from the right so client-supplied leading entries are ignored.
      if (parts.length >= trustedProxyHops) {
        const candidate = parts[parts.length - trustedProxyHops];
        if (candidate) return candidate.slice(0, 64);
      }
    }
  }
  const remote = req.socket?.remoteAddress;
  return remote ? remote.slice(0, 64) : null;
}

export function parseIntParam(raw: string, name: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new MetaError(400, 'BAD_REQUEST', `Invalid ${name}`);
  }
  return n;
}

export function parseNonNegIntParam(raw: string, name: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new MetaError(400, 'BAD_REQUEST', `Invalid ${name}`);
  }
  return n;
}

export function createRouteContext(deps: RouteDeps): RouteContext {
  const { config, users } = deps;

  return {
    ...deps,
    readBody: (req) => readJsonBody(req, config.httpMaxBodyBytes),

    requireAccessUser(req: IncomingMessage): MetaUser {
      const token = extractBearer(req);
      if (!token) throw new MetaError(401, 'UNAUTHORIZED', 'Unauthorized');
      const payload = verifyAccessToken(token, {
        secret: config.jwtSecret,
        issuer: config.appId,
        audience: config.jwtAudience,
      });
      const user = users.getById(Number(payload.sub));
      if (!user) throw new MetaError(401, 'UNAUTHORIZED', 'Unauthorized');
      if (user.needsUsername) {
        throw new MetaError(403, 'NEED_USERNAME', 'Choose a username to continue');
      }
      return user;
    },

    optionalAccessUser(req: IncomingMessage): MetaUser | null {
      const token = extractBearer(req);
      if (!token) return null;
      try {
        const payload = verifyAccessToken(token, {
          secret: config.jwtSecret,
          issuer: config.appId,
          audience: config.jwtAudience,
        });
        const user = users.getById(Number(payload.sub));
        return user && !user.needsUsername ? user : null;
      } catch {
        return null;
      }
    },

    requireSignupOrAccessUser(req: IncomingMessage): { user: MetaUser; purpose: 'signup' | 'access' } {
      const token = extractBearer(req);
      if (!token) throw new MetaError(401, 'UNAUTHORIZED', 'Unauthorized');

      try {
        const payload = verifyAccessToken(token, {
          secret: config.jwtSecret,
          issuer: config.appId,
          audience: config.jwtAudience,
        });
        const user = users.getById(Number(payload.sub));
        if (!user) throw new MetaError(401, 'UNAUTHORIZED', 'Unauthorized');
        return { user, purpose: 'access' };
      } catch {
        const payload = verifySignupToken(token, {
          secret: config.jwtSecret,
          issuer: config.appId,
          audience: config.jwtAudience,
        });
        const user = users.getById(Number(payload.sub));
        if (!user) throw new MetaError(401, 'UNAUTHORIZED', 'Unauthorized');
        return { user, purpose: 'signup' };
      }
    },

    requireServiceAuth(req: IncomingMessage): void {
      if (!config.serviceSecret) {
        throw new MetaError(503, 'SERVICE_AUTH_DISABLED', 'SERVICE_SECRET is not configured');
      }
      const token = extractBearer(req);
      if (!token || !timingSafeEqualString(token, config.serviceSecret)) {
        throw new MetaError(401, 'UNAUTHORIZED', 'Invalid service credentials');
      }
    },
  };
}
