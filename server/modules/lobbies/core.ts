import crypto from 'node:crypto';
import type {
  LobbyDto,
  LobbyInviteDto,
  LobbySeat,
  LobbyStatus,
  LobbyVisibility,
  MatchTokenResponse,
  OpenLobbySummary,
} from '../../../client/types.js';
import type { ResolvedConfig } from '../../config.js';
import type { SqliteDb } from '../../db/sqlite.js';
import { MetaError } from '../../errors.js';
import { MAGIC_CODE_ALPHABET } from '../../auth/magicLink.js';
import type { FriendsService } from '../friends.js';
import type { PresenceService } from '../presence.js';

const LOBBY_CODE_LENGTH = 6;

export function generateLobbyId(): string {
  return `lob_${crypto.randomBytes(9).toString('base64url')}`;
}

export function generateMatchId(): string {
  return `m_${crypto.randomBytes(9).toString('base64url')}`;
}

export function generateLobbyCode(): string {
  let out = '';
  for (let i = 0; i < LOBBY_CODE_LENGTH; i += 1) {
    out += MAGIC_CODE_ALPHABET[crypto.randomInt(0, MAGIC_CODE_ALPHABET.length)];
  }
  return out;
}

export function normalizeLobbyCode(raw: unknown): string {
  return String(raw ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

export interface LobbyRow {
  id: string;
  code: string;
  host_user_id: number;
  host_username: string;
  visibility: LobbyVisibility;
  status: LobbyStatus;
  min_players: number;
  max_players: number;
  settings_json: string;
  match_id: string | null;
  created_at: string;
  updated_at: string;
}

interface LobbyMemberRow {
  id: number;
  lobby_id: string;
  seat_index: number;
  kind: 'user' | 'reserved';
  user_id: number | null;
  username: string | null;
  label: string | null;
  metadata_json: string | null;
  is_ready: number;
  joined_at: string;
}

export interface LobbyStartResult {
  lobby: LobbyDto;
  matchId: string;
  tokensByUserId: Map<number, MatchTokenResponse>;
  metadata?: Record<string, unknown>;
}

export interface LobbyEventsSink {
  onLobbyUpdated(lobby: LobbyDto, notifyUserIds?: number[]): void;
  onLobbyListUpdated(reason: string, lobbyId?: string): void;
  onLobbyStarted(result: LobbyStartResult): void;
  onLobbyFinished(lobbyId: string, matchId: string, memberUserIds: number[]): void;
  onLobbyCancelled(lobbyId: string, reason: string, memberUserIds: number[]): void;
  onLobbyKicked(lobbyId: string, kickedUserId: number, byUserId: number): void;
  onInviteReceived(toUserId: number, invite: LobbyInviteDto): void;
  onInviteUpdated(toUserId: number | null, inviteId: number, lobbyId: string, status: string): void;
}

export interface LobbyCtx {
  readonly db: SqliteDb;
  readonly config: ResolvedConfig;
  readonly friends: FriendsService;
  readonly presence: PresenceService;
  getEvents(): LobbyEventsSink | null;
}

export function parseJsonObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

export function parseNullableJsonObject(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

export function sanitizeSettings(config: ResolvedConfig, raw: unknown): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new MetaError(400, 'INVALID_SETTINGS', 'settings must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  const serialized = JSON.stringify(obj);
  if (serialized.length > 16_384) {
    throw new MetaError(400, 'SETTINGS_TOO_LARGE', 'settings JSON exceeds 16KB limit');
  }
  if (config.validateSettings) {
    try {
      const validated = config.validateSettings(obj);
      if (!validated || typeof validated !== 'object' || Array.isArray(validated)) {
        throw new Error('validateSettings must return an object');
      }
      return validated;
    } catch (err) {
      if (err instanceof MetaError) throw err;
      throw new MetaError(400, 'INVALID_SETTINGS', String((err as Error)?.message || 'Invalid lobby settings'));
    }
  }
  return obj;
}

export function sanitizeMetadata(raw: unknown): Record<string, unknown> | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new MetaError(400, 'INVALID_METADATA', 'metadata must be a JSON object or null');
  }
  const serialized = JSON.stringify(raw);
  if (serialized.length > 4096) {
    throw new MetaError(400, 'METADATA_TOO_LARGE', 'metadata JSON exceeds 4KB limit');
  }
  return raw as Record<string, unknown>;
}

export function loadSeats(db: SqliteDb, lobbyId: string): LobbySeat[] {
  const rows = db.all<LobbyMemberRow>(
    `SELECT lm.id, lm.lobby_id, lm.seat_index, lm.kind, lm.user_id, lm.label, lm.metadata_json,
            lm.is_ready, lm.joined_at, u.username
     FROM lobby_members lm
     LEFT JOIN users u ON u.id = lm.user_id
     WHERE lm.lobby_id = ?
     ORDER BY lm.seat_index ASC;`,
    lobbyId,
  );
  return rows.map((r): LobbySeat => {
    if (r.kind === 'reserved') {
      return {
        kind: 'reserved',
        seat: Number(r.seat_index),
        userId: null,
        label: String(r.label ?? 'Reserved'),
        metadata: parseNullableJsonObject(r.metadata_json),
        isReady: true,
        joinedAt: String(r.joined_at),
      };
    }
    return {
      kind: 'user',
      seat: Number(r.seat_index),
      userId: Number(r.user_id),
      username: String(r.username ?? `User ${r.user_id}`),
      isReady: Boolean(r.is_ready),
      joinedAt: String(r.joined_at),
    };
  });
}

export function toLobbyDto(db: SqliteDb, row: LobbyRow, seats?: LobbySeat[]): LobbyDto {
  const resolvedSeats = seats ?? loadSeats(db, row.id);
  const maxPlayers = Number(row.max_players);
  return {
    id: String(row.id),
    code: String(row.code),
    hostUserId: Number(row.host_user_id),
    hostUsername: String(row.host_username),
    visibility: row.visibility,
    status: row.status,
    minPlayers: Number(row.min_players),
    maxPlayers,
    settings: parseJsonObject(row.settings_json),
    matchId: row.match_id ? String(row.match_id) : null,
    seats: resolvedSeats,
    seatsFilled: resolvedSeats.length,
    seatsOpen: Math.max(0, maxPlayers - resolvedSeats.length),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function getLobbyById(db: SqliteDb, lobbyId: string): LobbyDto | null {
  const id = String(lobbyId ?? '').trim();
  if (!id) return null;
  const row = db.get<LobbyRow>(
    `SELECT l.*, u.username AS host_username
     FROM lobbies l
     JOIN users u ON u.id = l.host_user_id
     WHERE l.id = ? LIMIT 1;`,
    id,
  );
  return row ? toLobbyDto(db, row) : null;
}

export function getLobbyByCode(db: SqliteDb, code: string): LobbyDto | null {
  const norm = normalizeLobbyCode(code);
  if (!norm) return null;
  const row = db.get<LobbyRow>(
    `SELECT l.*, u.username AS host_username
     FROM lobbies l
     JOIN users u ON u.id = l.host_user_id
     WHERE l.code = ? COLLATE NOCASE LIMIT 1;`,
    norm,
  );
  return row ? toLobbyDto(db, row) : null;
}

export function getLobbyByMatchId(db: SqliteDb, matchId: string): LobbyDto | null {
  const id = String(matchId ?? '').trim();
  if (!id) return null;
  const row = db.get<LobbyRow>(
    `SELECT l.*, u.username AS host_username
     FROM lobbies l
     JOIN users u ON u.id = l.host_user_id
     WHERE l.match_id = ? LIMIT 1;`,
    id,
  );
  return row ? toLobbyDto(db, row) : null;
}

export function isLobbyMember(db: SqliteDb, lobbyId: string, userId: number): boolean {
  const row = db.get<{ one: number }>(
    `SELECT 1 AS one FROM lobby_members WHERE lobby_id = ? AND user_id = ? LIMIT 1;`,
    lobbyId,
    userId,
  );
  return Boolean(row);
}

export function isMatchMember(db: SqliteDb, matchId: string, userId: number): boolean {
  const row = db.get<{ one: number }>(
    `SELECT 1 AS one
     FROM lobby_members lm
     JOIN lobbies l ON l.id = lm.lobby_id
     WHERE l.match_id = ? AND lm.user_id = ?
     LIMIT 1;`,
    matchId,
    userId,
  );
  return Boolean(row);
}

export function getHumanMemberIds(db: SqliteDb, lobbyId: string): number[] {
  const rows = db.all<{ user_id: number }>(
    `SELECT user_id FROM lobby_members WHERE lobby_id = ? AND user_id IS NOT NULL ORDER BY seat_index ASC;`,
    lobbyId,
  );
  return rows.map((r) => Number(r.user_id));
}

export function getLobbyForViewer(db: SqliteDb, lobbyId: string, viewerId: number): LobbyDto {
  const lobby = getLobbyById(db, lobbyId);
  if (!lobby) {
    throw new MetaError(404, 'NOT_FOUND', 'Lobby not found');
  }
  if (lobby.visibility === 'open' || lobby.hostUserId === viewerId || isLobbyMember(db, lobby.id, viewerId)) {
    return lobby;
  }
  const invited = db.get<{ id: number }>(
    `SELECT id FROM lobby_invites WHERE lobby_id = ? AND to_user_id = ? AND status = 'pending' LIMIT 1;`,
    lobby.id,
    viewerId,
  );
  if (invited) return lobby;
  throw new MetaError(403, 'FORBIDDEN', 'You do not have access to this private lobby');
}

export function listOpenLobbies(ctx: LobbyCtx, viewerId: number): OpenLobbySummary[] {
  const rows = ctx.db.all<LobbyRow>(
    `SELECT l.*, u.username AS host_username
     FROM lobbies l
     JOIN users u ON u.id = l.host_user_id
     WHERE l.visibility = 'open'
       AND l.status = 'waiting'
     ORDER BY l.created_at DESC;`,
  );

  const out: OpenLobbySummary[] = [];
  for (const row of rows) {
    if (ctx.friends.isBlockedBetween(viewerId, Number(row.host_user_id))) continue;
    const seats = loadSeats(ctx.db, row.id);
    const maxPlayers = Number(row.max_players);
    const viewerIsSeated = seats.some((s) => s.kind === 'user' && s.userId === viewerId);
    if (seats.length >= maxPlayers && !viewerIsSeated) continue;
    out.push({
      id: String(row.id),
      code: String(row.code),
      hostUserId: Number(row.host_user_id),
      hostUsername: String(row.host_username),
      visibility: row.visibility,
      minPlayers: Number(row.min_players),
      maxPlayers,
      seatsFilled: seats.length,
      seatsOpen: Math.max(0, maxPlayers - seats.length),
      settings: parseJsonObject(row.settings_json),
      seats,
      viewerIsSeated,
      createdAt: String(row.created_at),
    });
  }
  return out;
}

export function listUserLobbies(db: SqliteDb, userId: number): LobbyDto[] {
  const rows = db.all<LobbyRow>(
    `SELECT l.*, u.username AS host_username
     FROM lobbies l
     JOIN lobby_members lm ON lm.lobby_id = l.id
     JOIN users u ON u.id = l.host_user_id
     WHERE lm.user_id = ?
       AND l.status IN ('waiting', 'started')
     ORDER BY l.updated_at DESC;`,
    userId,
  );
  return rows.map((r) => toLobbyDto(db, r));
}

export function createLobby(
  ctx: LobbyCtx,
  hostUserId: number,
  opts: {
    visibility?: LobbyVisibility;
    minPlayers?: number;
    maxPlayers?: number;
    settings?: Record<string, unknown>;
  } = {},
): LobbyDto {
  const visibility: LobbyVisibility = opts.visibility === 'open' ? 'open' : 'private';
  const minPlayers = Math.floor(Number(opts.minPlayers ?? ctx.config.defaultMinPlayers));
  const maxPlayers = Math.floor(Number(opts.maxPlayers ?? ctx.config.defaultMaxPlayers));

  if (!Number.isInteger(minPlayers) || minPlayers < 1) {
    throw new MetaError(400, 'BAD_REQUEST', 'minPlayers must be at least 1');
  }
  if (!Number.isInteger(maxPlayers) || maxPlayers < minPlayers || maxPlayers > ctx.config.maxPlayersCap) {
    throw new MetaError(
      400,
      'BAD_REQUEST',
      `maxPlayers must be between ${minPlayers} and ${ctx.config.maxPlayersCap}`,
    );
  }

  const settings = sanitizeSettings(ctx.config, opts.settings);
  const nowIso = new Date().toISOString();

  const lobby = ctx.db.transaction(() => {
    const host = ctx.db.get<{ id: number; username: string | null }>(
      `SELECT id, username FROM users WHERE id = ? LIMIT 1;`,
      hostUserId,
    );
    if (!host || !host.username) {
      throw new MetaError(400, 'INVALID_USER', 'Host user not found');
    }

    const id = generateLobbyId();
    let code = '';
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const candidate = generateLobbyCode();
      const clash = ctx.db.get<{ id: string }>(
        `SELECT id FROM lobbies WHERE code = ? COLLATE NOCASE LIMIT 1;`,
        candidate,
      );
      if (!clash) {
        code = candidate;
        break;
      }
    }
    if (!code) {
      throw new MetaError(503, 'CODE_ALLOC_FAILED', 'Could not allocate lobby code');
    }

    ctx.db.run(
      `INSERT INTO lobbies (id, code, host_user_id, visibility, status, min_players, max_players, settings_json, match_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'waiting', ?, ?, ?, NULL, ?, ?);`,
      id,
      code,
      hostUserId,
      visibility,
      minPlayers,
      maxPlayers,
      JSON.stringify(settings),
      nowIso,
      nowIso,
    );

    ctx.db.run(
      `INSERT INTO lobby_members (lobby_id, seat_index, kind, user_id, label, metadata_json, is_ready, joined_at)
       VALUES (?, 0, 'user', ?, NULL, NULL, 1, ?);`,
      id,
      hostUserId,
      nowIso,
    );

    return getLobbyById(ctx.db, id)!;
  });

  ctx.presence.refreshUser(hostUserId);
  const events = ctx.getEvents();
  events?.onLobbyUpdated(lobby);
  if (lobby.visibility === 'open') {
    events?.onLobbyListUpdated('lobby_created', lobby.id);
  }
  return lobby;
}

export function updateLobbySettings(
  ctx: LobbyCtx,
  lobbyId: string,
  hostUserId: number,
  patch: {
    settings?: Record<string, unknown>;
    visibility?: LobbyVisibility;
    minPlayers?: number;
    maxPlayers?: number;
  },
): LobbyDto {
  const nowIso = new Date().toISOString();
  let visibilityChangedOrOpen = false;

  const lobby = ctx.db.transaction(() => {
    const existing = getLobbyById(ctx.db, lobbyId);
    if (!existing) throw new MetaError(404, 'NOT_FOUND', 'Lobby not found');
    if (existing.hostUserId !== hostUserId) {
      throw new MetaError(403, 'FORBIDDEN', 'Only the host can update lobby settings');
    }
    if (existing.status !== 'waiting') {
      throw new MetaError(400, 'LOBBY_NOT_WAITING', 'Lobby can only be updated while waiting');
    }

    const nextVisibility = patch.visibility ?? existing.visibility;
    if (nextVisibility !== 'open' && nextVisibility !== 'private') {
      throw new MetaError(400, 'BAD_REQUEST', 'visibility must be open or private');
    }
    const nextMin = patch.minPlayers != null ? Math.floor(Number(patch.minPlayers)) : existing.minPlayers;
    const nextMax = patch.maxPlayers != null ? Math.floor(Number(patch.maxPlayers)) : existing.maxPlayers;

    if (!Number.isInteger(nextMin) || nextMin < 1) {
      throw new MetaError(400, 'BAD_REQUEST', 'minPlayers must be at least 1');
    }
    if (!Number.isInteger(nextMax) || nextMax < nextMin || nextMax > ctx.config.maxPlayersCap) {
      throw new MetaError(
        400,
        'BAD_REQUEST',
        `maxPlayers must be between ${nextMin} and ${ctx.config.maxPlayersCap}`,
      );
    }
    const highestSeat = existing.seats.reduce((max, s) => Math.max(max, s.seat), -1);
    if (nextMax <= highestSeat || nextMax < existing.seatsFilled) {
      throw new MetaError(400, 'BAD_REQUEST', 'maxPlayers cannot be smaller than currently occupied seats');
    }

    const nextSettings =
      patch.settings !== undefined ? sanitizeSettings(ctx.config, patch.settings) : existing.settings;

    visibilityChangedOrOpen = existing.visibility === 'open' || nextVisibility === 'open';

    ctx.db.run(
      `UPDATE lobbies
       SET visibility = ?, min_players = ?, max_players = ?, settings_json = ?, updated_at = ?
       WHERE id = ?;`,
      nextVisibility,
      nextMin,
      nextMax,
      JSON.stringify(nextSettings),
      nowIso,
      lobbyId,
    );

    return getLobbyById(ctx.db, lobbyId)!;
  });

  const events = ctx.getEvents();
  events?.onLobbyUpdated(lobby);
  if (visibilityChangedOrOpen) {
    events?.onLobbyListUpdated('lobby_updated', lobby.id);
  }
  return lobby;
}
