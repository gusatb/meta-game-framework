import type { LobbyDto, MetaUser } from '../client/types.js';
import type { DatabaseLike } from './db/sqlite.js';

export interface DevAuthEmailEvent {
  kind: 'magic_link' | 'lobby_invite';
  to: string;
  subject: string;
  code?: string;
  token?: string;
  url: string;
}

export interface OnMatchStartResult {
  matchId?: string;
  metadata?: Record<string, unknown>;
}

export type CanStartResult = boolean | { ok: boolean; error?: string };

export interface MetaGameConfig {
  appId: string;
  appName?: string;
  jwtSecret: string;
  jwtAudience?: string;
  serviceSecret?: string;
  appBaseUrl: string;
  dataDir?: string;
  db?: DatabaseLike;
  basePath?: string;
  wsPath?: string;
  allowedOrigins?: string[];
  allowLocalhostOrigins?: boolean;
  adminEmails?: string | string[];
  resendApiKey?: string;
  resendFromEmail?: string;
  devAuthLog?: boolean;
  onDevAuthEmail?: (event: DevAuthEmailEvent) => void;
  accessTokenTtlSeconds?: number;
  signupTokenTtlSeconds?: number;
  matchTokenTtlSeconds?: number;
  magicCodeTtlMs?: number;
  magicCodeMaxAttempts?: number;
  magicLinkMaxPerEmail?: number;
  magicLinkMaxPerIp?: number;
  magicVerifyMaxPerIp?: number;
  magicVerifyMaxFailuresPerEmail?: number;
  magicRateWindowMs?: number;
  chatMaxLength?: number;
  chatRateLimit?: number;
  chatRateWindowMs?: number;
  defaultMinPlayers?: number;
  defaultMaxPlayers?: number;
  maxPlayersCap?: number;
  requireReadyToStart?: boolean;
  /** Number of reverse proxies in front of the server when reading X-Forwarded-For from the right. Default: 0. */
  trustedProxyHops?: number;
  /** @deprecated Use `trustedProxyHops` instead. `true` maps to `trustedProxyHops: 1`. */
  trustProxy?: boolean;
  wsAuthTimeoutMs?: number;
  wsHeartbeatIntervalMs?: number;
  wsMaxPayloadBytes?: number;
  httpMaxBodyBytes?: number;
  quiet?: boolean;
  validateSettings?: (settings: Record<string, unknown>) => Record<string, unknown>;
  canStart?: (lobby: LobbyDto) => Promise<CanStartResult> | CanStartResult;
  onMatchStart?: (lobby: LobbyDto) => Promise<OnMatchStartResult | void> | OnMatchStartResult | void;
  onUserCreated?: (user: MetaUser) => Promise<void> | void;
  onUserAuthenticated?: (user: MetaUser) => Promise<void> | void;
  authorizeChannel?: (
    user: MetaUser | null,
    channel: string,
    mode: 'read' | 'write',
  ) => Promise<boolean | undefined> | boolean | undefined;
}

export interface ResolvedConfig {
  appId: string;
  appName: string;
  jwtSecret: string;
  jwtAudience?: string;
  serviceSecret: string | null;
  appBaseUrl: string;
  dataDir: string;
  db?: DatabaseLike;
  basePath: string;
  wsPath: string;
  allowedOrigins: string[];
  allowLocalhostOrigins: boolean;
  adminEmails: Set<string>;
  resendApiKey: string;
  resendFromEmail: string;
  devAuthLog: boolean;
  onDevAuthEmail?: (event: DevAuthEmailEvent) => void;
  accessTokenTtlSeconds: number;
  signupTokenTtlSeconds: number;
  matchTokenTtlSeconds: number;
  magicCodeTtlMs: number;
  magicCodeMaxAttempts: number;
  magicLinkMaxPerEmail: number;
  magicLinkMaxPerIp: number;
  magicVerifyMaxPerIp: number;
  magicVerifyMaxFailuresPerEmail: number;
  magicRateWindowMs: number;
  chatMaxLength: number;
  chatRateLimit: number;
  chatRateWindowMs: number;
  defaultMinPlayers: number;
  defaultMaxPlayers: number;
  maxPlayersCap: number;
  requireReadyToStart: boolean;
  trustedProxyHops: number;
  wsAuthTimeoutMs: number;
  wsHeartbeatIntervalMs: number;
  wsMaxPayloadBytes: number;
  httpMaxBodyBytes: number;
  quiet: boolean;
  validateSettings?: (settings: Record<string, unknown>) => Record<string, unknown>;
  canStart?: (lobby: LobbyDto) => Promise<CanStartResult> | CanStartResult;
  onMatchStart?: (lobby: LobbyDto) => Promise<OnMatchStartResult | void> | OnMatchStartResult | void;
  onUserCreated?: (user: MetaUser) => Promise<void> | void;
  onUserAuthenticated?: (user: MetaUser) => Promise<void> | void;
  authorizeChannel?: (
    user: MetaUser | null,
    channel: string,
    mode: 'read' | 'write',
  ) => Promise<boolean | undefined> | boolean | undefined;
}

export function normalizeBasePath(raw: string | undefined): string {
  const trimmed = String(raw ?? '/api/meta').trim();
  if (!trimmed || trimmed === '/') return '';
  const withLeading = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return withLeading.replace(/\/+$/, '');
}

export function parseCsvList(input: string | string[] | undefined): string[] {
  if (Array.isArray(input)) {
    return input.map((s) => String(s ?? '').trim()).filter(Boolean);
  }
  return String(input ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function parseAdminEmails(input: string | string[] | undefined): Set<string> {
  const out = new Set<string>();
  for (const part of parseCsvList(input)) {
    const e = part.toLowerCase();
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) {
      out.add(e);
    }
  }
  return out;
}

export function resolveConfig(config: MetaGameConfig): ResolvedConfig {
  const appId = String(config.appId ?? '').trim();
  if (!appId || !/^[a-zA-Z0-9._-]{1,64}$/.test(appId)) {
    throw new Error('MetaGameConfig.appId is required and must be 1-64 alphanumeric/._- characters');
  }

  const jwtSecret = String(config.jwtSecret ?? '').trim();
  if (!jwtSecret || jwtSecret.length < 16) {
    throw new Error('MetaGameConfig.jwtSecret is required and must be at least 16 characters');
  }

  const appBaseUrl = String(config.appBaseUrl ?? '').trim().replace(/\/+$/, '');
  if (!appBaseUrl) {
    throw new Error('MetaGameConfig.appBaseUrl is required');
  }

  const basePath = normalizeBasePath(config.basePath ?? '/api/meta');
  const wsPath = normalizeBasePath(config.wsPath ?? `${basePath}/ws`) || '/ws';
  const appName = String(config.appName ?? appId).trim() || appId;
  const adminEmails = parseAdminEmails(config.adminEmails);
  const serviceSecret = String(config.serviceSecret ?? '').trim() || null;

  if (adminEmails.size === 0 && !config.quiet) {
    console.warn(
      `[meta-game:${appId}] WARNING: ADMIN_EMAILS is not configured — the first user to sign in will automatically be promoted to admin.`,
    );
  }

  let trustedProxyHops = 0;
  if (config.trustedProxyHops !== undefined) {
    const hops = Math.floor(Number(config.trustedProxyHops));
    trustedProxyHops = Number.isFinite(hops) && hops > 0 ? hops : 0;
  } else if (config.trustProxy === true) {
    trustedProxyHops = 1;
    if (!config.quiet) {
      console.warn(
        `[meta-game:${appId}] DEPRECATION: trustProxy is deprecated; set trustedProxyHops: 1 instead.`,
      );
    }
  }

  const isProd = String(process.env.NODE_ENV ?? '').toLowerCase() === 'production';
  const allowLocalhostOrigins =
    config.allowLocalhostOrigins !== undefined ? Boolean(config.allowLocalhostOrigins) : !isProd;

  return {
    appId,
    appName,
    jwtSecret,
    jwtAudience: config.jwtAudience ? String(config.jwtAudience).trim() : undefined,
    serviceSecret,
    appBaseUrl,
    dataDir: String(config.dataDir ?? process.env.DATA_DIR ?? './data').trim() || './data',
    db: config.db,
    basePath,
    wsPath,
    allowedOrigins: parseCsvList(config.allowedOrigins),
    allowLocalhostOrigins,
    adminEmails,
    resendApiKey: String(config.resendApiKey ?? '').trim(),
    resendFromEmail:
      String(config.resendFromEmail ?? '').trim() || `${appName} <onboarding@resend.dev>`,
    devAuthLog: Boolean(config.devAuthLog),
    onDevAuthEmail: config.onDevAuthEmail,
    accessTokenTtlSeconds: Math.max(60, Math.floor(config.accessTokenTtlSeconds ?? 7 * 24 * 60 * 60)),
    signupTokenTtlSeconds: Math.max(60, Math.floor(config.signupTokenTtlSeconds ?? 15 * 60)),
    matchTokenTtlSeconds: Math.max(60, Math.floor(config.matchTokenTtlSeconds ?? 24 * 60 * 60)),
    magicCodeTtlMs: Math.max(10_000, Math.floor(config.magicCodeTtlMs ?? 15 * 60 * 1000)),
    magicCodeMaxAttempts: Math.max(1, Math.floor(config.magicCodeMaxAttempts ?? 5)),
    magicLinkMaxPerEmail: Math.max(1, Math.floor(config.magicLinkMaxPerEmail ?? 3)),
    magicLinkMaxPerIp: Math.max(1, Math.floor(config.magicLinkMaxPerIp ?? 10)),
    magicVerifyMaxPerIp: Math.max(1, Math.floor(config.magicVerifyMaxPerIp ?? 20)),
    magicVerifyMaxFailuresPerEmail: Math.max(
      1,
      Math.floor(config.magicVerifyMaxFailuresPerEmail ?? 15),
    ),
    magicRateWindowMs: Math.max(1000, Math.floor(config.magicRateWindowMs ?? 15 * 60 * 1000)),
    chatMaxLength: Math.max(1, Math.min(4000, Math.floor(config.chatMaxLength ?? 500))),
    chatRateLimit: Math.max(1, Math.floor(config.chatRateLimit ?? 8)),
    chatRateWindowMs: Math.max(1000, Math.floor(config.chatRateWindowMs ?? 10_000)),
    defaultMinPlayers: Math.max(1, Math.floor(config.defaultMinPlayers ?? 2)),
    defaultMaxPlayers: Math.max(2, Math.floor(config.defaultMaxPlayers ?? 4)),
    maxPlayersCap: Math.max(2, Math.floor(config.maxPlayersCap ?? 64)),
    requireReadyToStart: config.requireReadyToStart !== false,
    trustedProxyHops,
    wsAuthTimeoutMs: Math.max(50, Math.floor(config.wsAuthTimeoutMs ?? 5000)),
    wsHeartbeatIntervalMs: Math.max(1000, Math.floor(config.wsHeartbeatIntervalMs ?? 30_000)),
    wsMaxPayloadBytes: Math.max(1024, Math.floor(config.wsMaxPayloadBytes ?? 64 * 1024)),
    httpMaxBodyBytes: Math.max(1024, Math.floor(config.httpMaxBodyBytes ?? 64 * 1024)),
    quiet: Boolean(config.quiet),
    validateSettings: config.validateSettings,
    canStart: config.canStart,
    onMatchStart: config.onMatchStart,
    onUserCreated: config.onUserCreated,
    onUserAuthenticated: config.onUserAuthenticated,
    authorizeChannel: config.authorizeChannel,
  };
}
