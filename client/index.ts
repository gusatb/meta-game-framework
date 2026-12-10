import type {
  AuthSessionResponse,
  BlockedUser,
  ChatHistoryPage,
  ChatMessageDto,
  DmConversationDto,
  FriendsBundle,
  LobbyDto,
  LobbyInviteDto,
  LobbyVisibility,
  MatchTokenResponse,
  MetaUser,
  OpenLobbySummary,
  PresenceInfo,
  PublicUser,
  WsServerEventMap,
  WsServerEventName,
} from './types.js';

export type {
  AuthSessionResponse,
  BlockedUser,
  ChatHistoryPage,
  ChatMessageDto,
  DmConversationDto,
  FriendsBundle,
  LobbyDto,
  LobbyInviteDto,
  LobbyVisibility,
  MatchTokenResponse,
  MetaUser,
  OpenLobbySummary,
  PresenceInfo,
  PublicUser,
  WsServerEventMap,
  WsServerEventName,
};
export * from './types.js';
export { parseJoinHash, formatJoinHash } from './hashJoin.js';

export class MetaClientError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'MetaClientError';
    this.status = status;
    this.code = code;
  }
}

export interface MetaGameClientOptions {
  /** Base HTTP origin of the meta server (e.g. `https://meta.example.com` or `""` for same-origin). */
  baseUrl?: string;
  /** HTTP API prefix. Defaults to `/api/meta`. */
  basePath?: string;
  /** WebSocket path. Defaults to `${basePath}/ws` (`/api/meta/ws`). */
  wsPath?: string;
  /** Initial JWT token (`access` or `signup`). */
  token?: string | null;
  /** Optional custom `fetch` implementation (defaults to global `fetch`). */
  fetchImpl?: typeof fetch;
  /** Optional custom `WebSocket` constructor (defaults to global `WebSocket`). */
  WebSocketImpl?: typeof WebSocket;
  /** Enable automatic WebSocket reconnect with exponential backoff. Default: `true`. */
  autoReconnect?: boolean;
  /** Base reconnect delay in ms. Default: 1000. */
  reconnectBaseMs?: number;
  /** Max reconnect delay in ms. Default: 15000. */
  reconnectMaxMs?: number;
}

export interface ClientConnectionEvents {
  'ws.open': { reconnected: boolean };
  'ws.close': { code: number; reason: string };
  'ws.error': { error: unknown };
}

export type MetaClientEventMap = WsServerEventMap & ClientConnectionEvents;
export type MetaClientEventName = keyof MetaClientEventMap;

type Listener<T> = (payload: T) => void;

interface PendingAck {
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Zero-dependency ESM client SDK for meta-game-framework.
 * Works in browsers (vanilla JS, Vite, React, Next.js) and Node >= 22.
 */
export class MetaGameClient {
  private readonly baseUrl: string;
  private readonly basePath: string;
  private readonly wsPath: string;
  private readonly fetchImpl: typeof fetch;
  private readonly WebSocketImpl: typeof WebSocket | undefined;
  private readonly autoReconnect: boolean;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;

  private token: string | null;
  private ws: WebSocket | null = null;
  private authenticated = false;
  private manualDisconnect = false;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private hasConnectedOnce = false;
  private reqCounter = 0;

  private readonly listeners = new Map<string, Set<Listener<unknown>>>();
  private readonly pendingAcks = new Map<string, PendingAck>();
  private readonly desiredChannels = new Set<string>();
  private readonly desiredLobbies = new Set<string>();

  constructor(options: MetaGameClientOptions = {}) {
    this.baseUrl = String(options.baseUrl ?? '').replace(/\/+$/, '');
    const bp = String(options.basePath ?? '/api/meta').trim();
    this.basePath = bp === '/' ? '' : bp.startsWith('/') ? bp.replace(/\/+$/, '') : `/${bp.replace(/\/+$/, '')}`;
    const wp = String(options.wsPath ?? `${this.basePath}/ws`).trim();
    this.wsPath = wp.startsWith('/') ? wp : `/${wp}`;
    this.token = options.token ?? null;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.WebSocketImpl = options.WebSocketImpl ?? globalThis.WebSocket;
    this.autoReconnect = options.autoReconnect !== false;
    this.reconnectBaseMs = Math.max(100, options.reconnectBaseMs ?? 1000);
    this.reconnectMaxMs = Math.max(this.reconnectBaseMs, options.reconnectMaxMs ?? 15_000);
  }

  setToken(token: string | null): void {
    this.token = token;
  }

  getToken(): string | null {
    return this.token;
  }

  isConnected(): boolean {
    return Boolean(this.ws && this.ws.readyState === 1 && this.authenticated);
  }

  on<K extends MetaClientEventName>(
    event: K,
    listener: Listener<MetaClientEventMap[K]>,
  ): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener as Listener<unknown>);
    return () => {
      set?.delete(listener as Listener<unknown>);
    };
  }

  private emit<K extends MetaClientEventName>(event: K, payload: MetaClientEventMap[K]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn(payload);
      } catch {
        // isolate subscriber errors
      }
    }
  }

  private buildWsUrl(): string {
    let origin = this.baseUrl;
    if (!origin && typeof globalThis.location === 'object' && globalThis.location?.origin) {
      origin = globalThis.location.origin;
    }
    if (!origin) {
      throw new MetaClientError(0, 'NO_ORIGIN', 'baseUrl is required to open a WebSocket outside a browser');
    }
    const wsOrigin = origin.replace(/^http:\/\//i, 'ws://').replace(/^https:\/\//i, 'wss://');
    return `${wsOrigin}${this.wsPath}`;
  }

  /**
   * Open the multiplexed user WebSocket and authenticate using the first-message JWT handshake.
   * Resolves with the `auth.ok` payload once authenticated.
   */
  connect(tokenOverride?: string): Promise<WsServerEventMap['auth.ok']> {
    if (tokenOverride !== undefined) {
      this.token = tokenOverride;
    }
    if (!this.token) {
      return Promise.reject(new MetaClientError(401, 'NO_TOKEN', 'Access token is required to connect'));
    }
    if (!this.WebSocketImpl) {
      return Promise.reject(new MetaClientError(0, 'NO_WEBSOCKET', 'WebSocket implementation not available'));
    }

    this.manualDisconnect = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.authenticated = false;

    const url = this.buildWsUrl();
    const WsCtor = this.WebSocketImpl;

    return new Promise<WsServerEventMap['auth.ok']>((resolve, reject) => {
      let settled = false;
      const ws = new WsCtor(url);
      this.ws = ws;

      const failInitial = (err: Error) => {
        if (settled) return;
        settled = true;
        reject(err);
      };

      ws.addEventListener('open', () => {
        if (this.ws !== ws) return;
        ws.send(JSON.stringify({ type: 'auth', token: this.token }));
      });

      ws.addEventListener('message', (ev) => {
        if (this.ws !== ws) return;
        let msg: Record<string, unknown>;
        try {
          const text = typeof ev.data === 'string' ? ev.data : String(ev.data);
          msg = JSON.parse(text) as Record<string, unknown>;
        } catch {
          return;
        }
        const type = typeof msg.type === 'string' ? msg.type : '';
        if (!type) return;

        if (type === 'auth.ok') {
          this.authenticated = true;
          this.reconnectAttempts = 0;
          const reconnected = this.hasConnectedOnce;
          this.hasConnectedOnce = true;

          // Re-subscribe desired channels and lobbies on connect/reconnect.
          for (const ch of this.desiredChannels) {
            this.sendRaw({ type: 'chat.subscribe', channel: ch });
          }
          for (const lobbyId of this.desiredLobbies) {
            this.sendRaw({ type: 'lobby.subscribe', lobbyId });
          }

          const payload = msg as unknown as WsServerEventMap['auth.ok'];
          this.emit('auth.ok', payload);
          this.emit('ws.open', { reconnected });
          if (!settled) {
            settled = true;
            resolve(payload);
          }
          return;
        }

        if (type === 'auth.error') {
          const payload = msg as unknown as WsServerEventMap['auth.error'];
          this.emit('auth.error', payload);
          this.manualDisconnect = true; // Do not spin-reconnect on bad credentials
          failInitial(new MetaClientError(401, payload.code ?? 'AUTH_ERROR', payload.error));
          return;
        }

        if (type === 'ack') {
          const reqId = typeof msg.reqId === 'string' ? msg.reqId : '';
          const pending = this.pendingAcks.get(reqId);
          if (pending) {
            clearTimeout(pending.timer);
            this.pendingAcks.delete(reqId);
            if (msg.ok) {
              pending.resolve(msg.data);
            } else {
              pending.reject(
                new MetaClientError(
                  400,
                  typeof msg.code === 'string' ? msg.code : 'WS_ERROR',
                  typeof msg.error === 'string' ? msg.error : 'Request failed',
                ),
              );
            }
          }
          this.emit('ack', msg as unknown as WsServerEventMap['ack']);
          return;
        }

        this.emit(type as WsServerEventName, msg as never);
      });

      ws.addEventListener('error', (err) => {
        this.emit('ws.error', { error: err });
        failInitial(new MetaClientError(0, 'WS_ERROR', 'WebSocket connection failed'));
      });

      ws.addEventListener('close', (ev) => {
        if (this.ws === ws) {
          this.ws = null;
          this.authenticated = false;
        }
        // Reject any in-flight WS requests
        for (const [id, pending] of this.pendingAcks.entries()) {
          clearTimeout(pending.timer);
          pending.reject(new MetaClientError(0, 'WS_CLOSED', 'WebSocket closed'));
          this.pendingAcks.delete(id);
        }
        const closeEvent = ev as { code?: number; reason?: string };
        this.emit('ws.close', {
          code: Number(closeEvent?.code ?? 1000),
          reason: String(closeEvent?.reason ?? ''),
        });
        failInitial(new MetaClientError(0, 'WS_CLOSED', closeEvent?.reason || 'WebSocket closed'));

        if (!this.manualDisconnect && this.autoReconnect && this.token) {
          const delay = Math.min(
            this.reconnectMaxMs,
            this.reconnectBaseMs * Math.pow(2, this.reconnectAttempts),
          );
          const jitter = Math.floor(Math.random() * 250);
          this.reconnectAttempts += 1;
          this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            if (!this.manualDisconnect && this.token) {
              void this.connect().catch(() => {
                // next close event will schedule retry
              });
            }
          }, delay + jitter);
        }
      });
    });
  }

  disconnect(): void {
    this.manualDisconnect = true;
    this.authenticated = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close(1000, 'Client disconnect');
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }

  private sendRaw(frame: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== 1) return;
    this.ws.send(JSON.stringify(frame));
  }

  private sendWsRequest<T = unknown>(frame: Record<string, unknown>, timeoutMs = 8000): Promise<T> {
    if (!this.ws || this.ws.readyState !== 1 || !this.authenticated) {
      return Promise.reject(new MetaClientError(0, 'NOT_CONNECTED', 'WebSocket is not connected'));
    }
    const reqId = `r_${++this.reqCounter}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingAcks.delete(reqId);
        reject(new MetaClientError(408, 'WS_TIMEOUT', 'WebSocket request timed out'));
      }, timeoutMs);
      this.pendingAcks.set(reqId, {
        resolve: resolve as (data: unknown) => void,
        reject,
        timer,
      });
      this.sendRaw({ ...frame, reqId });
    });
  }

  private async request<T>(
    method: string,
    subPath: string,
    body?: Record<string, unknown>,
    opts: { auth?: boolean } = {},
  ): Promise<T> {
    const headers: Record<string, string> = {};
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (opts.auth !== false && this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }

    const res = await this.fetchImpl(`${this.baseUrl}${this.basePath}${subPath}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      throw new MetaClientError(
        res.status,
        typeof json.code === 'string' ? json.code : `HTTP_${res.status}`,
        typeof json.error === 'string' ? json.error : `Request failed (${res.status})`,
      );
    }
    return json as T;
  }

  // --- REST + WS Namespaces ---

  readonly auth = {
    requestMagicLink: (email: string) =>
      this.request<{ ok: true; message: string }>('POST', '/auth/magic-link/request', { email }, { auth: false }),

    verifyMagicCode: async (params: { code: string; email: string }): Promise<AuthSessionResponse> => {
      const res = await this.request<AuthSessionResponse>(
        'POST',
        '/auth/magic-link/verify',
        params,
        { auth: false },
      );
      this.token = res.token;
      return res;
    },

    verifyMagicLink: async (token: string): Promise<AuthSessionResponse> => {
      const res = await this.request<AuthSessionResponse>(
        'POST',
        '/auth/magic-link/verify',
        { token },
        { auth: false },
      );
      this.token = res.token;
      return res;
    },

    chooseUsername: async (username: string): Promise<AuthSessionResponse> => {
      const res = await this.request<AuthSessionResponse>('POST', '/auth/choose-username', { username });
      this.token = res.token;
      return res;
    },

    me: () =>
      this.request<{ user: MetaUser; tokenPurpose: 'access' | 'signup' }>('GET', '/auth/me'),
  };

  readonly users = {
    search: (q: string, limit?: number) => {
      const qs = new URLSearchParams({ q });
      if (limit != null) qs.set('limit', String(limit));
      return this.request<{ users: PublicUser[] }>('GET', `/users/search?${qs.toString()}`);
    },
  };

  readonly friends = {
    list: () => this.request<FriendsBundle>('GET', '/friends'),

    requestByUsername: (username: string) =>
      this.request<{ friendship: { friendshipId: number; status: 'pending' | 'accepted'; otherUserId: number; otherUsername: string } }>(
        'POST',
        '/friends/request',
        { username },
      ),

    requestById: (userId: number) =>
      this.request<{ friendship: { friendshipId: number; status: 'pending' | 'accepted'; otherUserId: number; otherUsername: string } }>(
        'POST',
        '/friends/request',
        { userId },
      ),

    accept: (friendshipId: number) =>
      this.request<{ friendshipId: number; status: 'accepted'; otherUserId: number }>(
        'POST',
        `/friends/${encodeURIComponent(friendshipId)}/accept`,
      ),

    decline: (friendshipId: number) =>
      this.request<{ ok: true; friendshipId: number }>(
        'POST',
        `/friends/${encodeURIComponent(friendshipId)}/decline`,
      ),

    remove: (friendshipId: number) =>
      this.request<{ ok: true; friendshipId: number }>(
        'POST',
        `/friends/${encodeURIComponent(friendshipId)}/remove`,
      ),
  };

  readonly blocks = {
    list: () => this.request<{ blocked: BlockedUser[] }>('GET', '/blocks'),

    block: (userId: number) =>
      this.request<{ ok: true; blocked: true }>('POST', `/users/${encodeURIComponent(userId)}/block`, {
        blocked: true,
      }),

    unblock: (userId: number) =>
      this.request<{ ok: true; blocked: false }>(
        'POST',
        `/users/${encodeURIComponent(userId)}/unblock`,
      ),
  };

  readonly presence = {
    setStatusLabel: (statusLabel: string | null) =>
      this.sendWsRequest<{ presence: PresenceInfo }>({ type: 'presence.set', statusLabel }),
  };

  readonly lobbies = {
    create: (opts?: {
      visibility?: LobbyVisibility;
      minPlayers?: number;
      maxPlayers?: number;
      settings?: Record<string, unknown>;
    }) => this.request<{ lobby: LobbyDto }>('POST', '/lobbies', opts ?? {}),

    listOpen: () => this.request<{ lobbies: OpenLobbySummary[] }>('GET', '/lobbies/open'),

    listMine: () => this.request<{ lobbies: LobbyDto[] }>('GET', '/lobbies/mine'),

    get: (lobbyId: string) =>
      this.request<{ lobby: LobbyDto }>('GET', `/lobbies/${encodeURIComponent(lobbyId)}`),

    join: (lobbyId: string) =>
      this.request<{ ok: true; lobby: LobbyDto; alreadySeated: boolean }>(
        'POST',
        `/lobbies/${encodeURIComponent(lobbyId)}/join`,
      ),

    joinByCode: (code: string) =>
      this.request<{ ok: true; lobby: LobbyDto; alreadySeated: boolean }>(
        'POST',
        `/lobbies/join-code/${encodeURIComponent(code)}`,
      ),

    leave: (lobbyId: string) =>
      this.request<{ ok: true; lobby: LobbyDto | null; cancelled: boolean }>(
        'POST',
        `/lobbies/${encodeURIComponent(lobbyId)}/leave`,
      ),

    setReady: (lobbyId: string, ready: boolean) =>
      this.request<{ ok: true; lobby: LobbyDto }>(
        'POST',
        `/lobbies/${encodeURIComponent(lobbyId)}/ready`,
        { ready },
      ),

    updateSettings: (
      lobbyId: string,
      patch: {
        settings?: Record<string, unknown>;
        visibility?: LobbyVisibility;
        minPlayers?: number;
        maxPlayers?: number;
      },
    ) =>
      this.request<{ ok: true; lobby: LobbyDto }>(
        'PATCH',
        `/lobbies/${encodeURIComponent(lobbyId)}/settings`,
        patch,
      ),

    kick: (lobbyId: string, userId: number) =>
      this.request<{ ok: true; lobby: LobbyDto }>(
        'POST',
        `/lobbies/${encodeURIComponent(lobbyId)}/kick`,
        { userId },
      ),

    transferHost: (lobbyId: string, userId: number) =>
      this.request<{ ok: true; lobby: LobbyDto }>(
        'POST',
        `/lobbies/${encodeURIComponent(lobbyId)}/transfer-host`,
        { userId },
      ),

    addReservedSeat: (
      lobbyId: string,
      opts: { label: string; metadata?: Record<string, unknown> | null; seat?: number },
    ) =>
      this.request<{ ok: true; lobby: LobbyDto }>(
        'POST',
        `/lobbies/${encodeURIComponent(lobbyId)}/reserved-seats`,
        opts,
      ),

    updateReservedSeat: (
      lobbyId: string,
      seatIndex: number,
      patch: { label?: string; metadata?: Record<string, unknown> | null },
    ) =>
      this.request<{ ok: true; lobby: LobbyDto }>(
        'PATCH',
        `/lobbies/${encodeURIComponent(lobbyId)}/reserved-seats/${encodeURIComponent(seatIndex)}`,
        patch,
      ),

    removeReservedSeat: (lobbyId: string, seatIndex: number) =>
      this.request<{ ok: true; lobby: LobbyDto }>(
        'DELETE',
        `/lobbies/${encodeURIComponent(lobbyId)}/reserved-seats/${encodeURIComponent(seatIndex)}`,
      ),

    start: (lobbyId: string) =>
      this.request<{
        ok: true;
        lobby: LobbyDto;
        matchId: string;
        seat: number;
        matchToken: string;
        expiresAt: string;
        metadata?: Record<string, unknown>;
      }>('POST', `/lobbies/${encodeURIComponent(lobbyId)}/start`),

    cancel: (lobbyId: string) =>
      this.request<{ ok: true; lobbyId: string }>(
        'POST',
        `/lobbies/${encodeURIComponent(lobbyId)}/cancel`,
      ),

    getMatchToken: (lobbyId: string) =>
      this.request<MatchTokenResponse>(
        'GET',
        `/lobbies/${encodeURIComponent(lobbyId)}/match-token`,
      ),

    subscribe: async (lobbyId: string): Promise<{ lobby: LobbyDto }> => {
      this.desiredLobbies.add(lobbyId);
      return this.sendWsRequest<{ lobby: LobbyDto }>({ type: 'lobby.subscribe', lobbyId });
    },

    unsubscribe: async (lobbyId: string): Promise<void> => {
      this.desiredLobbies.delete(lobbyId);
      if (this.isConnected()) {
        await this.sendWsRequest({ type: 'lobby.unsubscribe', lobbyId });
      }
    },
  };

  readonly invites = {
    list: () => this.request<{ invites: LobbyInviteDto[] }>('GET', '/invites'),

    send: (lobbyId: string, target: { userId?: number; username?: string; email?: string }) =>
      this.request<{ invite: LobbyInviteDto; emailSent?: boolean }>(
        'POST',
        `/lobbies/${encodeURIComponent(lobbyId)}/invites`,
        target,
      ),

    accept: (inviteId: number) =>
      this.request<{ ok: true; inviteId: number; lobby: LobbyDto }>(
        'POST',
        `/invites/${encodeURIComponent(inviteId)}/accept`,
      ),

    decline: (inviteId: number) =>
      this.request<{ ok: true; inviteId: number }>(
        'POST',
        `/invites/${encodeURIComponent(inviteId)}/decline`,
      ),
  };

  readonly chat = {
    history: (channel: string, opts?: { beforeId?: number; limit?: number }) => {
      const qs = new URLSearchParams();
      if (opts?.beforeId != null) qs.set('beforeId', String(opts.beforeId));
      if (opts?.limit != null) qs.set('limit', String(opts.limit));
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return this.request<ChatHistoryPage>(
        'GET',
        `/chat/channels/${encodeURIComponent(channel)}/messages${suffix}`,
      );
    },

    send: async (channel: string, body: string): Promise<ChatMessageDto> => {
      if (this.isConnected()) {
        const data = await this.sendWsRequest<{ message: ChatMessageDto }>({
          type: 'chat.send',
          channel,
          body,
        });
        return data.message;
      }
      const res = await this.request<{ ok: true; message: ChatMessageDto }>(
        'POST',
        `/chat/channels/${encodeURIComponent(channel)}/messages`,
        { body },
      );
      return res.message;
    },

    subscribe: async (channel: string): Promise<{ channel: string }> => {
      this.desiredChannels.add(channel);
      return this.sendWsRequest<{ channel: string }>({ type: 'chat.subscribe', channel });
    },

    unsubscribe: async (channel: string): Promise<void> => {
      this.desiredChannels.delete(channel);
      if (this.isConnected()) {
        await this.sendWsRequest({ type: 'chat.unsubscribe', channel });
      }
    },

    listDms: (limit?: number) => {
      const suffix = limit != null ? `?limit=${encodeURIComponent(limit)}` : '';
      return this.request<{ conversations: DmConversationDto[] }>('GET', `/chat/dms${suffix}`);
    },

    markDmRead: (otherUserId: number, lastReadMessageId?: number) =>
      this.request<{ ok: true; channel: string; lastReadMessageId: number }>(
        'POST',
        `/chat/dms/${encodeURIComponent(otherUserId)}/read`,
        lastReadMessageId != null ? { lastReadMessageId } : {},
      ),

    deleteMessage: (messageId: number) =>
      this.request<{ ok: true; channel: string; messageId: number }>(
        'DELETE',
        `/chat/messages/${encodeURIComponent(messageId)}`,
      ),
  };
}
