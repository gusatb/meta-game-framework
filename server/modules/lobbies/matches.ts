import type {
  LobbyDto,
  MatchTokenPlayer,
  MatchTokenResponse,
} from '../../../client/types.js';
import type { ResolvedConfig } from '../../config.js';
import { MetaError } from '../../errors.js';
import { signMatchToken } from '../../auth/jwt.js';
import {
  generateMatchId,
  getHumanMemberIds,
  getLobbyById,
  getLobbyByMatchId,
  type LobbyCtx,
  type LobbyStartResult,
} from './core.js';

function buildMatchTokenPlayers(lobby: LobbyDto): MatchTokenPlayer[] {
  return lobby.seats.map((s) =>
    s.kind === 'user'
      ? {
          id: String(s.userId),
          username: s.username,
          seat: s.seat,
          kind: 'user',
        }
      : {
          id: null,
          username: s.label,
          seat: s.seat,
          kind: 'reserved',
          ...(s.metadata !== null ? { metadata: s.metadata } : {}),
        },
  );
}

function mintPlayerMatchToken(
  config: ResolvedConfig,
  lobby: LobbyDto,
  userId: number,
): MatchTokenResponse {
  if (!lobby.matchId) {
    throw new MetaError(400, 'NOT_STARTED', 'Lobby has not started');
  }
  const seatEntry = lobby.seats.find((s) => s.kind === 'user' && s.userId === userId);
  if (!seatEntry || seatEntry.kind !== 'user') {
    throw new MetaError(403, 'FORBIDDEN', 'You are not a player in this match');
  }

  const { token, expiresAt } = signMatchToken(
    {
      userId,
      seat: seatEntry.seat,
      matchId: lobby.matchId,
      lobbyId: lobby.id,
      host: { id: String(lobby.hostUserId), username: lobby.hostUsername },
      players: buildMatchTokenPlayers(lobby),
      settings: lobby.settings,
    },
    {
      secret: config.jwtSecret,
      issuer: config.appId,
      audience: config.jwtAudience,
      ttlSeconds: config.matchTokenTtlSeconds,
    },
  );

  return {
    matchId: lobby.matchId,
    lobbyId: lobby.id,
    seat: seatEntry.seat,
    matchToken: token,
    expiresAt,
  };
}

export function getMatchToken(ctx: LobbyCtx, lobbyId: string, userId: number): MatchTokenResponse {
  const lobby = getLobbyById(ctx.db, lobbyId);
  if (!lobby) {
    throw new MetaError(404, 'NOT_FOUND', 'Lobby not found');
  }
  if (lobby.status !== 'started' || !lobby.matchId) {
    throw new MetaError(400, 'NOT_STARTED', 'Match tokens are only available for started lobbies');
  }
  return mintPlayerMatchToken(ctx.config, lobby, userId);
}

export async function startLobby(
  ctx: LobbyCtx,
  lobbyId: string,
  hostUserId: number,
): Promise<LobbyStartResult> {
  const existing = getLobbyById(ctx.db, lobbyId);
  if (!existing) throw new MetaError(404, 'NOT_FOUND', 'Lobby not found');
  if (existing.hostUserId !== hostUserId) {
    throw new MetaError(403, 'FORBIDDEN', 'Only the host can start the lobby');
  }
  if (existing.status !== 'waiting') {
    throw new MetaError(400, 'LOBBY_NOT_WAITING', 'Lobby is not in waiting state');
  }
  if (existing.seatsFilled < existing.minPlayers) {
    throw new MetaError(
      400,
      'NOT_ENOUGH_PLAYERS',
      `Need at least ${existing.minPlayers} players to start`,
    );
  }
  if (existing.seatsFilled > existing.maxPlayers) {
    throw new MetaError(400, 'TOO_MANY_PLAYERS', 'Lobby exceeds maxPlayers');
  }

  if (ctx.config.requireReadyToStart) {
    const unready = existing.seats.filter(
      (s) => s.kind === 'user' && s.userId !== existing.hostUserId && !s.isReady,
    );
    if (unready.length > 0) {
      throw new MetaError(400, 'PLAYERS_NOT_READY', 'All players must be ready before starting');
    }
  }

  if (ctx.config.canStart) {
    const check = await ctx.config.canStart(existing);
    if (check === false) {
      throw new MetaError(400, 'CANNOT_START', 'Lobby cannot start right now');
    }
    if (typeof check === 'object' && check !== null && !check.ok) {
      throw new MetaError(400, 'CANNOT_START', check.error || 'Lobby cannot start right now');
    }
  }

  // Invoke host-game callback before committing started state so a failed game creation aborts cleanly.
  let matchId = generateMatchId();
  let hookMetadata: Record<string, unknown> | undefined;
  if (ctx.config.onMatchStart) {
    const hookRes = await ctx.config.onMatchStart(existing);
    if (hookRes && typeof hookRes === 'object') {
      if (hookRes.matchId && String(hookRes.matchId).trim()) {
        matchId = String(hookRes.matchId).trim();
      }
      if (hookRes.metadata) {
        hookMetadata = hookRes.metadata;
      }
    }
  }

  const nowIso = new Date().toISOString();
  const startedLobby = ctx.db.transaction(() => {
    const current = ctx.db.get<{ status: string; host_user_id: number }>(
      `SELECT status, host_user_id FROM lobbies WHERE id = ? LIMIT 1;`,
      lobbyId,
    );
    if (!current || current.status !== 'waiting') {
      throw new MetaError(409, 'LOBBY_NOT_WAITING', 'Lobby is no longer waiting');
    }
    if (Number(current.host_user_id) !== hostUserId) {
      throw new MetaError(403, 'FORBIDDEN', 'Only the host can start the lobby');
    }
    ctx.db.run(
      `UPDATE lobbies SET status = 'started', match_id = ?, updated_at = ? WHERE id = ?;`,
      matchId,
      nowIso,
      lobbyId,
    );
    ctx.db.run(
      `UPDATE lobby_invites SET status = 'cancelled', resolved_at = ?
       WHERE lobby_id = ? AND status = 'pending';`,
      nowIso,
      lobbyId,
    );
    return getLobbyById(ctx.db, lobbyId)!;
  });

  const tokensByUserId = new Map<number, MatchTokenResponse>();
  const humanIds: number[] = [];
  for (const seat of startedLobby.seats) {
    if (seat.kind === 'user') {
      humanIds.push(seat.userId);
      tokensByUserId.set(seat.userId, mintPlayerMatchToken(ctx.config, startedLobby, seat.userId));
    }
  }

  const result: LobbyStartResult = {
    lobby: startedLobby,
    matchId,
    tokensByUserId,
    ...(hookMetadata ? { metadata: hookMetadata } : {}),
  };

  ctx.presence.refreshUsers(humanIds);
  const events = ctx.getEvents();
  events?.onLobbyStarted(result);
  if (startedLobby.visibility === 'open') {
    events?.onLobbyListUpdated('lobby_started', startedLobby.id);
  }
  return result;
}

export function cancelLobby(
  ctx: LobbyCtx,
  lobbyId: string,
  hostUserId: number,
): { ok: true; lobbyId: string } {
  const nowIso = new Date().toISOString();
  let humanIds: number[] = [];
  let wasOpen = false;

  ctx.db.transaction(() => {
    const existing = getLobbyById(ctx.db, lobbyId);
    if (!existing) throw new MetaError(404, 'NOT_FOUND', 'Lobby not found');
    if (existing.hostUserId !== hostUserId) {
      throw new MetaError(403, 'FORBIDDEN', 'Only the host can cancel this lobby');
    }
    if (existing.status === 'cancelled') {
      return;
    }
    if (existing.status !== 'waiting') {
      throw new MetaError(400, 'LOBBY_NOT_WAITING', 'Only waiting lobbies can be cancelled');
    }
    wasOpen = existing.visibility === 'open';
    humanIds = getHumanMemberIds(ctx.db, lobbyId);

    ctx.db.run(
      `UPDATE lobbies SET status = 'cancelled', updated_at = ? WHERE id = ?;`,
      nowIso,
      lobbyId,
    );
    ctx.db.run(
      `UPDATE lobby_invites SET status = 'cancelled', resolved_at = ?
       WHERE lobby_id = ? AND status = 'pending';`,
      nowIso,
      lobbyId,
    );
  });

  ctx.presence.refreshUsers(humanIds);
  const events = ctx.getEvents();
  events?.onLobbyCancelled(lobbyId, 'host_cancelled', humanIds);
  if (wasOpen) {
    events?.onLobbyListUpdated('lobby_cancelled', lobbyId);
  }
  return { ok: true, lobbyId };
}

export function finishMatchById(
  ctx: LobbyCtx,
  matchId: string,
): { ok: true; lobbyId: string; matchId: string; alreadyFinished: boolean } {
  const mid = String(matchId ?? '').trim();
  if (!mid) throw new MetaError(400, 'BAD_REQUEST', 'matchId is required');
  const nowIso = new Date().toISOString();

  let humanIds: number[] = [];
  const outcome = ctx.db.transaction(() => {
    const existing = getLobbyByMatchId(ctx.db, mid);
    if (!existing) {
      throw new MetaError(404, 'NOT_FOUND', 'Match not found');
    }
    humanIds = getHumanMemberIds(ctx.db, existing.id);
    if (existing.status === 'finished') {
      return { ok: true as const, lobbyId: existing.id, matchId: mid, alreadyFinished: true };
    }
    if (existing.status !== 'started') {
      throw new MetaError(400, 'INVALID_STATE', `Lobby is in '${existing.status}' state`);
    }
    ctx.db.run(
      `UPDATE lobbies SET status = 'finished', updated_at = ? WHERE id = ?;`,
      nowIso,
      existing.id,
    );
    return { ok: true as const, lobbyId: existing.id, matchId: mid, alreadyFinished: false };
  });

  ctx.presence.clearMatchStatusLabel(mid, humanIds);
  if (!outcome.alreadyFinished) {
    ctx.getEvents()?.onLobbyFinished(outcome.lobbyId, mid, humanIds);
  }
  return outcome;
}

export function setMatchStatus(
  ctx: LobbyCtx,
  matchId: string,
  statusLabel: string | null,
): { ok: true; matchId: string; statusLabel: string | null } {
  const mid = String(matchId ?? '').trim();
  if (!mid) throw new MetaError(400, 'BAD_REQUEST', 'matchId is required');
  const existing = getLobbyByMatchId(ctx.db, mid);
  if (!existing) {
    throw new MetaError(404, 'NOT_FOUND', 'Match not found');
  }
  if (existing.status !== 'started') {
    throw new MetaError(400, 'INVALID_STATE', 'Match is not active');
  }
  const cleaned = statusLabel == null ? null : String(statusLabel).trim().slice(0, 80) || null;
  const humanIds = getHumanMemberIds(ctx.db, existing.id);
  ctx.presence.setMatchStatusLabel(mid, cleaned, humanIds);
  return { ok: true, matchId: mid, statusLabel: cleaned };
}
