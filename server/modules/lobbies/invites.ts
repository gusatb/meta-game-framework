import type { LobbyDto, LobbyInviteDto, LobbyStatus } from '../../../client/types.js';
import type { SqliteDb } from '../../db/sqlite.js';
import { MetaError } from '../../errors.js';
import { normalizeEmail } from '../../auth/magicLink.js';
import { sendLobbyInviteEmail } from '../../auth/email.js';
import {
  getLobbyById,
  isLobbyMember,
  parseJsonObject,
  type LobbyCtx,
} from './core.js';
import { seatUserInLobby } from './seats.js';

function loadInviteDto(db: SqliteDb, inviteId: number): LobbyInviteDto | null {
  const r = db.get<{
    id: number;
    lobby_id: string;
    from_user_id: number;
    from_username: string;
    to_user_id: number | null;
    to_email: string | null;
    status: LobbyInviteDto['status'];
    created_at: string;
    lobby_code: string | null;
    lobby_status: LobbyStatus | null;
    max_players: number | null;
    settings_json: string | null;
    seats_filled: number | null;
  }>(
    `SELECT li.id, li.lobby_id, li.from_user_id, u.username AS from_username,
            li.to_user_id, li.to_email, li.status, li.created_at,
            l.code AS lobby_code, l.status AS lobby_status, l.max_players, l.settings_json,
            (SELECT COUNT(*) FROM lobby_members lm WHERE lm.lobby_id = li.lobby_id) AS seats_filled
     FROM lobby_invites li
     JOIN users u ON u.id = li.from_user_id
     LEFT JOIN lobbies l ON l.id = li.lobby_id
     WHERE li.id = ? LIMIT 1;`,
    inviteId,
  );
  if (!r) return null;
  return {
    id: Number(r.id),
    lobbyId: String(r.lobby_id),
    lobbyCode: r.lobby_code ?? null,
    fromUserId: Number(r.from_user_id),
    fromUsername: String(r.from_username),
    toUserId: r.to_user_id != null ? Number(r.to_user_id) : null,
    toEmail: r.to_email ?? null,
    status: r.status,
    lobbyStatus: r.lobby_status ?? null,
    seatsFilled: r.seats_filled != null ? Number(r.seats_filled) : null,
    maxPlayers: r.max_players != null ? Number(r.max_players) : null,
    settings: r.settings_json ? parseJsonObject(r.settings_json) : null,
    createdAt: String(r.created_at),
  };
}

export function listIncomingInvites(db: SqliteDb, userId: number): LobbyInviteDto[] {
  const rows = db.all<{ id: number }>(
    `SELECT id FROM lobby_invites
     WHERE to_user_id = ? AND status = 'pending'
     ORDER BY created_at DESC;`,
    userId,
  );
  return rows
    .map((r) => loadInviteDto(db, Number(r.id)))
    .filter((x): x is LobbyInviteDto => x !== null);
}

export async function inviteToLobby(
  ctx: LobbyCtx,
  lobbyId: string,
  hostUserId: number,
  target: { userId?: number; username?: string; email?: string },
): Promise<{ invite: LobbyInviteDto; emailSent?: boolean }> {
  const lobby = getLobbyById(ctx.db, lobbyId);
  if (!lobby) throw new MetaError(404, 'NOT_FOUND', 'Lobby not found');
  if (lobby.hostUserId !== hostUserId) {
    throw new MetaError(403, 'FORBIDDEN', 'Only the host can invite players');
  }
  if (lobby.status !== 'waiting') {
    throw new MetaError(400, 'LOBBY_NOT_WAITING', 'Can only invite to a waiting lobby');
  }
  if (lobby.seatsFilled >= lobby.maxPlayers) {
    throw new MetaError(400, 'LOBBY_FULL', 'Lobby is full');
  }

  const nowIso = new Date().toISOString();

  if (target.email != null && String(target.email).trim() !== '') {
    const email = normalizeEmail(target.email);
    if (!email) throw new MetaError(400, 'INVALID_EMAIL', 'Enter a valid email address');

    const existingUser = ctx.db.get<{ id: number }>(
      `SELECT id FROM users WHERE email = ? COLLATE NOCASE LIMIT 1;`,
      email,
    );
    if (existingUser && ctx.friends.isBlockedBetween(hostUserId, Number(existingUser.id))) {
      throw new MetaError(403, 'BLOCKED', 'Cannot invite this user');
    }

    const ins = ctx.db.run(
      `INSERT INTO lobby_invites (lobby_id, from_user_id, to_user_id, to_email, status, created_at)
       VALUES (?, ?, ?, ?, 'pending', ?);`,
      lobby.id,
      hostUserId,
      existingUser ? Number(existingUser.id) : null,
      email,
      nowIso,
    );
    const invite = loadInviteDto(ctx.db, Number(ins.lastInsertRowid))!;
    const joinUrl = `${ctx.config.appBaseUrl}/#join/${encodeURIComponent(lobby.code)}`;
    const emailRes = await sendLobbyInviteEmail(ctx.config, {
      to: email,
      fromUsername: lobby.hostUsername,
      lobbyCode: lobby.code,
      joinUrl,
    });
    if (invite.toUserId) {
      ctx.getEvents()?.onInviteReceived(invite.toUserId, invite);
    }
    return { invite, emailSent: Boolean(emailRes.queued || emailRes.logged) };
  }

  let toUser: { id: number } | undefined;
  if (target.username != null && String(target.username).trim() !== '') {
    toUser = ctx.db.get<{ id: number }>(
      `SELECT id FROM users WHERE username = ? COLLATE NOCASE LIMIT 1;`,
      String(target.username).trim(),
    );
  } else if (target.userId != null && Number.isInteger(Number(target.userId)) && Number(target.userId) > 0) {
    toUser = ctx.db.get<{ id: number }>(`SELECT id FROM users WHERE id = ? LIMIT 1;`, Number(target.userId));
  } else {
    throw new MetaError(400, 'BAD_REQUEST', 'userId, username, or email is required');
  }

  if (!toUser) {
    throw new MetaError(404, 'NOT_FOUND', 'User not found');
  }
  const toUserId = Number(toUser.id);
  if (toUserId === hostUserId) {
    throw new MetaError(400, 'BAD_REQUEST', 'Cannot invite yourself');
  }
  if (ctx.friends.isBlockedBetween(hostUserId, toUserId)) {
    throw new MetaError(403, 'BLOCKED', 'Cannot invite this user');
  }
  if (!ctx.friends.areFriends(hostUserId, toUserId)) {
    throw new MetaError(403, 'NOT_FRIENDS', 'Can only send in-app invites to friends (share the lobby code instead)');
  }
  if (isLobbyMember(ctx.db, lobby.id, toUserId)) {
    throw new MetaError(400, 'ALREADY_SEATED', 'Player is already in this lobby');
  }

  const dup = ctx.db.get<{ id: number }>(
    `SELECT id FROM lobby_invites
     WHERE lobby_id = ? AND to_user_id = ? AND status = 'pending' LIMIT 1;`,
    lobby.id,
    toUserId,
  );
  if (dup) {
    throw new MetaError(400, 'ALREADY_INVITED', 'Invite already pending');
  }

  const ins = ctx.db.run(
    `INSERT INTO lobby_invites (lobby_id, from_user_id, to_user_id, to_email, status, created_at)
     VALUES (?, ?, ?, NULL, 'pending', ?);`,
    lobby.id,
    hostUserId,
    toUserId,
    nowIso,
  );
  const invite = loadInviteDto(ctx.db, Number(ins.lastInsertRowid))!;
  ctx.getEvents()?.onInviteReceived(toUserId, invite);
  return { invite };
}

export function acceptLobbyInvite(
  ctx: LobbyCtx,
  inviteId: number,
  userId: number,
): { ok: true; inviteId: number; lobby: LobbyDto } {
  const inv = ctx.db.get<{
    id: number;
    lobby_id: string;
    to_user_id: number | null;
    status: string;
  }>(`SELECT id, lobby_id, to_user_id, status FROM lobby_invites WHERE id = ? LIMIT 1;`, inviteId);

  if (!inv) throw new MetaError(404, 'NOT_FOUND', 'Invite not found');
  if (Number(inv.to_user_id) !== userId) {
    throw new MetaError(403, 'FORBIDDEN', 'Only the invitee can accept this invite');
  }
  if (inv.status !== 'pending') {
    throw new MetaError(400, 'INVALID_STATE', 'Invite is no longer pending');
  }

  const { lobby } = seatUserInLobby(ctx, inv.lobby_id, userId, { allowPrivate: true });
  ctx.getEvents()?.onInviteUpdated(userId, inviteId, inv.lobby_id, 'accepted');
  return { ok: true, inviteId, lobby };
}

export function declineLobbyInvite(
  ctx: LobbyCtx,
  inviteId: number,
  userId: number,
): { ok: true; inviteId: number } {
  const nowIso = new Date().toISOString();
  const inv = ctx.db.get<{
    id: number;
    lobby_id: string;
    from_user_id: number;
    to_user_id: number | null;
    status: string;
  }>(`SELECT id, lobby_id, from_user_id, to_user_id, status FROM lobby_invites WHERE id = ? LIMIT 1;`, inviteId);

  if (!inv) throw new MetaError(404, 'NOT_FOUND', 'Invite not found');
  if (Number(inv.to_user_id) !== userId && Number(inv.from_user_id) !== userId) {
    throw new MetaError(403, 'FORBIDDEN', 'Forbidden');
  }
  if (inv.status !== 'pending') {
    throw new MetaError(400, 'INVALID_STATE', 'Invite is no longer pending');
  }

  ctx.db.run(
    `UPDATE lobby_invites SET status = 'declined', resolved_at = ? WHERE id = ?;`,
    nowIso,
    inviteId,
  );
  ctx.getEvents()?.onInviteUpdated(inv.to_user_id, inviteId, inv.lobby_id, 'declined');
  return { ok: true, inviteId };
}
