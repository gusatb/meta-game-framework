import type {
  LobbyDto,
  LobbyInviteDto,
  LobbyVisibility,
  MatchTokenResponse,
  OpenLobbySummary,
} from '../../client/types.js';
import type { ResolvedConfig } from '../config.js';
import type { SqliteDb } from '../db/sqlite.js';
import { MetaError } from '../errors.js';
import type { FriendsService } from './friends.js';
import type { PresenceService } from './presence.js';
import {
  createLobby,
  generateLobbyCode,
  generateLobbyId,
  generateMatchId,
  getHumanMemberIds,
  getLobbyByCode,
  getLobbyById,
  getLobbyByMatchId,
  getLobbyForViewer,
  isLobbyMember,
  isMatchMember,
  listOpenLobbies,
  listUserLobbies,
  normalizeLobbyCode,
  updateLobbySettings,
  type LobbyCtx,
  type LobbyEventsSink,
  type LobbyStartResult,
} from './lobbies/core.js';
import {
  addReservedSeat,
  kickMember,
  leaveLobby,
  removeReservedSeat,
  seatUserInLobby,
  setMemberReady,
  transferLobbyHost,
  updateReservedSeat,
} from './lobbies/seats.js';
import {
  cancelLobby,
  finishMatchById,
  getMatchToken,
  setMatchStatus,
  startLobby,
} from './lobbies/matches.js';
import {
  acceptLobbyInvite,
  declineLobbyInvite,
  inviteToLobby,
  listIncomingInvites,
} from './lobbies/invites.js';

export {
  generateLobbyId,
  generateMatchId,
  generateLobbyCode,
  normalizeLobbyCode,
  type LobbyStartResult,
  type LobbyEventsSink,
};

export class LobbiesService {
  private events: LobbyEventsSink | null = null;
  private readonly ctx: LobbyCtx;

  constructor(
    db: SqliteDb,
    config: ResolvedConfig,
    friends: FriendsService,
    presence: PresenceService,
  ) {
    this.ctx = {
      db,
      config,
      friends,
      presence,
      getEvents: () => this.events,
    };
  }

  setEventsSink(sink: LobbyEventsSink): void {
    this.events = sink;
  }

  getById(lobbyId: string): LobbyDto | null {
    return getLobbyById(this.ctx.db, lobbyId);
  }

  getByCode(code: string): LobbyDto | null {
    return getLobbyByCode(this.ctx.db, code);
  }

  getByMatchId(matchId: string): LobbyDto | null {
    return getLobbyByMatchId(this.ctx.db, matchId);
  }

  isMember(lobbyId: string, userId: number): boolean {
    return isLobbyMember(this.ctx.db, lobbyId, userId);
  }

  isMemberOfMatch(matchId: string, userId: number): boolean {
    return isMatchMember(this.ctx.db, matchId, userId);
  }

  getHumanMemberIds(lobbyId: string): number[] {
    return getHumanMemberIds(this.ctx.db, lobbyId);
  }

  getForViewer(lobbyId: string, viewerId: number): LobbyDto {
    return getLobbyForViewer(this.ctx.db, lobbyId, viewerId);
  }

  listOpen(viewerId: number): OpenLobbySummary[] {
    return listOpenLobbies(this.ctx, viewerId);
  }

  listMine(userId: number): LobbyDto[] {
    return listUserLobbies(this.ctx.db, userId);
  }

  create(
    hostUserId: number,
    opts: {
      visibility?: LobbyVisibility;
      minPlayers?: number;
      maxPlayers?: number;
      settings?: Record<string, unknown>;
    } = {},
  ): LobbyDto {
    return createLobby(this.ctx, hostUserId, opts);
  }

  join(lobbyId: string, userId: number): { lobby: LobbyDto; alreadySeated: boolean } {
    return seatUserInLobby(this.ctx, lobbyId, userId, { allowPrivate: false });
  }

  joinByCode(code: string, userId: number): { lobby: LobbyDto; alreadySeated: boolean } {
    const lobby = this.getByCode(code);
    if (!lobby) {
      throw new MetaError(404, 'NOT_FOUND', 'Invalid lobby code');
    }
    return seatUserInLobby(this.ctx, lobby.id, userId, { allowPrivate: true });
  }

  leave(lobbyId: string, userId: number): { lobby: LobbyDto | null; cancelled: boolean } {
    return leaveLobby(this.ctx, lobbyId, userId);
  }

  setReady(lobbyId: string, userId: number, ready: boolean): LobbyDto {
    return setMemberReady(this.ctx, lobbyId, userId, ready);
  }

  updateSettings(
    lobbyId: string,
    hostUserId: number,
    patch: {
      settings?: Record<string, unknown>;
      visibility?: LobbyVisibility;
      minPlayers?: number;
      maxPlayers?: number;
    },
  ): LobbyDto {
    return updateLobbySettings(this.ctx, lobbyId, hostUserId, patch);
  }

  kick(lobbyId: string, hostUserId: number, targetUserId: number): LobbyDto {
    return kickMember(this.ctx, lobbyId, hostUserId, targetUserId);
  }

  transferHost(lobbyId: string, hostUserId: number, nextHostUserId: number): LobbyDto {
    return transferLobbyHost(this.ctx, lobbyId, hostUserId, nextHostUserId);
  }

  addReservedSeat(
    lobbyId: string,
    hostUserId: number,
    opts: { label: string; metadata?: Record<string, unknown> | null; seat?: number },
  ): LobbyDto {
    return addReservedSeat(this.ctx, lobbyId, hostUserId, opts);
  }

  updateReservedSeat(
    lobbyId: string,
    hostUserId: number,
    seatIndex: number,
    patch: { label?: string; metadata?: Record<string, unknown> | null },
  ): LobbyDto {
    return updateReservedSeat(this.ctx, lobbyId, hostUserId, seatIndex, patch);
  }

  removeReservedSeat(lobbyId: string, hostUserId: number, seatIndex: number): LobbyDto {
    return removeReservedSeat(this.ctx, lobbyId, hostUserId, seatIndex);
  }

  getMatchToken(lobbyId: string, userId: number): MatchTokenResponse {
    return getMatchToken(this.ctx, lobbyId, userId);
  }

  start(lobbyId: string, hostUserId: number): Promise<LobbyStartResult> {
    return startLobby(this.ctx, lobbyId, hostUserId);
  }

  cancel(lobbyId: string, hostUserId: number): { ok: true; lobbyId: string } {
    return cancelLobby(this.ctx, lobbyId, hostUserId);
  }

  finishByMatchId(matchId: string): { ok: true; lobbyId: string; matchId: string; alreadyFinished: boolean } {
    return finishMatchById(this.ctx, matchId);
  }

  setMatchStatus(matchId: string, statusLabel: string | null): { ok: true; matchId: string; statusLabel: string | null } {
    return setMatchStatus(this.ctx, matchId, statusLabel);
  }

  listIncomingInvites(userId: number): LobbyInviteDto[] {
    return listIncomingInvites(this.ctx.db, userId);
  }

  invite(
    lobbyId: string,
    hostUserId: number,
    target: { userId?: number; username?: string; email?: string },
  ): Promise<{ invite: LobbyInviteDto; emailSent?: boolean }> {
    return inviteToLobby(this.ctx, lobbyId, hostUserId, target);
  }

  acceptInvite(inviteId: number, userId: number): { ok: true; inviteId: number; lobby: LobbyDto } {
    return acceptLobbyInvite(this.ctx, inviteId, userId);
  }

  declineInvite(inviteId: number, userId: number): { ok: true; inviteId: number } {
    return declineLobbyInvite(this.ctx, inviteId, userId);
  }
}
