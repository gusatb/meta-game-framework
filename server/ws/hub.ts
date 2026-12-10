import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Server as HttpServer } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket } from 'ws';
import type {
  ChatMessageDto,
  LobbyDto,
  LobbyInviteDto,
  MetaUser,
  PresenceInfo,
  WsServerEventMap,
  WsServerEventName,
} from '../../client/types.js';
import type { ResolvedConfig } from '../config.js';
import { verifyAccessToken } from '../auth/jwt.js';
import { isMetaError } from '../errors.js';
import type { UsersService } from '../modules/users.js';
import type { FriendsService } from '../modules/friends.js';
import type { PresenceService } from '../modules/presence.js';
import type { LobbiesService, LobbyEventsSink, LobbyStartResult } from '../modules/lobbies.js';
import type { ChatEventsSink, ChatService, ParsedChannel } from '../modules/chat.js';
import type { OriginChecker } from '../http/cors.js';

interface ClientConn {
  id: string;
  ws: WebSocket;
  user: MetaUser | null;
  alive: boolean;
  authTimer: ReturnType<typeof setTimeout> | null;
  channels: Set<string>;
  lobbies: Set<string>;
  subscribedOpenLobbies: boolean;
}

interface IncomingWsFrame {
  type?: unknown;
  reqId?: unknown;
  token?: unknown;
  channel?: unknown;
  body?: unknown;
  lobbyId?: unknown;
  statusLabel?: unknown;
  userId?: unknown;
  lastReadMessageId?: unknown;
}

export class MetaWsHub implements LobbyEventsSink, ChatEventsSink {
  private readonly wss: WebSocketServer;
  private readonly connections = new Set<ClientConn>();
  private readonly userConns = new Map<number, Set<ClientConn>>();
  private readonly channelSubs = new Map<string, Set<ClientConn>>();
  private readonly lobbySubs = new Map<string, Set<ClientConn>>();
  private readonly openLobbySubs = new Set<ClientConn>();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private attachedServers: Array<{ server: HttpServer; listener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void }> = [];

  constructor(
    private readonly config: ResolvedConfig,
    private readonly origins: OriginChecker,
    private readonly users: UsersService,
    private readonly friends: FriendsService,
    private readonly presence: PresenceService,
    private readonly lobbies: LobbiesService,
    private readonly chat: ChatService,
  ) {
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: this.config.wsMaxPayloadBytes,
    });

    this.presence.setOnChange((userId, presenceInfo) => {
      this.broadcastPresenceUpdate(userId, presenceInfo);
    });
    this.lobbies.setEventsSink(this);
    this.chat.setEventsSink(this);

    this.heartbeatTimer = setInterval(() => {
      for (const conn of this.connections) {
        if (!conn.alive) {
          conn.ws.terminate();
          continue;
        }
        conn.alive = false;
        try {
          conn.ws.ping();
        } catch {
          conn.ws.terminate();
        }
      }
    }, this.config.wsHeartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  attach(httpServer: HttpServer): void {
    const listener = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname !== this.config.wsPath) {
        return; // Leave other upgrade paths (e.g. /socket.io) completely untouched.
      }

      // Security: never allow tokens in URL query string.
      if (url.searchParams.has('token') || url.searchParams.has('access_token')) {
        socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\nTokens must not be passed in URL');
        socket.destroy();
        return;
      }

      const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
      if (!this.origins.isAllowed(origin)) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\nOrigin not allowed');
        socket.destroy();
        return;
      }

      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.handleConnection(ws);
      });
    };

    httpServer.on('upgrade', listener);
    this.attachedServers.push({ server: httpServer, listener });
  }

  private send<K extends WsServerEventName>(
    conn: ClientConn,
    type: K,
    payload: WsServerEventMap[K],
  ): void {
    if (conn.ws.readyState !== WebSocket.OPEN) return;
    try {
      conn.ws.send(JSON.stringify({ type, ...payload }));
    } catch {
      // ignore closed socket race
    }
  }

  private sendAck(
    conn: ClientConn,
    reqId: string | null,
    result: { ok: true; data?: unknown } | { ok: false; error: string; code?: string },
  ): void {
    if (!reqId) return;
    this.send(conn, 'ack', {
      reqId,
      ...result,
    });
  }

  private handleConnection(ws: WebSocket): void {
    const conn: ClientConn = {
      id: crypto.randomBytes(8).toString('hex'),
      ws,
      user: null,
      alive: true,
      authTimer: null,
      channels: new Set(),
      lobbies: new Set(),
      subscribedOpenLobbies: false,
    };

    this.connections.add(conn);

    conn.authTimer = setTimeout(() => {
      if (!conn.user) {
        this.send(conn, 'auth.error', { error: 'Authentication timeout', code: 'AUTH_TIMEOUT' });
        ws.close(4001, 'Authentication timeout');
      }
    }, this.config.wsAuthTimeoutMs);
    conn.authTimer.unref?.();

    ws.on('pong', () => {
      conn.alive = true;
    });

    ws.on('message', (data) => {
      conn.alive = true;
      let frame: IncomingWsFrame;
      try {
        const text = typeof data === 'string' ? data : data.toString('utf8');
        const parsed: unknown = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          this.send(conn, 'error', { error: 'Invalid JSON frame', code: 'BAD_FRAME' });
          return;
        }
        frame = parsed as IncomingWsFrame;
      } catch {
        this.send(conn, 'error', { error: 'Malformed JSON frame', code: 'BAD_FRAME' });
        return;
      }
      void this.handleFrame(conn, frame);
    });

    ws.on('close', () => {
      this.cleanupConnection(conn);
    });

    ws.on('error', () => {
      this.cleanupConnection(conn);
    });
  }

  private cleanupConnection(conn: ClientConn): void {
    if (!this.connections.has(conn)) return;
    this.connections.delete(conn);

    if (conn.authTimer) {
      clearTimeout(conn.authTimer);
      conn.authTimer = null;
    }

    for (const ch of conn.channels) {
      const set = this.channelSubs.get(ch);
      if (set) {
        set.delete(conn);
        if (set.size === 0) this.channelSubs.delete(ch);
      }
    }
    conn.channels.clear();

    for (const lobId of conn.lobbies) {
      const set = this.lobbySubs.get(lobId);
      if (set) {
        set.delete(conn);
        if (set.size === 0) this.lobbySubs.delete(lobId);
      }
    }
    conn.lobbies.clear();

    if (conn.subscribedOpenLobbies) {
      this.openLobbySubs.delete(conn);
      conn.subscribedOpenLobbies = false;
    }

    if (conn.user) {
      const uid = conn.user.id;
      const set = this.userConns.get(uid);
      if (set) {
        set.delete(conn);
        if (set.size === 0) this.userConns.delete(uid);
      }
      this.presence.disconnect(uid, conn.id);
    }
  }

  private subscribeChannel(conn: ClientConn, channel: string): void {
    conn.channels.add(channel);
    let set = this.channelSubs.get(channel);
    if (!set) {
      set = new Set();
      this.channelSubs.set(channel, set);
    }
    set.add(conn);
  }

  private unsubscribeChannel(conn: ClientConn, channel: string): void {
    conn.channels.delete(channel);
    const set = this.channelSubs.get(channel);
    if (set) {
      set.delete(conn);
      if (set.size === 0) this.channelSubs.delete(channel);
    }
  }

  private subscribeLobby(conn: ClientConn, lobbyId: string): void {
    conn.lobbies.add(lobbyId);
    let set = this.lobbySubs.get(lobbyId);
    if (!set) {
      set = new Set();
      this.lobbySubs.set(lobbyId, set);
    }
    set.add(conn);
  }

  private unsubscribeLobby(conn: ClientConn, lobbyId: string): void {
    conn.lobbies.delete(lobbyId);
    const set = this.lobbySubs.get(lobbyId);
    if (set) {
      set.delete(conn);
      if (set.size === 0) this.lobbySubs.delete(lobbyId);
    }
  }

  private async handleFrame(conn: ClientConn, frame: IncomingWsFrame): Promise<void> {
    const type = typeof frame.type === 'string' ? frame.type : '';
    const reqId = typeof frame.reqId === 'string' && frame.reqId.length <= 64 ? frame.reqId : null;

    if (type === 'ping') {
      this.send(conn, 'pong', { ts: Date.now() });
      return;
    }

    // First message MUST be `auth`
    if (!conn.user) {
      if (type !== 'auth') {
        this.send(conn, 'auth.error', { error: 'First message must be auth', code: 'AUTH_REQUIRED' });
        conn.ws.close(4001, 'Auth required');
        return;
      }
      const token = typeof frame.token === 'string' ? frame.token : '';
      try {
        const payload = verifyAccessToken(token, {
          secret: this.config.jwtSecret,
          issuer: this.config.appId,
          audience: this.config.jwtAudience,
        });
        const user = this.users.getById(Number(payload.sub));
        if (!user || user.needsUsername) {
          this.send(conn, 'auth.error', { error: 'Account incomplete or not found', code: 'UNAUTHORIZED' });
          conn.ws.close(4001, 'Unauthorized');
          return;
        }
        conn.user = user;
        if (conn.authTimer) {
          clearTimeout(conn.authTimer);
          conn.authTimer = null;
        }

        let set = this.userConns.get(user.id);
        if (!set) {
          set = new Set();
          this.userConns.set(user.id, set);
        }
        set.add(conn);

        // Default subscriptions: global chat + open lobby list updates.
        this.subscribeChannel(conn, 'global');
        this.openLobbySubs.add(conn);
        conn.subscribedOpenLobbies = true;

        const { presence: selfPresence } = this.presence.connect(user.id, conn.id);
        const friendIds = this.friends.listAcceptedFriendIds(user.id);
        const friendsPresence = this.presence.getSnapshot(friendIds);

        this.send(conn, 'auth.ok', {
          user,
          presence: selfPresence,
          friendsPresence,
        });
        this.send(conn, 'presence.snapshot', {
          self: selfPresence,
          friends: friendsPresence,
        });
      } catch (err) {
        const msg = isMetaError(err) ? err.message : 'Unauthorized';
        const code = isMetaError(err) ? err.code : 'UNAUTHORIZED';
        this.send(conn, 'auth.error', { error: msg, code });
        conn.ws.close(4001, msg);
      }
      return;
    }

    const user = conn.user;

    try {
      switch (type) {
        case 'presence.set': {
          const label =
            frame.statusLabel === null || frame.statusLabel === undefined
              ? null
              : String(frame.statusLabel);
          const presence = this.presence.setStatusLabel(user.id, label);
          this.sendAck(conn, reqId, { ok: true, data: { presence } });
          return;
        }

        case 'chat.subscribe': {
          const rawChannel = String(frame.channel ?? '');
          const parsed = await this.chat.assertChannelAccess(user, rawChannel, 'read');
          this.subscribeChannel(conn, parsed.channel);
          this.sendAck(conn, reqId, { ok: true, data: { channel: parsed.channel } });
          return;
        }

        case 'chat.unsubscribe': {
          const rawChannel = String(frame.channel ?? '').trim();
          if (rawChannel) this.unsubscribeChannel(conn, rawChannel);
          this.sendAck(conn, reqId, { ok: true, data: { channel: rawChannel } });
          return;
        }

        case 'chat.send': {
          const rawChannel = String(frame.channel ?? '');
          const message = await this.chat.sendMessage(user, rawChannel, frame.body);
          this.sendAck(conn, reqId, { ok: true, data: { message } });
          return;
        }

        case 'chat.read': {
          const otherId = Number(frame.userId);
          const lastId = frame.lastReadMessageId != null ? Number(frame.lastReadMessageId) : undefined;
          const res = this.chat.markDmRead(user.id, otherId, lastId);
          this.sendAck(conn, reqId, { ok: true, data: res });
          return;
        }

        case 'lobby.subscribe': {
          const lobbyId = String(frame.lobbyId ?? '').trim();
          const lobby = this.lobbies.getForViewer(lobbyId, user.id);
          this.subscribeLobby(conn, lobby.id);
          this.sendAck(conn, reqId, { ok: true, data: { lobby } });
          return;
        }

        case 'lobby.unsubscribe': {
          const lobbyId = String(frame.lobbyId ?? '').trim();
          if (lobbyId) this.unsubscribeLobby(conn, lobbyId);
          this.sendAck(conn, reqId, { ok: true });
          return;
        }

        default: {
          this.sendAck(conn, reqId, { ok: false, error: `Unknown message type: ${type}`, code: 'UNKNOWN_TYPE' });
          if (!reqId) {
            this.send(conn, 'error', { error: `Unknown message type: ${type}`, code: 'UNKNOWN_TYPE' });
          }
        }
      }
    } catch (err) {
      const message = isMetaError(err) ? err.message : 'Request failed';
      const code = isMetaError(err) ? err.code : 'INTERNAL_ERROR';
      if (reqId) {
        this.sendAck(conn, reqId, { ok: false, error: message, code });
      } else {
        this.send(conn, 'error', { error: message, code });
      }
    }
  }

  // --- Public fan-out helpers ---

  emitToUser<K extends WsServerEventName>(
    userId: number,
    type: K,
    payload: WsServerEventMap[K],
  ): void {
    const conns = this.userConns.get(userId);
    if (!conns) return;
    for (const conn of conns) {
      this.send(conn, type, payload);
    }
  }

  emitCustomToUser(userId: number, event: string, payload: unknown): void {
    this.emitToUser(userId, 'custom', { event, payload });
  }

  disconnectUser(userId: number, code = 1012, reason = 'Disconnected'): number {
    const conns = this.userConns.get(userId);
    if (!conns) return 0;
    let count = 0;
    for (const conn of [...conns]) {
      count += 1;
      try {
        conn.ws.close(code, reason);
      } catch {
        conn.ws.terminate();
      }
    }
    return count;
  }

  private broadcastPresenceUpdate(userId: number, presence: PresenceInfo): void {
    const friendIds = this.friends.listAcceptedFriendIds(userId);
    for (const fid of friendIds) {
      this.emitToUser(fid, 'presence.update', { userId, presence });
    }
    // Also notify the user's own connected sessions so UI stays synced across tabs.
    this.emitToUser(userId, 'presence.update', { userId, presence });
  }

  // --- LobbyEventsSink ---

  onLobbyUpdated(lobby: LobbyDto, notifyUserIds?: number[]): void {
    const recipients = new Set<ClientConn>();
    const subs = this.lobbySubs.get(lobby.id);
    if (subs) {
      for (const c of subs) recipients.add(c);
    }
    const memberIds = new Set<number>([
      lobby.hostUserId,
      ...(notifyUserIds ?? []),
    ]);
    for (const s of lobby.seats) {
      if (s.kind === 'user') memberIds.add(s.userId);
    }
    for (const uid of memberIds) {
      const conns = this.userConns.get(uid);
      if (conns) {
        for (const c of conns) recipients.add(c);
      }
    }
    for (const conn of recipients) {
      this.send(conn, 'lobby.updated', { lobby });
    }
  }

  onLobbyListUpdated(reason: string, lobbyId?: string): void {
    for (const conn of this.openLobbySubs) {
      this.send(conn, 'lobby.list_updated', { reason, ...(lobbyId ? { lobbyId } : {}) });
    }
  }

  onLobbyStarted(result: LobbyStartResult): void {
    // Each human player gets their own personalized match token!
    for (const [userId, tokenInfo] of result.tokensByUserId.entries()) {
      this.emitToUser(userId, 'lobby.started', {
        lobby: result.lobby,
        matchId: result.matchId,
        seat: tokenInfo.seat,
        matchToken: tokenInfo.matchToken,
        expiresAt: tokenInfo.expiresAt,
      });
    }
  }

  onLobbyFinished(lobbyId: string, matchId: string, memberUserIds: number[]): void {
    const notified = new Set<ClientConn>();
    const subs = this.lobbySubs.get(lobbyId);
    if (subs) {
      for (const c of subs) notified.add(c);
    }
    for (const uid of memberUserIds) {
      const conns = this.userConns.get(uid);
      if (conns) {
        for (const c of conns) notified.add(c);
      }
    }
    for (const conn of notified) {
      this.send(conn, 'lobby.finished', { lobbyId, matchId });
    }
  }

  onLobbyCancelled(lobbyId: string, reason: string, memberUserIds: number[]): void {
    const notified = new Set<ClientConn>();
    const subs = this.lobbySubs.get(lobbyId);
    if (subs) {
      for (const c of subs) notified.add(c);
    }
    for (const uid of memberUserIds) {
      const conns = this.userConns.get(uid);
      if (conns) {
        for (const c of conns) notified.add(c);
      }
    }
    for (const conn of notified) {
      this.send(conn, 'lobby.cancelled', { lobbyId, reason });
    }
  }

  onLobbyKicked(lobbyId: string, kickedUserId: number, byUserId: number): void {
    this.emitToUser(kickedUserId, 'lobby.kicked', { lobbyId, byUserId });
    const conns = this.userConns.get(kickedUserId);
    if (conns) {
      for (const conn of conns) {
        this.unsubscribeLobby(conn, lobbyId);
      }
    }
  }

  onInviteReceived(toUserId: number, invite: LobbyInviteDto): void {
    this.emitToUser(toUserId, 'invite.received', { invite });
  }

  onInviteUpdated(toUserId: number | null, inviteId: number, lobbyId: string, status: string): void {
    if (toUserId != null) {
      this.emitToUser(toUserId, 'invite.updated', { inviteId, lobbyId, status });
    }
  }

  // --- ChatEventsSink ---

  onMessage(parsed: ParsedChannel, message: ChatMessageDto): void {
    const recipients = new Set<ClientConn>();

    const subs = this.channelSubs.get(parsed.channel);
    if (subs) {
      for (const c of subs) recipients.add(c);
    }

    // Fan out DMs to both participants' user connections even if not subscribed yet.
    if (parsed.kind === 'dm') {
      for (const uid of [parsed.userA, parsed.userB]) {
        const conns = this.userConns.get(uid);
        if (conns) {
          for (const c of conns) recipients.add(c);
        }
      }
    }

    // Fan out lobby/game messages to seated human members.
    if (parsed.kind === 'lobby') {
      for (const uid of this.lobbies.getHumanMemberIds(parsed.lobbyId)) {
        const conns = this.userConns.get(uid);
        if (conns) {
          for (const c of conns) recipients.add(c);
        }
      }
    } else if (parsed.kind === 'game') {
      const lobby = this.lobbies.getByMatchId(parsed.matchId);
      if (lobby) {
        for (const uid of this.lobbies.getHumanMemberIds(lobby.id)) {
          const conns = this.userConns.get(uid);
          if (conns) {
            for (const c of conns) recipients.add(c);
          }
        }
      }
    }

    for (const conn of recipients) {
      const viewerId = conn.user?.id;
      if (!viewerId) continue;
      // Enforce block list: do not deliver messages from blocked senders.
      if (viewerId !== message.senderId && this.friends.isBlockedBetween(viewerId, message.senderId)) {
        continue;
      }
      this.send(conn, 'chat.message', { message });
    }
  }

  onReadReceipt(channel: string, userId: number, otherUserId: number, lastReadMessageId: number): void {
    const payload = { channel, userId, lastReadMessageId };
    this.emitToUser(userId, 'chat.read', payload);
    this.emitToUser(otherUserId, 'chat.read', payload);
  }

  onMessageDeleted(channel: string, messageId: number): void {
    const subs = this.channelSubs.get(channel);
    if (!subs) return;
    for (const conn of subs) {
      this.send(conn, 'chat.deleted', { channel, messageId });
    }
  }

  close(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const { server, listener } of this.attachedServers) {
      server.off('upgrade', listener);
    }
    this.attachedServers = [];
    for (const conn of [...this.connections]) {
      try {
        conn.ws.close(1001, 'Server shutting down');
      } catch {
        conn.ws.terminate();
      }
      this.cleanupConnection(conn);
    }
    this.wss.close();
  }
}
