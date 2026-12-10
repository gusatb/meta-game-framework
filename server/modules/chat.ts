import type {
  ChatHistoryPage,
  ChatMessageDto,
  DmConversationDto,
  MetaUser,
} from '../../client/types.js';
import type { ResolvedConfig } from '../config.js';
import type { SqliteDb } from '../db/sqlite.js';
import { MetaError } from '../errors.js';
import type { FriendsService } from './friends.js';
import type { LobbiesService } from './lobbies.js';

export type ParsedChannel =
  | { kind: 'global'; channel: 'global' }
  | { kind: 'lobby'; channel: string; lobbyId: string }
  | { kind: 'game'; channel: string; matchId: string }
  | { kind: 'dm'; channel: string; userA: number; userB: number };

export function dmChannelKey(userA: number, userB: number): string {
  const a = Number(userA);
  const b = Number(userB);
  if (!Number.isInteger(a) || !Number.isInteger(b) || a <= 0 || b <= 0) {
    throw new MetaError(400, 'INVALID_CHANNEL', 'Invalid user IDs for DM channel');
  }
  if (a === b) {
    throw new MetaError(400, 'SELF_DM', 'Cannot DM yourself');
  }
  return `dm:${Math.min(a, b)}:${Math.max(a, b)}`;
}

export function lobbyChannelKey(lobbyId: string): string {
  const id = String(lobbyId ?? '').trim();
  if (!id || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
    throw new MetaError(400, 'INVALID_CHANNEL', 'Invalid lobby channel ID');
  }
  return `lobby:${id}`;
}

export function gameChannelKey(matchId: string): string {
  const id = String(matchId ?? '').trim();
  if (!id || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
    throw new MetaError(400, 'INVALID_CHANNEL', 'Invalid game channel ID');
  }
  return `game:${id}`;
}

export function parseChannel(raw: string): ParsedChannel {
  const ch = String(raw ?? '').trim();
  if (ch === 'global') {
    return { kind: 'global', channel: 'global' };
  }
  if (ch.startsWith('lobby:')) {
    const lobbyId = ch.slice('lobby:'.length);
    if (!lobbyId || !/^[A-Za-z0-9_-]{1,64}$/.test(lobbyId)) {
      throw new MetaError(400, 'INVALID_CHANNEL', 'Invalid lobby channel');
    }
    return { kind: 'lobby', channel: `lobby:${lobbyId}`, lobbyId };
  }
  if (ch.startsWith('game:')) {
    const matchId = ch.slice('game:'.length);
    if (!matchId || !/^[A-Za-z0-9_-]{1,64}$/.test(matchId)) {
      throw new MetaError(400, 'INVALID_CHANNEL', 'Invalid game channel');
    }
    return { kind: 'game', channel: `game:${matchId}`, matchId };
  }
  if (ch.startsWith('dm:')) {
    const parts = ch.split(':');
    if (parts.length !== 3) {
      throw new MetaError(400, 'INVALID_CHANNEL', 'Invalid DM channel');
    }
    const a = Number(parts[1]);
    const b = Number(parts[2]);
    if (!Number.isInteger(a) || !Number.isInteger(b) || a <= 0 || b <= 0 || a === b) {
      throw new MetaError(400, 'INVALID_CHANNEL', 'Invalid DM channel users');
    }
    const min = Math.min(a, b);
    const max = Math.max(a, b);
    return { kind: 'dm', channel: `dm:${min}:${max}`, userA: min, userB: max };
  }
  throw new MetaError(400, 'INVALID_CHANNEL', 'Unsupported chat channel');
}

export interface ChatEventsSink {
  onMessage(parsed: ParsedChannel, message: ChatMessageDto): void;
  onReadReceipt(channel: string, userId: number, otherUserId: number, lastReadMessageId: number): void;
  onMessageDeleted(channel: string, messageId: number): void;
}

export class ChatService {
  private readonly rateBuckets = new Map<number, { windowStart: number; count: number }>();
  private events: ChatEventsSink | null = null;

  constructor(
    private readonly db: SqliteDb,
    private readonly config: ResolvedConfig,
    private readonly friends: FriendsService,
    private readonly lobbies: LobbiesService,
  ) {}

  setEventsSink(sink: ChatEventsSink): void {
    this.events = sink;
  }

  sanitizeBody(raw: unknown): string {
    const body = String(raw ?? '').trim();
    if (!body) {
      throw new MetaError(400, 'EMPTY_MESSAGE', 'Message body cannot be empty');
    }
    if (body.length > this.config.chatMaxLength) {
      throw new MetaError(
        400,
        'MESSAGE_TOO_LONG',
        `Message exceeds maximum length of ${this.config.chatMaxLength} characters`,
      );
    }
    return body;
  }

  assertRateLimit(userId: number): void {
    const now = Date.now();
    let bucket = this.rateBuckets.get(userId);
    if (!bucket || now - bucket.windowStart >= this.config.chatRateWindowMs) {
      bucket = { windowStart: now, count: 0 };
      this.rateBuckets.set(userId, bucket);
    }
    bucket.count += 1;
    if (bucket.count > this.config.chatRateLimit) {
      throw new MetaError(429, 'RATE_LIMIT', 'Slow down — too many messages');
    }
  }

  async assertChannelAccess(
    user: MetaUser | null,
    rawChannel: string,
    mode: 'read' | 'write',
  ): Promise<ParsedChannel> {
    const parsed = parseChannel(rawChannel);

    if (this.config.authorizeChannel) {
      const override = await this.config.authorizeChannel(user, parsed.channel, mode);
      if (override === true) return parsed;
      if (override === false) {
        throw new MetaError(user ? 403 : 401, user ? 'FORBIDDEN' : 'UNAUTHORIZED', 'Channel access denied');
      }
    }

    if (!user) {
      throw new MetaError(401, 'UNAUTHORIZED', 'Authentication required');
    }

    if (parsed.kind === 'global') {
      return parsed;
    }

    if (parsed.kind === 'dm') {
      if (user.id !== parsed.userA && user.id !== parsed.userB) {
        throw new MetaError(403, 'FORBIDDEN', 'Not a participant in this DM');
      }
      const otherId = user.id === parsed.userA ? parsed.userB : parsed.userA;
      if (this.friends.isBlockedBetween(user.id, otherId)) {
        throw new MetaError(403, 'BLOCKED', 'Cannot message this user');
      }
      return parsed;
    }

    if (parsed.kind === 'lobby') {
      const lobby = this.lobbies.getById(parsed.lobbyId);
      if (!lobby) {
        throw new MetaError(404, 'NOT_FOUND', 'Lobby not found');
      }
      const isMember = this.lobbies.isMember(lobby.id, user.id);
      if (mode === 'write' && !isMember) {
        throw new MetaError(403, 'FORBIDDEN', 'Only lobby members can send messages');
      }
      if (mode === 'read' && !isMember && lobby.visibility !== 'open') {
        throw new MetaError(403, 'FORBIDDEN', 'Private lobby chat is restricted to members');
      }
      return parsed;
    }

    // game:<matchId>
    const lobby = this.lobbies.getByMatchId(parsed.matchId);
    if (!lobby) {
      throw new MetaError(404, 'NOT_FOUND', 'Match not found');
    }
    const isMember = this.lobbies.isMember(lobby.id, user.id);
    if (!isMember) {
      throw new MetaError(403, 'FORBIDDEN', 'Only match participants can access game chat');
    }
    return parsed;
  }

  async sendMessage(user: MetaUser, rawChannel: string, rawBody: unknown): Promise<ChatMessageDto> {
    if (!user.username) {
      throw new MetaError(403, 'NEED_USERNAME', 'Choose a username before sending messages');
    }
    const parsed = await this.assertChannelAccess(user, rawChannel, 'write');
    const body = this.sanitizeBody(rawBody);
    this.assertRateLimit(user.id);

    const nowIso = new Date().toISOString();
    const ins = this.db.run(
      `INSERT INTO chat_messages (channel, sender_id, body, created_at) VALUES (?, ?, ?, ?);`,
      parsed.channel,
      user.id,
      body,
      nowIso,
    );
    const messageId = Number(ins.lastInsertRowid);

    // Sender has implicitly read up to their own DM message.
    if (parsed.kind === 'dm') {
      this.db.run(
        `INSERT INTO dm_read_state (user_id, channel, last_read_message_id, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (user_id, channel) DO UPDATE
           SET last_read_message_id = MAX(last_read_message_id, excluded.last_read_message_id),
               updated_at = excluded.updated_at;`,
        user.id,
        parsed.channel,
        messageId,
        nowIso,
      );
    }

    const dto: ChatMessageDto = {
      id: messageId,
      channel: parsed.channel,
      senderId: user.id,
      senderUsername: user.username,
      body,
      createdAt: nowIso,
    };

    this.events?.onMessage(parsed, dto);
    return dto;
  }

  async getHistory(
    user: MetaUser | null,
    rawChannel: string,
    opts: { beforeId?: number | null; limit?: number } = {},
  ): Promise<ChatHistoryPage> {
    const parsed = await this.assertChannelAccess(user, rawChannel, 'read');
    const limit = Math.max(1, Math.min(100, Math.floor(Number(opts.limit ?? 50)) || 50));
    const beforeId =
      opts.beforeId != null && Number.isInteger(Number(opts.beforeId)) && Number(opts.beforeId) > 0
        ? Number(opts.beforeId)
        : null;

    const viewerId = user?.id ?? 0;

    // Fetch limit + 1 rows so `hasMore` is exact.
    const rows =
      beforeId !== null
        ? this.db.all<{
            id: number;
            channel: string;
            sender_id: number;
            sender_username: string;
            body: string;
            created_at: string;
          }>(
            `SELECT m.id, m.channel, m.sender_id, u.username AS sender_username, m.body, m.created_at
             FROM chat_messages m
             JOIN users u ON u.id = m.sender_id
             WHERE m.channel = ?
               AND m.deleted_at IS NULL
               AND m.id < ?
               AND NOT EXISTS (
                 SELECT 1 FROM user_blocks b
                 WHERE b.blocker_id = ? AND b.blocked_id = m.sender_id
               )
             ORDER BY m.id DESC
             LIMIT ?;`,
            parsed.channel,
            beforeId,
            viewerId,
            limit + 1,
          )
        : this.db.all<{
            id: number;
            channel: string;
            sender_id: number;
            sender_username: string;
            body: string;
            created_at: string;
          }>(
            `SELECT m.id, m.channel, m.sender_id, u.username AS sender_username, m.body, m.created_at
             FROM chat_messages m
             JOIN users u ON u.id = m.sender_id
             WHERE m.channel = ?
               AND m.deleted_at IS NULL
               AND NOT EXISTS (
                 SELECT 1 FROM user_blocks b
                 WHERE b.blocker_id = ? AND b.blocked_id = m.sender_id
               )
             ORDER BY m.id DESC
             LIMIT ?;`,
            parsed.channel,
            viewerId,
            limit + 1,
          );

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const messages: ChatMessageDto[] = pageRows
      .map((r) => ({
        id: Number(r.id),
        channel: String(r.channel),
        senderId: Number(r.sender_id),
        senderUsername: String(r.sender_username ?? `User ${r.sender_id}`),
        body: String(r.body),
        createdAt: String(r.created_at),
      }))
      .reverse();

    const nextCursor = hasMore && messages.length > 0 ? messages[0]!.id : null;
    return {
      channel: parsed.channel,
      messages,
      nextCursor,
      hasMore,
    };
  }

  markDmRead(
    userId: number,
    otherUserId: number,
    lastReadMessageId?: number,
  ): { channel: string; lastReadMessageId: number } {
    const channel = dmChannelKey(userId, otherUserId);
    const nowIso = new Date().toISOString();

    let targetId =
      lastReadMessageId != null && Number.isInteger(Number(lastReadMessageId)) && Number(lastReadMessageId) > 0
        ? Number(lastReadMessageId)
        : 0;

    if (targetId === 0) {
      const latest = this.db.get<{ max_id: number | null }>(
        `SELECT MAX(id) AS max_id FROM chat_messages WHERE channel = ? AND deleted_at IS NULL;`,
        channel,
      );
      targetId = Number(latest?.max_id ?? 0);
    }

    this.db.run(
      `INSERT INTO dm_read_state (user_id, channel, last_read_message_id, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (user_id, channel) DO UPDATE
         SET last_read_message_id = MAX(last_read_message_id, excluded.last_read_message_id),
             updated_at = excluded.updated_at;`,
      userId,
      channel,
      targetId,
      nowIso,
    );

    const stored = this.db.get<{ last_read_message_id: number }>(
      `SELECT last_read_message_id FROM dm_read_state WHERE user_id = ? AND channel = ?;`,
      userId,
      channel,
    );
    const resolvedId = Number(stored?.last_read_message_id ?? targetId);
    this.events?.onReadReceipt(channel, userId, otherUserId, resolvedId);
    return { channel, lastReadMessageId: resolvedId };
  }

  listDmConversations(userId: number, limit = 40): DmConversationDto[] {
    const lim = Math.max(1, Math.min(100, Math.floor(limit)));
    // Find distinct DM channels involving userId by prefix pattern `dm:<id>:%` or `dm:%:<id>`.
    const channels = this.db.all<{ channel: string; max_id: number }>(
      `SELECT channel, MAX(id) AS max_id
       FROM chat_messages
       WHERE deleted_at IS NULL
         AND (channel LIKE ? OR channel LIKE ?)
       GROUP BY channel
       ORDER BY max_id DESC
       LIMIT ?;`,
      `dm:${userId}:%`,
      `dm:%:${userId}`,
      lim,
    );

    const out: DmConversationDto[] = [];
    for (const row of channels) {
      let parsed: ParsedChannel;
      try {
        parsed = parseChannel(row.channel);
      } catch {
        continue;
      }
      if (parsed.kind !== 'dm') continue;
      if (parsed.userA !== userId && parsed.userB !== userId) continue;
      const otherId = parsed.userA === userId ? parsed.userB : parsed.userA;
      if (this.friends.isBlockedBetween(userId, otherId)) continue;

      const otherUser = this.db.get<{ username: string | null }>(
        `SELECT username FROM users WHERE id = ? LIMIT 1;`,
        otherId,
      );
      if (!otherUser?.username) continue;

      const lastRow = this.db.get<{
        id: number;
        channel: string;
        sender_id: number;
        sender_username: string;
        body: string;
        created_at: string;
      }>(
        `SELECT m.id, m.channel, m.sender_id, u.username AS sender_username, m.body, m.created_at
         FROM chat_messages m
         JOIN users u ON u.id = m.sender_id
         WHERE m.id = ? LIMIT 1;`,
        row.max_id,
      );

      const readRow = this.db.get<{ last_read_message_id: number }>(
        `SELECT last_read_message_id FROM dm_read_state WHERE user_id = ? AND channel = ? LIMIT 1;`,
        userId,
        parsed.channel,
      );
      const lastReadId = Number(readRow?.last_read_message_id ?? 0);

      const unreadRow = this.db.get<{ n: number }>(
        `SELECT COUNT(*) AS n
         FROM chat_messages
         WHERE channel = ?
           AND deleted_at IS NULL
           AND sender_id <> ?
           AND id > ?;`,
        parsed.channel,
        userId,
        lastReadId,
      );

      out.push({
        userId: otherId,
        username: String(otherUser.username),
        channel: parsed.channel,
        lastMessage: lastRow
          ? {
              id: Number(lastRow.id),
              channel: String(lastRow.channel),
              senderId: Number(lastRow.sender_id),
              senderUsername: String(lastRow.sender_username),
              body: String(lastRow.body),
              createdAt: String(lastRow.created_at),
            }
          : null,
        unreadCount: Number(unreadRow?.n ?? 0),
        lastReadMessageId: lastReadId,
      });
    }

    return out;
  }

  softDeleteMessage(messageId: number): { ok: true; channel: string; messageId: number } {
    const id = Math.floor(Number(messageId));
    if (!Number.isInteger(id) || id <= 0) {
      throw new MetaError(400, 'BAD_REQUEST', 'Invalid message ID');
    }
    const existing = this.db.get<{ id: number; channel: string; deleted_at: string | null }>(
      `SELECT id, channel, deleted_at FROM chat_messages WHERE id = ? LIMIT 1;`,
      id,
    );
    if (!existing || existing.deleted_at) {
      throw new MetaError(404, 'NOT_FOUND', 'Message not found');
    }
    this.db.run(
      `UPDATE chat_messages SET deleted_at = ?, body = '[deleted]' WHERE id = ?;`,
      new Date().toISOString(),
      id,
    );
    this.events?.onMessageDeleted(existing.channel, id);
    return { ok: true, channel: existing.channel, messageId: id };
  }
}
