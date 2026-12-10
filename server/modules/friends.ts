import type { BlockedUser, FriendEntry, FriendsBundle } from '../../client/types.js';
import type { SqliteDb } from '../db/sqlite.js';
import { MetaError } from '../errors.js';

export function orderedPair(userA: number, userB: number): { userId1: number; userId2: number } {
  const a = Number(userA);
  const b = Number(userB);
  if (!Number.isInteger(a) || !Number.isInteger(b) || a <= 0 || b <= 0) {
    throw new MetaError(400, 'INVALID_USER', 'Invalid user IDs');
  }
  if (a === b) {
    throw new MetaError(400, 'SELF_ACTION', 'Cannot target yourself');
  }
  return a < b ? { userId1: a, userId2: b } : { userId1: b, userId2: a };
}

export interface FriendRequestResult {
  friendshipId: number;
  status: 'pending' | 'accepted';
  requestedBy: number;
  otherUserId: number;
  otherUsername: string;
  createdAt: string;
}

export class FriendsService {
  constructor(private readonly db: SqliteDb) {}

  isBlockedBetween(userA: number, userB: number): boolean {
    if (!Number.isInteger(userA) || !Number.isInteger(userB) || userA <= 0 || userB <= 0) {
      return false;
    }
    const row = this.db.get<{ one: number }>(
      `SELECT 1 AS one FROM user_blocks
       WHERE (blocker_id = ? AND blocked_id = ?)
          OR (blocker_id = ? AND blocked_id = ?)
       LIMIT 1;`,
      userA,
      userB,
      userB,
      userA,
    );
    return Boolean(row);
  }

  getBlockedIdsBy(blockerId: number): Set<number> {
    const rows = this.db.all<{ blocked_id: number }>(
      `SELECT blocked_id FROM user_blocks WHERE blocker_id = ?;`,
      blockerId,
    );
    return new Set(rows.map((r) => Number(r.blocked_id)));
  }

  listBlocked(blockerId: number): BlockedUser[] {
    const rows = this.db.all<{ blocked_id: number; username: string | null; created_at: string }>(
      `SELECT b.blocked_id, u.username, b.created_at
       FROM user_blocks b
       JOIN users u ON u.id = b.blocked_id
       WHERE b.blocker_id = ?
       ORDER BY b.created_at DESC;`,
      blockerId,
    );
    return rows.map((r) => ({
      userId: Number(r.blocked_id),
      username: r.username ?? null,
      createdAt: String(r.created_at),
    }));
  }

  setBlock(
    blockerId: number,
    blockedId: number,
    blocked: boolean,
  ): { ok: true; blocked: boolean; removedFriendshipId: number | null } {
    if (!Number.isInteger(blockedId) || blockedId <= 0 || blockerId === blockedId) {
      throw new MetaError(400, 'INVALID_USER', 'Invalid target user');
    }

    const nowIso = new Date().toISOString();
    return this.db.transaction(() => {
      if (!blocked) {
        this.db.run(
          `DELETE FROM user_blocks WHERE blocker_id = ? AND blocked_id = ?;`,
          blockerId,
          blockedId,
        );
        return { ok: true as const, blocked: false, removedFriendshipId: null };
      }

      const target = this.db.get<{ id: number }>(`SELECT id FROM users WHERE id = ?;`, blockedId);
      if (!target) {
        throw new MetaError(404, 'NOT_FOUND', 'User not found');
      }

      this.db.run(
        `INSERT OR IGNORE INTO user_blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, ?);`,
        blockerId,
        blockedId,
        nowIso,
      );

      // Blocking removes any existing friendship or pending friend request between the pair.
      const { userId1, userId2 } = orderedPair(blockerId, blockedId);
      const existing = this.db.get<{ id: number }>(
        `SELECT id FROM friendships WHERE user_id_1 = ? AND user_id_2 = ?;`,
        userId1,
        userId2,
      );
      if (existing) {
        this.db.run(`DELETE FROM friendships WHERE id = ?;`, existing.id);
      }

      // Cancel any pending lobby invites between the two users in either direction.
      this.db.run(
        `UPDATE lobby_invites
         SET status = 'cancelled', resolved_at = ?
         WHERE status = 'pending'
           AND (
             (from_user_id = ? AND to_user_id = ?) OR
             (from_user_id = ? AND to_user_id = ?)
           );`,
        nowIso,
        blockerId,
        blockedId,
        blockedId,
        blockerId,
      );

      return {
        ok: true as const,
        blocked: true,
        removedFriendshipId: existing ? Number(existing.id) : null,
      };
    });
  }

  areFriends(userA: number, userB: number): boolean {
    if (userA === userB) return false;
    const { userId1, userId2 } = orderedPair(userA, userB);
    const row = this.db.get<{ id: number }>(
      `SELECT id FROM friendships WHERE user_id_1 = ? AND user_id_2 = ? AND status = 'accepted' LIMIT 1;`,
      userId1,
      userId2,
    );
    return Boolean(row);
  }

  listAcceptedFriendIds(userId: number): number[] {
    const rows = this.db.all<{ user_id_1: number; user_id_2: number }>(
      `SELECT user_id_1, user_id_2 FROM friendships
       WHERE status = 'accepted' AND (user_id_1 = ? OR user_id_2 = ?);`,
      userId,
      userId,
    );
    return rows.map((r) => (Number(r.user_id_1) === userId ? Number(r.user_id_2) : Number(r.user_id_1)));
  }

  listBundle(userId: number): FriendsBundle {
    const rows = this.db.all<{
      id: number;
      user_id_1: number;
      user_id_2: number;
      status: 'pending' | 'accepted';
      requested_by: number;
      created_at: string;
      username_1: string;
      username_2: string;
    }>(
      `SELECT f.id, f.user_id_1, f.user_id_2, f.status, f.requested_by, f.created_at,
              u1.username AS username_1, u2.username AS username_2
       FROM friendships f
       JOIN users u1 ON u1.id = f.user_id_1
       JOIN users u2 ON u2.id = f.user_id_2
       WHERE f.user_id_1 = ? OR f.user_id_2 = ?
       ORDER BY f.updated_at DESC;`,
      userId,
      userId,
    );

    const accepted: FriendEntry[] = [];
    const pendingIncoming: FriendEntry[] = [];
    const pendingOutgoing: FriendEntry[] = [];

    for (const r of rows) {
      const isFirst = Number(r.user_id_1) === userId;
      const otherId = isFirst ? Number(r.user_id_2) : Number(r.user_id_1);
      const otherUsername = String(isFirst ? r.username_2 : r.username_1);
      const entry: FriendEntry = {
        friendshipId: Number(r.id),
        userId: otherId,
        username: otherUsername,
        status: r.status,
        requestedBy: Number(r.requested_by),
        createdAt: String(r.created_at),
      };
      if (r.status === 'accepted') {
        accepted.push(entry);
      } else if (Number(r.requested_by) === userId) {
        pendingOutgoing.push(entry);
      } else {
        pendingIncoming.push(entry);
      }
    }

    return { accepted, pendingIncoming, pendingOutgoing };
  }

  requestByUsernameOrId(
    fromUserId: number,
    target: { username?: string; userId?: number },
  ): FriendRequestResult {
    let targetRow: { id: number; username: string | null } | undefined;

    if (target.username != null && String(target.username).trim() !== '') {
      targetRow = this.db.get<{ id: number; username: string | null }>(
        `SELECT id, username FROM users WHERE username = ? COLLATE NOCASE LIMIT 1;`,
        String(target.username).trim(),
      );
    } else if (target.userId != null && Number.isInteger(Number(target.userId)) && Number(target.userId) > 0) {
      targetRow = this.db.get<{ id: number; username: string | null }>(
        `SELECT id, username FROM users WHERE id = ? LIMIT 1;`,
        Number(target.userId),
      );
    } else {
      throw new MetaError(400, 'BAD_REQUEST', 'username or userId is required');
    }

    if (!targetRow || !targetRow.username) {
      throw new MetaError(404, 'NOT_FOUND', 'User not found');
    }

    const toUserId = Number(targetRow.id);
    const toUsername = String(targetRow.username);
    const { userId1, userId2 } = orderedPair(fromUserId, toUserId);

    if (this.isBlockedBetween(fromUserId, toUserId)) {
      throw new MetaError(403, 'BLOCKED', 'Cannot send friend request to this user');
    }

    const nowIso = new Date().toISOString();

    return this.db.transaction(() => {
      const existing = this.db.get<{
        id: number;
        status: 'pending' | 'accepted';
        requested_by: number;
        created_at: string;
      }>(
        `SELECT id, status, requested_by, created_at FROM friendships
         WHERE user_id_1 = ? AND user_id_2 = ? LIMIT 1;`,
        userId1,
        userId2,
      );

      if (existing) {
        if (existing.status === 'accepted') {
          throw new MetaError(400, 'ALREADY_FRIENDS', 'Already friends');
        }
        if (Number(existing.requested_by) === fromUserId) {
          throw new MetaError(400, 'ALREADY_PENDING', 'Friend request already sent');
        }
        // Mutual request: auto-accept.
        this.db.run(
          `UPDATE friendships SET status = 'accepted', updated_at = ? WHERE id = ?;`,
          nowIso,
          existing.id,
        );
        return {
          friendshipId: Number(existing.id),
          status: 'accepted' as const,
          requestedBy: Number(existing.requested_by),
          otherUserId: toUserId,
          otherUsername: toUsername,
          createdAt: String(existing.created_at),
        };
      }

      const ins = this.db.run(
        `INSERT INTO friendships (user_id_1, user_id_2, status, requested_by, created_at, updated_at)
         VALUES (?, ?, 'pending', ?, ?, ?);`,
        userId1,
        userId2,
        fromUserId,
        nowIso,
        nowIso,
      );

      return {
        friendshipId: Number(ins.lastInsertRowid),
        status: 'pending' as const,
        requestedBy: fromUserId,
        otherUserId: toUserId,
        otherUsername: toUsername,
        createdAt: nowIso,
      };
    });
  }

  accept(userId: number, friendshipId: number): { friendshipId: number; status: 'accepted'; otherUserId: number } {
    if (!Number.isInteger(friendshipId) || friendshipId <= 0) {
      throw new MetaError(400, 'BAD_REQUEST', 'Invalid friendship id');
    }
    const nowIso = new Date().toISOString();
    return this.db.transaction(() => {
      const row = this.db.get<{
        id: number;
        user_id_1: number;
        user_id_2: number;
        status: string;
        requested_by: number;
      }>(
        `SELECT id, user_id_1, user_id_2, status, requested_by FROM friendships WHERE id = ? LIMIT 1;`,
        friendshipId,
      );
      if (!row) {
        throw new MetaError(404, 'NOT_FOUND', 'Friend request not found');
      }
      if (Number(row.user_id_1) !== userId && Number(row.user_id_2) !== userId) {
        throw new MetaError(403, 'FORBIDDEN', 'Forbidden');
      }
      const otherUserId = Number(row.user_id_1) === userId ? Number(row.user_id_2) : Number(row.user_id_1);
      if (row.status === 'accepted') {
        return { friendshipId, status: 'accepted' as const, otherUserId };
      }
      if (Number(row.requested_by) === userId) {
        throw new MetaError(403, 'FORBIDDEN', 'Cannot accept your own request');
      }
      if (this.isBlockedBetween(userId, otherUserId)) {
        throw new MetaError(403, 'BLOCKED', 'Cannot accept request from blocked user');
      }
      this.db.run(
        `UPDATE friendships SET status = 'accepted', updated_at = ? WHERE id = ?;`,
        nowIso,
        friendshipId,
      );
      return { friendshipId, status: 'accepted' as const, otherUserId };
    });
  }

  decline(userId: number, friendshipId: number): { ok: true; friendshipId: number; otherUserId: number } {
    if (!Number.isInteger(friendshipId) || friendshipId <= 0) {
      throw new MetaError(400, 'BAD_REQUEST', 'Invalid friendship id');
    }
    return this.db.transaction(() => {
      const row = this.db.get<{
        id: number;
        user_id_1: number;
        user_id_2: number;
        status: string;
      }>(`SELECT id, user_id_1, user_id_2, status FROM friendships WHERE id = ? LIMIT 1;`, friendshipId);
      if (!row) {
        throw new MetaError(404, 'NOT_FOUND', 'Friend request not found');
      }
      if (Number(row.user_id_1) !== userId && Number(row.user_id_2) !== userId) {
        throw new MetaError(403, 'FORBIDDEN', 'Forbidden');
      }
      if (row.status !== 'pending') {
        throw new MetaError(400, 'INVALID', 'Not a pending request');
      }
      const otherUserId = Number(row.user_id_1) === userId ? Number(row.user_id_2) : Number(row.user_id_1);
      this.db.run(`DELETE FROM friendships WHERE id = ?;`, friendshipId);
      return { ok: true as const, friendshipId, otherUserId };
    });
  }

  remove(userId: number, friendshipId: number): { ok: true; friendshipId: number; otherUserId: number } {
    if (!Number.isInteger(friendshipId) || friendshipId <= 0) {
      throw new MetaError(400, 'BAD_REQUEST', 'Invalid friendship id');
    }
    return this.db.transaction(() => {
      const row = this.db.get<{
        id: number;
        user_id_1: number;
        user_id_2: number;
        status: string;
      }>(`SELECT id, user_id_1, user_id_2, status FROM friendships WHERE id = ? LIMIT 1;`, friendshipId);
      if (!row) {
        throw new MetaError(404, 'NOT_FOUND', 'Friendship not found');
      }
      if (Number(row.user_id_1) !== userId && Number(row.user_id_2) !== userId) {
        throw new MetaError(403, 'FORBIDDEN', 'Forbidden');
      }
      if (row.status !== 'accepted') {
        throw new MetaError(400, 'INVALID', 'Not friends');
      }
      const otherUserId = Number(row.user_id_1) === userId ? Number(row.user_id_2) : Number(row.user_id_1);
      this.db.run(`DELETE FROM friendships WHERE id = ?;`, friendshipId);
      return { ok: true as const, friendshipId, otherUserId };
    });
  }
}
