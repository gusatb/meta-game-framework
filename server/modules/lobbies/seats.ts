import type { LobbyDto } from '../../../client/types.js';
import type { SqliteDb } from '../../db/sqlite.js';
import { MetaError } from '../../errors.js';
import {
  getHumanMemberIds,
  getLobbyById,
  isLobbyMember,
  parseNullableJsonObject,
  sanitizeMetadata,
  toLobbyDto,
  type LobbyCtx,
  type LobbyRow,
} from './core.js';

export function findLowestEmptySeat(db: SqliteDb, lobbyId: string, maxPlayers: number): number {
  const rows = db.all<{ seat_index: number }>(
    `SELECT seat_index FROM lobby_members WHERE lobby_id = ?;`,
    lobbyId,
  );
  const taken = new Set(rows.map((r) => Number(r.seat_index)));
  for (let i = 0; i < maxPlayers; i += 1) {
    if (!taken.has(i)) return i;
  }
  return -1;
}

export function seatUserInLobby(
  ctx: LobbyCtx,
  lobbyId: string,
  userId: number,
  opts: { allowPrivate: boolean },
): { lobby: LobbyDto; alreadySeated: boolean } {
  const nowIso = new Date().toISOString();

  const result = ctx.db.transaction(() => {
    const row = ctx.db.get<LobbyRow>(
      `SELECT l.*, u.username AS host_username
       FROM lobbies l
       JOIN users u ON u.id = l.host_user_id
       WHERE l.id = ? LIMIT 1;`,
      lobbyId,
    );
    if (!row) {
      throw new MetaError(404, 'NOT_FOUND', 'Lobby not found');
    }
    if (row.status !== 'waiting') {
      throw new MetaError(400, 'LOBBY_NOT_WAITING', 'Lobby is not open for joining');
    }

    if (isLobbyMember(ctx.db, lobbyId, userId)) {
      return { lobby: toLobbyDto(ctx.db, row), alreadySeated: true };
    }

    if (row.visibility === 'private' && !opts.allowPrivate) {
      throw new MetaError(403, 'PRIVATE_LOBBY', 'This lobby is private — an invite or join code is required');
    }

    if (ctx.friends.isBlockedBetween(userId, Number(row.host_user_id))) {
      throw new MetaError(403, 'BLOCKED', 'Cannot join this lobby');
    }

    const seat = findLowestEmptySeat(ctx.db, lobbyId, Number(row.max_players));
    if (seat < 0) {
      throw new MetaError(400, 'LOBBY_FULL', 'Lobby is full');
    }

    ctx.db.run(
      `INSERT INTO lobby_members (lobby_id, seat_index, kind, user_id, label, metadata_json, is_ready, joined_at)
       VALUES (?, ?, 'user', ?, NULL, NULL, 0, ?);`,
      lobbyId,
      seat,
      userId,
      nowIso,
    );
    ctx.db.run(`UPDATE lobbies SET updated_at = ? WHERE id = ?;`, nowIso, lobbyId);

    ctx.db.run(
      `UPDATE lobby_invites SET status = 'accepted', resolved_at = ?
       WHERE lobby_id = ? AND to_user_id = ? AND status = 'pending';`,
      nowIso,
      lobbyId,
      userId,
    );

    return { lobby: getLobbyById(ctx.db, lobbyId)!, alreadySeated: false };
  });

  if (!result.alreadySeated) {
    ctx.presence.refreshUser(userId);
    const events = ctx.getEvents();
    events?.onLobbyUpdated(result.lobby);
    if (result.lobby.visibility === 'open') {
      events?.onLobbyListUpdated('member_joined', result.lobby.id);
    }
  }
  return result;
}

export function leaveLobby(
  ctx: LobbyCtx,
  lobbyId: string,
  userId: number,
): { lobby: LobbyDto | null; cancelled: boolean } {
  const nowIso = new Date().toISOString();
  let affectedUserIds: number[] = [userId];
  let wasOpen = false;

  const outcome = ctx.db.transaction(() => {
    const lobby = getLobbyById(ctx.db, lobbyId);
    if (!lobby) {
      throw new MetaError(404, 'NOT_FOUND', 'Lobby not found');
    }
    if (lobby.status !== 'waiting') {
      throw new MetaError(400, 'LOBBY_NOT_WAITING', 'Cannot leave a lobby that has already started or ended');
    }
    if (!isLobbyMember(ctx.db, lobbyId, userId)) {
      throw new MetaError(400, 'NOT_MEMBER', 'You are not in this lobby');
    }
    wasOpen = lobby.visibility === 'open';
    affectedUserIds = getHumanMemberIds(ctx.db, lobbyId);

    ctx.db.run(`DELETE FROM lobby_members WHERE lobby_id = ? AND user_id = ?;`, lobbyId, userId);

    const remainingHumans = getHumanMemberIds(ctx.db, lobbyId);
    if (remainingHumans.length === 0) {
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
      return { lobby: null, cancelled: true };
    }

    if (lobby.hostUserId === userId) {
      const nextHostId = remainingHumans[0]!;
      ctx.db.run(
        `UPDATE lobbies SET host_user_id = ?, updated_at = ? WHERE id = ?;`,
        nextHostId,
        nowIso,
        lobbyId,
      );
    } else {
      ctx.db.run(`UPDATE lobbies SET updated_at = ? WHERE id = ?;`, nowIso, lobbyId);
    }

    return { lobby: getLobbyById(ctx.db, lobbyId)!, cancelled: false };
  });

  ctx.presence.refreshUsers(affectedUserIds);
  const events = ctx.getEvents();
  if (outcome.cancelled) {
    events?.onLobbyCancelled(lobbyId, 'empty', affectedUserIds);
    if (wasOpen) events?.onLobbyListUpdated('lobby_cancelled', lobbyId);
  } else if (outcome.lobby) {
    events?.onLobbyUpdated(outcome.lobby, affectedUserIds);
    if (wasOpen) events?.onLobbyListUpdated('member_left', lobbyId);
  }
  return outcome;
}

export function setMemberReady(ctx: LobbyCtx, lobbyId: string, userId: number, ready: boolean): LobbyDto {
  const nowIso = new Date().toISOString();
  const lobby = ctx.db.transaction(() => {
    const existing = getLobbyById(ctx.db, lobbyId);
    if (!existing) throw new MetaError(404, 'NOT_FOUND', 'Lobby not found');
    if (existing.status !== 'waiting') {
      throw new MetaError(400, 'LOBBY_NOT_WAITING', 'Lobby is not waiting');
    }
    const res = ctx.db.run(
      `UPDATE lobby_members SET is_ready = ? WHERE lobby_id = ? AND user_id = ?;`,
      ready ? 1 : 0,
      lobbyId,
      userId,
    );
    if (Number(res.changes) === 0) {
      throw new MetaError(403, 'NOT_MEMBER', 'You are not seated in this lobby');
    }
    ctx.db.run(`UPDATE lobbies SET updated_at = ? WHERE id = ?;`, nowIso, lobbyId);
    return getLobbyById(ctx.db, lobbyId)!;
  });

  ctx.getEvents()?.onLobbyUpdated(lobby);
  return lobby;
}

export function kickMember(ctx: LobbyCtx, lobbyId: string, hostUserId: number, targetUserId: number): LobbyDto {
  if (hostUserId === targetUserId) {
    throw new MetaError(400, 'BAD_REQUEST', 'Host cannot kick themselves');
  }
  const nowIso = new Date().toISOString();

  const lobby = ctx.db.transaction(() => {
    const existing = getLobbyById(ctx.db, lobbyId);
    if (!existing) throw new MetaError(404, 'NOT_FOUND', 'Lobby not found');
    if (existing.hostUserId !== hostUserId) {
      throw new MetaError(403, 'FORBIDDEN', 'Only the host can kick players');
    }
    if (existing.status !== 'waiting') {
      throw new MetaError(400, 'LOBBY_NOT_WAITING', 'Can only kick players while waiting');
    }
    const del = ctx.db.run(
      `DELETE FROM lobby_members WHERE lobby_id = ? AND user_id = ?;`,
      lobbyId,
      targetUserId,
    );
    if (Number(del.changes) === 0) {
      throw new MetaError(404, 'NOT_MEMBER', 'Target player is not in this lobby');
    }
    ctx.db.run(`UPDATE lobbies SET updated_at = ? WHERE id = ?;`, nowIso, lobbyId);
    return getLobbyById(ctx.db, lobbyId)!;
  });

  ctx.presence.refreshUser(targetUserId);
  const events = ctx.getEvents();
  events?.onLobbyKicked(lobbyId, targetUserId, hostUserId);
  events?.onLobbyUpdated(lobby);
  if (lobby.visibility === 'open') {
    events?.onLobbyListUpdated('member_kicked', lobby.id);
  }
  return lobby;
}

export function transferLobbyHost(
  ctx: LobbyCtx,
  lobbyId: string,
  hostUserId: number,
  nextHostUserId: number,
): LobbyDto {
  if (hostUserId === nextHostUserId) {
    throw new MetaError(400, 'BAD_REQUEST', 'You are already the host');
  }
  const nowIso = new Date().toISOString();

  const lobby = ctx.db.transaction(() => {
    const existing = getLobbyById(ctx.db, lobbyId);
    if (!existing) throw new MetaError(404, 'NOT_FOUND', 'Lobby not found');
    if (existing.hostUserId !== hostUserId) {
      throw new MetaError(403, 'FORBIDDEN', 'Only the host can transfer host role');
    }
    if (existing.status !== 'waiting') {
      throw new MetaError(400, 'LOBBY_NOT_WAITING', 'Can only transfer host while waiting');
    }
    if (!isLobbyMember(ctx.db, lobbyId, nextHostUserId)) {
      throw new MetaError(400, 'NOT_MEMBER', 'New host must be a seated human player in this lobby');
    }
    ctx.db.run(
      `UPDATE lobbies SET host_user_id = ?, updated_at = ? WHERE id = ?;`,
      nextHostUserId,
      nowIso,
      lobbyId,
    );
    return getLobbyById(ctx.db, lobbyId)!;
  });

  const events = ctx.getEvents();
  events?.onLobbyUpdated(lobby);
  if (lobby.visibility === 'open') {
    events?.onLobbyListUpdated('host_transferred', lobby.id);
  }
  return lobby;
}

export function addReservedSeat(
  ctx: LobbyCtx,
  lobbyId: string,
  hostUserId: number,
  opts: { label: string; metadata?: Record<string, unknown> | null; seat?: number },
): LobbyDto {
  const label = String(opts.label ?? '').trim();
  if (!label || label.length > 48) {
    throw new MetaError(400, 'BAD_REQUEST', 'Reserved seat label must be 1-48 characters');
  }
  const metadata = sanitizeMetadata(opts.metadata);
  const nowIso = new Date().toISOString();

  const lobby = ctx.db.transaction(() => {
    const existing = getLobbyById(ctx.db, lobbyId);
    if (!existing) throw new MetaError(404, 'NOT_FOUND', 'Lobby not found');
    if (existing.hostUserId !== hostUserId) {
      throw new MetaError(403, 'FORBIDDEN', 'Only the host can manage reserved seats');
    }
    if (existing.status !== 'waiting') {
      throw new MetaError(400, 'LOBBY_NOT_WAITING', 'Reserved seats can only be added while waiting');
    }

    let seatIndex: number;
    if (opts.seat !== undefined) {
      const requested = Math.floor(Number(opts.seat));
      if (!Number.isInteger(requested) || requested < 0 || requested >= existing.maxPlayers) {
        throw new MetaError(400, 'BAD_REQUEST', 'Invalid seat index');
      }
      const occupied = ctx.db.get<{ id: number }>(
        `SELECT id FROM lobby_members WHERE lobby_id = ? AND seat_index = ? LIMIT 1;`,
        lobbyId,
        requested,
      );
      if (occupied) {
        throw new MetaError(400, 'SEAT_TAKEN', 'That seat is already occupied');
      }
      seatIndex = requested;
    } else {
      seatIndex = findLowestEmptySeat(ctx.db, lobbyId, existing.maxPlayers);
      if (seatIndex < 0) {
        throw new MetaError(400, 'LOBBY_FULL', 'No empty seats');
      }
    }

    ctx.db.run(
      `INSERT INTO lobby_members (lobby_id, seat_index, kind, user_id, label, metadata_json, is_ready, joined_at)
       VALUES (?, ?, 'reserved', NULL, ?, ?, 1, ?);`,
      lobbyId,
      seatIndex,
      label,
      metadata ? JSON.stringify(metadata) : null,
      nowIso,
    );
    ctx.db.run(`UPDATE lobbies SET updated_at = ? WHERE id = ?;`, nowIso, lobbyId);
    return getLobbyById(ctx.db, lobbyId)!;
  });

  const events = ctx.getEvents();
  events?.onLobbyUpdated(lobby);
  if (lobby.visibility === 'open') {
    events?.onLobbyListUpdated('reserved_seat_added', lobby.id);
  }
  return lobby;
}

export function updateReservedSeat(
  ctx: LobbyCtx,
  lobbyId: string,
  hostUserId: number,
  seatIndex: number,
  patch: { label?: string; metadata?: Record<string, unknown> | null },
): LobbyDto {
  const nowIso = new Date().toISOString();
  const lobby = ctx.db.transaction(() => {
    const existing = getLobbyById(ctx.db, lobbyId);
    if (!existing) throw new MetaError(404, 'NOT_FOUND', 'Lobby not found');
    if (existing.hostUserId !== hostUserId) {
      throw new MetaError(403, 'FORBIDDEN', 'Only the host can manage reserved seats');
    }
    if (existing.status !== 'waiting') {
      throw new MetaError(400, 'LOBBY_NOT_WAITING', 'Reserved seats can only be edited while waiting');
    }

    const row = ctx.db.get<{ id: number; kind: string; label: string | null; metadata_json: string | null }>(
      `SELECT id, kind, label, metadata_json FROM lobby_members WHERE lobby_id = ? AND seat_index = ? LIMIT 1;`,
      lobbyId,
      seatIndex,
    );
    if (!row) throw new MetaError(404, 'NOT_FOUND', 'Seat not found');
    if (row.kind !== 'reserved') {
      throw new MetaError(400, 'BAD_REQUEST', 'Seat is not a reserved seat');
    }

    const nextLabel = patch.label !== undefined ? String(patch.label).trim() : String(row.label ?? '');
    if (!nextLabel || nextLabel.length > 48) {
      throw new MetaError(400, 'BAD_REQUEST', 'Reserved seat label must be 1-48 characters');
    }
    const nextMeta =
      patch.metadata !== undefined
        ? sanitizeMetadata(patch.metadata)
        : parseNullableJsonObject(row.metadata_json);

    ctx.db.run(
      `UPDATE lobby_members SET label = ?, metadata_json = ? WHERE id = ?;`,
      nextLabel,
      nextMeta ? JSON.stringify(nextMeta) : null,
      row.id,
    );
    ctx.db.run(`UPDATE lobbies SET updated_at = ? WHERE id = ?;`, nowIso, lobbyId);
    return getLobbyById(ctx.db, lobbyId)!;
  });

  const events = ctx.getEvents();
  events?.onLobbyUpdated(lobby);
  if (lobby.visibility === 'open') {
    events?.onLobbyListUpdated('reserved_seat_updated', lobby.id);
  }
  return lobby;
}

export function removeReservedSeat(
  ctx: LobbyCtx,
  lobbyId: string,
  hostUserId: number,
  seatIndex: number,
): LobbyDto {
  const nowIso = new Date().toISOString();
  const lobby = ctx.db.transaction(() => {
    const existing = getLobbyById(ctx.db, lobbyId);
    if (!existing) throw new MetaError(404, 'NOT_FOUND', 'Lobby not found');
    if (existing.hostUserId !== hostUserId) {
      throw new MetaError(403, 'FORBIDDEN', 'Only the host can manage reserved seats');
    }
    if (existing.status !== 'waiting') {
      throw new MetaError(400, 'LOBBY_NOT_WAITING', 'Reserved seats can only be removed while waiting');
    }
    const row = ctx.db.get<{ id: number; kind: string }>(
      `SELECT id, kind FROM lobby_members WHERE lobby_id = ? AND seat_index = ? LIMIT 1;`,
      lobbyId,
      seatIndex,
    );
    if (!row) throw new MetaError(404, 'NOT_FOUND', 'Seat not found');
    if (row.kind !== 'reserved') {
      throw new MetaError(400, 'BAD_REQUEST', 'Seat is not a reserved seat');
    }
    ctx.db.run(`DELETE FROM lobby_members WHERE id = ?;`, row.id);
    ctx.db.run(`UPDATE lobbies SET updated_at = ? WHERE id = ?;`, nowIso, lobbyId);
    return getLobbyById(ctx.db, lobbyId)!;
  });

  const events = ctx.getEvents();
  events?.onLobbyUpdated(lobby);
  if (lobby.visibility === 'open') {
    events?.onLobbyListUpdated('reserved_seat_removed', lobby.id);
  }
  return lobby;
}
