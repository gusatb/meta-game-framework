import crypto from 'node:crypto';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { createMetaGame, type MetaGameConfig, type MetaGameInstance } from '../server/index.js';

export interface StandaloneServerOptions extends Partial<MetaGameConfig> {
  port?: number;
  host?: string;
  installSignalHandlers?: boolean;
}

export interface RunningStandaloneServer {
  meta: MetaGameInstance;
  httpServer: http.Server;
  port: number;
  host: string;
  baseUrl: string;
  close(): Promise<void>;
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw == null || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.floor(n) : fallback;
}

function envBool(name: string, fallback = false): boolean {
  const raw = process.env[name];
  if (raw == null || raw.trim() === '') return fallback;
  return /^(1|true|yes|on)$/i.test(raw.trim());
}

function envOptionalBool(name: string): boolean | undefined {
  const raw = process.env[name];
  if (raw == null || raw.trim() === '') return undefined;
  return /^(1|true|yes|on)$/i.test(raw.trim());
}

export function configFromEnv(overrides: Partial<MetaGameConfig> = {}): MetaGameConfig {
  const isProd = String(process.env.NODE_ENV ?? '').toLowerCase() === 'production';
  const appId = overrides.appId ?? process.env.APP_ID ?? 'meta-game';
  const rawSecret = overrides.jwtSecret ?? process.env.JWT_SECRET ?? '';
  let jwtSecret = String(rawSecret).trim();

  if (!jwtSecret) {
    if (isProd) {
      throw new Error('JWT_SECRET must be set in production (at least 16 characters)');
    }
    jwtSecret = crypto.randomBytes(32).toString('base64url');
    if (!overrides.quiet) {
      console.warn(
        `[meta-game:${appId}] JWT_SECRET is not set; generated an ephemeral secret for this process (tokens will not survive a restart).`,
      );
    }
  } else if (jwtSecret.length < 16) {
    throw new Error('JWT_SECRET must be at least 16 characters');
  }

  const allowLocalhostOrigins =
    overrides.allowLocalhostOrigins ?? envOptionalBool('ALLOW_LOCALHOST_ORIGINS');
  const trustedProxyHops =
    overrides.trustedProxyHops ??
    (process.env.TRUSTED_PROXY_HOPS != null && process.env.TRUSTED_PROXY_HOPS.trim() !== ''
      ? envInt('TRUSTED_PROXY_HOPS', 0)
      : undefined);

  return {
    appId,
    appName: overrides.appName ?? process.env.APP_NAME ?? appId,
    jwtAudience: overrides.jwtAudience ?? (process.env.JWT_AUDIENCE || undefined),
    serviceSecret: overrides.serviceSecret ?? (process.env.SERVICE_SECRET || undefined),
    appBaseUrl: overrides.appBaseUrl ?? process.env.APP_BASE_URL ?? 'http://localhost:5173',
    dataDir: overrides.dataDir ?? process.env.DATA_DIR ?? './data',
    basePath: overrides.basePath ?? process.env.META_BASE_PATH ?? '/api/meta',
    wsPath: overrides.wsPath ?? (process.env.META_WS_PATH || undefined),
    allowedOrigins:
      overrides.allowedOrigins ??
      (process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(',') : []),
    ...(allowLocalhostOrigins !== undefined ? { allowLocalhostOrigins } : {}),
    ...(trustedProxyHops !== undefined ? { trustedProxyHops } : {}),
    adminEmails: overrides.adminEmails ?? process.env.ADMIN_EMAILS ?? '',
    resendApiKey: overrides.resendApiKey ?? process.env.RESEND_API_KEY ?? '',
    resendFromEmail: overrides.resendFromEmail ?? process.env.RESEND_FROM_EMAIL ?? '',
    devAuthLog: overrides.devAuthLog ?? envBool('DEV_AUTH_LOG', false),
    accessTokenTtlSeconds:
      overrides.accessTokenTtlSeconds ?? envInt('ACCESS_TOKEN_TTL_SECONDS', 7 * 24 * 60 * 60),
    signupTokenTtlSeconds:
      overrides.signupTokenTtlSeconds ?? envInt('SIGNUP_TOKEN_TTL_SECONDS', 15 * 60),
    matchTokenTtlSeconds:
      overrides.matchTokenTtlSeconds ?? envInt('MATCH_TOKEN_TTL_SECONDS', 24 * 60 * 60),
    ...overrides,
    jwtSecret,
  };
}

export async function startStandaloneServer(
  options: StandaloneServerOptions = {},
): Promise<RunningStandaloneServer> {
  const {
    port = envInt('PORT', 8000),
    host = process.env.HOST ?? '0.0.0.0',
    installSignalHandlers = true,
    ...configOverrides
  } = options;

  const meta = createMetaGame(configFromEnv(configOverrides));

  const httpServer = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if ((req.method ?? 'GET').toUpperCase() === 'GET' && url.pathname === '/health') {
      const payload = JSON.stringify({ ok: true, appId: meta.config.appId });
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Length', Buffer.byteLength(payload, 'utf8'));
      res.end(payload);
      return;
    }

    void meta.handler(req, res).then((handled) => {
      if (!handled && !res.headersSent) {
        res.statusCode = 404;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ error: 'Not found', code: 'NOT_FOUND' }));
      }
    });
  });

  meta.attachWebSocket(httpServer);

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, host, () => {
      httpServer.off('error', reject);
      resolve();
    });
  });

  const addr = httpServer.address();
  const boundPort = typeof addr === 'object' && addr ? addr.port : port;
  const displayHost = host === '0.0.0.0' ? '127.0.0.1' : host;
  const baseUrl = `http://${displayHost}:${boundPort}`;

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    meta.close();
    await new Promise<void>((resolve) => {
      const fallback = setTimeout(resolve, 2000);
      fallback.unref?.();
      httpServer.close(() => {
        clearTimeout(fallback);
        resolve();
      });
    });
  };

  if (installSignalHandlers) {
    const onSignal = (signal: string) => {
      if (!meta.config.quiet) {
        console.log(`[meta-game:${meta.config.appId}] ${signal} received, shutting down gracefully`);
      }
      const killTimer = setTimeout(() => process.exit(1), 8000);
      killTimer.unref?.();
      void close().then(() => {
        clearTimeout(killTimer);
        process.exit(0);
      });
    };
    process.once('SIGTERM', () => onSignal('SIGTERM'));
    process.once('SIGINT', () => onSignal('SIGINT'));
  }

  if (!meta.config.quiet) {
    console.log(
      `[meta-game:${meta.config.appId}] listening on ${host}:${boundPort} (HTTP ${meta.config.basePath}, WS ${meta.config.wsPath})`,
    );
  }

  return {
    meta,
    httpServer,
    port: boundPort,
    host,
    baseUrl,
    close,
  };
}

const isMain =
  process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

if (isMain) {
  startStandaloneServer().catch((err) => {
    console.error('[meta-game] failed to start standalone server:', err);
    process.exit(1);
  });
}
