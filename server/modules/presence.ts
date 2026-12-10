import type { PresenceInfo, PresenceState } from '../../client/types.js';
import type { SqliteDb } from '../db/sqlite.js';

interface UserPresenceRecord {
  socketIds: Set<string>;
  customStatusLabel: string | null;
  lastEmittedKey: string;
}

function presenceEqualKey(p: PresenceInfo): string {
  return JSON.stringify([p.status, p.statusLabel, p.lobbyIds, p.matchIds]);
}

/**
 * Real-time presence derived from active WebSocket connections plus active
 * multi-lobby / multi-match memberships in SQLite.
 *
 * Priority when connected: `in_game` > `in_lobby` > `online`.
 * Disconnected users always report `offline`.
 */
export class PresenceService {
  private readonly users = new Map<number, UserPresenceRecord>();
  private readonly matchStatusLabels = new Map<string, string>();
  private onChangeListener: ((userId: number, presence: PresenceInfo) => void) | null = null;

  constructor(private readonly db: SqliteDb) {}

  setOnChange(listener: (userId: number, presence: PresenceInfo) => void): void {
    this.onChangeListener = listener;
  }

  private queryActiveMemberships(userId: number): { lobbyIds: string[]; matchIds: string[] } {
    const rows = this.db.all<{ id: string; status: string; match_id: string | null }>(
      `SELECT l.id, l.status, l.match_id
       FROM lobby_members lm
       JOIN lobbies l ON l.id = lm.lobby_id
       WHERE lm.user_id = ?
         AND l.status IN ('waiting', 'started')
       ORDER BY l.updated_at DESC, l.id ASC;`,
      userId,
    );
    const lobbyIds: string[] = [];
    const matchIds: string[] = [];
    for (const r of rows) {
      if (r.status === 'waiting') {
        lobbyIds.push(String(r.id));
      } else if (r.status === 'started' && r.match_id) {
        matchIds.push(String(r.match_id));
      }
    }
    return { lobbyIds, matchIds };
  }

  getPresence(userId: number): PresenceInfo {
    const entry = this.users.get(userId);
    if (!entry || entry.socketIds.size === 0) {
      return {
        status: 'offline',
        statusLabel: null,
        lobbyIds: [],
        matchIds: [],
      };
    }

    const { lobbyIds, matchIds } = this.queryActiveMemberships(userId);

    let status: PresenceState = 'online';
    if (matchIds.length > 0) {
      status = 'in_game';
    } else if (lobbyIds.length > 0) {
      status = 'in_lobby';
    }

    // Prefer a match-level status label if one is set for any active match, else user's custom label.
    let statusLabel = entry.customStatusLabel;
    if (matchIds.length > 0) {
      for (const mid of matchIds) {
        const label = this.matchStatusLabels.get(mid);
        if (label) {
          statusLabel = label;
          break;
        }
      }
    }

    return {
      status,
      statusLabel: statusLabel ?? null,
      lobbyIds,
      matchIds,
    };
  }

  getSnapshot(userIds: number[]): Record<number, PresenceInfo> {
    const out: Record<number, PresenceInfo> = {};
    for (const id of userIds) {
      out[id] = this.getPresence(id);
    }
    return out;
  }

  connect(userId: number, socketId: string): { presence: PresenceInfo; changed: boolean } {
    let entry = this.users.get(userId);
    if (!entry) {
      entry = {
        socketIds: new Set(),
        customStatusLabel: null,
        lastEmittedKey: '',
      };
      this.users.set(userId, entry);
    }
    entry.socketIds.add(socketId);
    const presence = this.getPresence(userId);
    const key = presenceEqualKey(presence);
    const changed = key !== entry.lastEmittedKey;
    entry.lastEmittedKey = key;
    if (changed) {
      this.onChangeListener?.(userId, presence);
    }
    return { presence, changed };
  }

  disconnect(userId: number, socketId: string): { presence: PresenceInfo; changed: boolean } {
    const entry = this.users.get(userId);
    if (!entry) {
      return {
        presence: { status: 'offline', statusLabel: null, lobbyIds: [], matchIds: [] },
        changed: false,
      };
    }
    entry.socketIds.delete(socketId);
    if (entry.socketIds.size === 0) {
      this.users.delete(userId);
      const offline: PresenceInfo = {
        status: 'offline',
        statusLabel: null,
        lobbyIds: [],
        matchIds: [],
      };
      this.onChangeListener?.(userId, offline);
      return { presence: offline, changed: true };
    }
    const presence = this.getPresence(userId);
    const key = presenceEqualKey(presence);
    const changed = key !== entry.lastEmittedKey;
    entry.lastEmittedKey = key;
    if (changed) {
      this.onChangeListener?.(userId, presence);
    }
    return { presence, changed };
  }

  setStatusLabel(userId: number, statusLabel: string | null): PresenceInfo {
    const entry = this.users.get(userId);
    if (!entry || entry.socketIds.size === 0) {
      return { status: 'offline', statusLabel: null, lobbyIds: [], matchIds: [] };
    }
    const cleaned = statusLabel == null ? null : String(statusLabel).trim().slice(0, 80) || null;
    entry.customStatusLabel = cleaned;
    return this.refreshUser(userId);
  }

  setMatchStatusLabel(matchId: string, statusLabel: string | null, memberUserIds: number[]): void {
    const cleaned = statusLabel == null ? null : String(statusLabel).trim().slice(0, 80) || null;
    if (cleaned) {
      this.matchStatusLabels.set(matchId, cleaned);
    } else {
      this.matchStatusLabels.delete(matchId);
    }
    this.refreshUsers(memberUserIds);
  }

  clearMatchStatusLabel(matchId: string, memberUserIds: number[]): void {
    this.matchStatusLabels.delete(matchId);
    this.refreshUsers(memberUserIds);
  }

  refreshUser(userId: number): PresenceInfo {
    const entry = this.users.get(userId);
    const presence = this.getPresence(userId);
    if (!entry) return presence;
    const key = presenceEqualKey(presence);
    if (key !== entry.lastEmittedKey) {
      entry.lastEmittedKey = key;
      this.onChangeListener?.(userId, presence);
    }
    return presence;
  }

  refreshUsers(userIds: Iterable<number>): void {
    const unique = new Set<number>();
    for (const id of userIds) {
      if (Number.isInteger(id) && id > 0) unique.add(id);
    }
    for (const id of unique) {
      this.refreshUser(id);
    }
  }
}
