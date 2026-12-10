export interface MetaUser {
  id: number;
  username: string | null;
  email: string | null;
  isAdmin: boolean;
  isGuest: boolean;
  needsUsername: boolean;
  createdAt: string;
}

export interface PublicUser {
  id: number;
  username: string;
}

export type PresenceState = 'offline' | 'online' | 'in_lobby' | 'in_game';

export interface PresenceInfo {
  status: PresenceState;
  statusLabel: string | null;
  lobbyIds: string[];
  matchIds: string[];
}

export interface FriendEntry {
  friendshipId: number;
  userId: number;
  username: string;
  status: 'pending' | 'accepted';
  requestedBy: number;
  createdAt: string;
  presence?: PresenceInfo;
}

export interface FriendsBundle {
  accepted: FriendEntry[];
  pendingIncoming: FriendEntry[];
  pendingOutgoing: FriendEntry[];
}

export interface BlockedUser {
  userId: number;
  username: string | null;
  createdAt: string;
}

export type LobbyVisibility = 'open' | 'private';
export type LobbyStatus = 'waiting' | 'started' | 'finished' | 'cancelled';

export interface UserLobbySeat {
  kind: 'user';
  seat: number;
  userId: number;
  username: string;
  isReady: boolean;
  joinedAt: string;
}

export interface ReservedLobbySeat {
  kind: 'reserved';
  seat: number;
  userId: null;
  label: string;
  metadata: Record<string, unknown> | null;
  isReady: true;
  joinedAt: string;
}

export type LobbySeat = UserLobbySeat | ReservedLobbySeat;

export interface LobbyDto {
  id: string;
  code: string;
  hostUserId: number;
  hostUsername: string;
  visibility: LobbyVisibility;
  status: LobbyStatus;
  minPlayers: number;
  maxPlayers: number;
  settings: Record<string, unknown>;
  matchId: string | null;
  seats: LobbySeat[];
  seatsFilled: number;
  seatsOpen: number;
  createdAt: string;
  updatedAt: string;
}

export interface OpenLobbySummary {
  id: string;
  code: string;
  hostUserId: number;
  hostUsername: string;
  visibility: LobbyVisibility;
  minPlayers: number;
  maxPlayers: number;
  seatsFilled: number;
  seatsOpen: number;
  settings: Record<string, unknown>;
  seats: LobbySeat[];
  viewerIsSeated: boolean;
  createdAt: string;
}

export interface LobbyInviteDto {
  id: number;
  lobbyId: string;
  lobbyCode: string | null;
  fromUserId: number;
  fromUsername: string;
  toUserId: number | null;
  toEmail: string | null;
  status: 'pending' | 'accepted' | 'declined' | 'cancelled' | 'expired';
  lobbyStatus: LobbyStatus | null;
  seatsFilled: number | null;
  maxPlayers: number | null;
  settings: Record<string, unknown> | null;
  createdAt: string;
}

export interface MatchTokenPlayer {
  id: string | null;
  username: string;
  seat: number;
  kind: 'user' | 'reserved';
  metadata?: Record<string, unknown> | null;
}

export interface AccessTokenPayload {
  purpose: 'access';
  iss: string;
  aud?: string;
  sub: string;
  username: string;
  email: string | null;
  is_admin: boolean;
  iat: number;
  exp: number;
}

export interface SignupTokenPayload {
  purpose: 'signup';
  iss: string;
  aud?: string;
  sub: string;
  email: string | null;
  iat: number;
  exp: number;
}

export interface MatchTokenPayload {
  purpose: 'match';
  iss: string;
  aud?: string;
  sub: string;
  seat: number;
  match_id: string;
  lobby_id: string;
  host: { id: string; username: string };
  players: MatchTokenPlayer[];
  settings: Record<string, unknown>;
  iat: number;
  exp: number;
}

export interface MatchTokenResponse {
  matchId: string;
  lobbyId: string;
  seat: number;
  matchToken: string;
  expiresAt: string;
}

export interface ChatMessageDto {
  id: number;
  channel: string;
  senderId: number;
  senderUsername: string;
  body: string;
  createdAt: string;
}

export interface ChatHistoryPage {
  channel: string;
  messages: ChatMessageDto[];
  nextCursor: number | null;
  hasMore: boolean;
}

export interface DmConversationDto {
  userId: number;
  username: string;
  channel: string;
  lastMessage: ChatMessageDto | null;
  unreadCount: number;
  lastReadMessageId: number;
}

export interface AuthSessionResponse {
  ok: true;
  token: string;
  tokenPurpose: 'access' | 'signup';
  needsUsername: boolean;
  expiresAt: string;
  user: MetaUser;
}

export interface WsServerEventMap {
  'auth.ok': {
    user: MetaUser;
    presence: PresenceInfo;
    friendsPresence: Record<number, PresenceInfo>;
  };
  'auth.error': {
    error: string;
    code?: string;
  };
  'presence.snapshot': {
    self: PresenceInfo;
    friends: Record<number, PresenceInfo>;
  };
  'presence.update': {
    userId: number;
    presence: PresenceInfo;
  };
  'lobby.list_updated': {
    reason: string;
    lobbyId?: string;
  };
  'lobby.updated': {
    lobby: LobbyDto;
  };
  'lobby.started': {
    lobby: LobbyDto;
    matchId: string;
    seat: number;
    matchToken: string;
    expiresAt: string;
  };
  'lobby.finished': {
    lobbyId: string;
    matchId: string;
  };
  'lobby.cancelled': {
    lobbyId: string;
    reason: string;
  };
  'lobby.kicked': {
    lobbyId: string;
    byUserId: number;
  };
  'invite.received': {
    invite: LobbyInviteDto;
  };
  'invite.updated': {
    inviteId: number;
    lobbyId: string;
    status: string;
  };
  'friend.request': {
    friendshipId: number;
    fromUserId: number;
    fromUsername: string;
  };
  'friend.accepted': {
    friendshipId: number;
    userId: number;
    username: string;
  };
  'friend.removed': {
    friendshipId: number;
    userId: number;
  };
  'chat.message': {
    message: ChatMessageDto;
  };
  'chat.read': {
    channel: string;
    userId: number;
    lastReadMessageId: number;
  };
  'chat.deleted': {
    channel: string;
    messageId: number;
  };
  'custom': {
    event: string;
    payload: unknown;
  };
  'ack': {
    reqId: string;
    ok: boolean;
    data?: unknown;
    error?: string;
    code?: string;
  };
  'pong': {
    ts: number;
  };
  'error': {
    error: string;
    code?: string;
  };
}

export type WsServerEventName = keyof WsServerEventMap;
