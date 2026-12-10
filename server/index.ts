import type { IncomingMessage, Server as HttpServer, ServerResponse } from 'node:http';
import type {
  AccessTokenPayload,
  MatchTokenPayload,
  SignupTokenPayload,
} from '../client/types.js';
import {
  resolveConfig,
  type MetaGameConfig,
  type ResolvedConfig,
} from './config.js';
import { openSqliteDb, type DatabaseLike, type SqliteDb } from './db/sqlite.js';
import { runMetaMigrations } from './db/migrations.js';
import {
  verifyAccessToken,
  verifyMatchToken,
  verifySignupToken,
} from './auth/jwt.js';
import { MagicLinkService } from './auth/magicLink.js';
import { UsersService } from './modules/users.js';
import { FriendsService } from './modules/friends.js';
import { PresenceService } from './modules/presence.js';
import { LobbiesService } from './modules/lobbies.js';
import { ChatService } from './modules/chat.js';
import { OriginChecker } from './http/cors.js';
import { createMetaHttpHandler, type HttpHandler } from './http/router.js';
import { MetaWsHub } from './ws/hub.js';

export interface KoaContextLike {
  req: IncomingMessage;
  res: ServerResponse;
  respond?: boolean;
}

export interface MetaGameInstance {
  readonly config: ResolvedConfig;
  readonly db: SqliteDb;
  readonly users: UsersService;
  readonly friends: FriendsService;
  readonly presence: PresenceService;
  readonly lobbies: LobbiesService;
  readonly chat: ChatService;
  readonly magicLinks: MagicLinkService;
  readonly ws: MetaWsHub;

  /** Framework-agnostic `(req, res, next?) => Promise<boolean>` HTTP handler. */
  readonly handler: HttpHandler;

  /** Express-compatible `(req, res, next)` middleware wrapper. */
  expressMiddleware(): (req: IncomingMessage, res: ServerResponse, next: (err?: unknown) => void) => void;

  /** Koa-compatible `(ctx, next)` middleware wrapper. */
  koaMiddleware(): (ctx: KoaContextLike, next: () => Promise<unknown>) => Promise<void>;

  /** Attach the framework WebSocket server to an existing Node `http.Server` (handles `wsPath` only). */
  attachWebSocket(httpServer: HttpServer): void;

  /** Verify an access JWT issued by this app instance. */
  verifyAccessToken(token: string): AccessTokenPayload;

  /** Verify a short-lived signup JWT issued by this app instance. */
  verifySignupToken(token: string): SignupTokenPayload;

  /** Verify a per-player match JWT issued by this app instance. */
  verifyMatchToken(token: string): MatchTokenPayload;

  /** Push a game-defined custom notification event to a connected user over the meta WebSocket. */
  emitToUser(userId: number, event: string, payload: unknown): void;

  /** Gracefully close WebSocket connections, timers, and the SQLite handle (if owned by the framework). */
  close(): void;
}

export function createMetaGame(userConfig: MetaGameConfig): MetaGameInstance {
  const config = resolveConfig(userConfig);
  const db = openSqliteDb({ db: config.db, dataDir: config.dataDir });
  runMetaMigrations(db);

  const origins = new OriginChecker(config.allowedOrigins, {
    allowLocalhost: config.allowLocalhostOrigins,
  });
  const magicLinks = new MagicLinkService(db, config);
  const users = new UsersService(db, config);
  const friends = new FriendsService(db);
  const presence = new PresenceService(db);
  const lobbies = new LobbiesService(db, config, friends, presence);
  const chat = new ChatService(db, config, friends, lobbies);
  const ws = new MetaWsHub(config, origins, users, friends, presence, lobbies, chat);

  const handler = createMetaHttpHandler({
    config,
    origins,
    magicLinks,
    users,
    friends,
    presence,
    lobbies,
    chat,
    wsHub: ws,
  });

  return {
    config,
    db,
    users,
    friends,
    presence,
    lobbies,
    chat,
    magicLinks,
    ws,
    handler,

    expressMiddleware() {
      return (req, res, next) => {
        void handler(req, res, next);
      };
    },

    koaMiddleware() {
      return async (ctx, next) => {
        const url = new URL(ctx.req.url ?? '/', 'http://localhost');
        const pathname = url.pathname;
        const isInScope =
          config.basePath === '' ||
          pathname === config.basePath ||
          pathname.startsWith(`${config.basePath}/`);

        if (!isInScope) {
          await next();
          return;
        }

        let passedToNext = false;
        const handled = await handler(ctx.req, ctx.res, () => {
          passedToNext = true;
        });
        if (handled && !passedToNext) {
          ctx.respond = false;
          return;
        }
        await next();
      };
    },

    attachWebSocket(httpServer: HttpServer) {
      ws.attach(httpServer);
    },

    verifyAccessToken(token: string) {
      return verifyAccessToken(token, {
        secret: config.jwtSecret,
        issuer: config.appId,
        audience: config.jwtAudience,
      });
    },

    verifySignupToken(token: string) {
      return verifySignupToken(token, {
        secret: config.jwtSecret,
        issuer: config.appId,
        audience: config.jwtAudience,
      });
    },

    verifyMatchToken(token: string) {
      return verifyMatchToken(token, {
        secret: config.jwtSecret,
        issuer: config.appId,
        audience: config.jwtAudience,
      });
    },

    emitToUser(userId: number, event: string, payload: unknown) {
      ws.emitCustomToUser(userId, event, payload);
    },

    close() {
      ws.close();
      db.close();
    },
  };
}

export {
  MetaError,
  isMetaError,
} from './errors.js';
export {
  verifyAccessToken,
  verifySignupToken,
  verifyMatchToken,
  signAccessToken,
  signSignupToken,
  signMatchToken,
} from './auth/jwt.js';
export {
  MAGIC_CODE_ALPHABET,
  MAGIC_CODE_LENGTH,
  MAGIC_LINK_TOKEN_BYTES,
  normalizeEmail,
  normalizeMagicCode,
  normalizeMagicLinkToken,
} from './auth/magicLink.js';
export {
  USERNAME_MIN_LEN,
  USERNAME_MAX_LEN,
  USERNAME_PATTERN,
  normalizeAndValidateUsername,
} from './auth/username.js';
export {
  dmChannelKey,
  lobbyChannelKey,
  gameChannelKey,
  parseChannel,
} from './modules/chat.js';
export { openSqliteDb, type DatabaseLike, type SqliteDb } from './db/sqlite.js';
export { runMetaMigrations } from './db/migrations.js';
export type {
  MetaGameConfig,
  ResolvedConfig,
  DevAuthEmailEvent,
  OnMatchStartResult,
  CanStartResult,
} from './config.js';
export type * from '../client/types.js';
