import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { createMetaGame } from '../server/index.js';

const SECRET = 'super-secret-signing-key-for-tests-1234';

async function setup() {
  const db = new DatabaseSync(':memory:');
  const meta = createMetaGame({
    appId: 'friends-test',
    jwtSecret: SECRET,
    appBaseUrl: 'http://localhost:5173',
    db,
    quiet: true,
  });

  const mk = async (email: string, username: string) => {
    const { user } = await meta.users.findOrCreateByVerifiedEmail(email);
    return meta.users.chooseUsername(user.id, username).user;
  };

  return {
    meta,
    alice: await mk('alice@example.com', 'Alice'),
    bob: await mk('bob@example.com', 'Bob'),
    carol: await mk('carol@example.com', 'Carol'),
  };
}

describe('Friends, blocks & multi-lobby presence', () => {
  it('handles friend requests by username, accept, decline, remove, and mutual auto-accept', async () => {
    const { meta, alice, bob, carol } = await setup();

    // Send by username (case-insensitive)
    const req = meta.friends.requestByUsernameOrId(alice.id, { username: 'bob' });
    expect(req.status).toBe('pending');
    expect(req.otherUserId).toBe(bob.id);

    // Bob accepts
    const acc = meta.friends.accept(bob.id, req.friendshipId);
    expect(acc.status).toBe('accepted');
    expect(meta.friends.areFriends(alice.id, bob.id)).toBe(true);

    // Remove
    meta.friends.remove(alice.id, req.friendshipId);
    expect(meta.friends.areFriends(alice.id, bob.id)).toBe(false);

    // Mutual requests auto-accept
    meta.friends.requestByUsernameOrId(alice.id, { username: 'Carol' });
    const mutual = meta.friends.requestByUsernameOrId(carol.id, { username: 'Alice' });
    expect(mutual.status).toBe('accepted');
    expect(meta.friends.areFriends(alice.id, carol.id)).toBe(true);

    meta.close();
  });

  it('enforces blocks across friendships, friend requests, lobby invites, DMs, and search', async () => {
    const { meta, alice, bob } = await setup();

    // Become friends and invite bob to a lobby
    const req = meta.friends.requestByUsernameOrId(alice.id, { username: 'Bob' });
    meta.friends.accept(bob.id, req.friendshipId);
    const lobby = meta.lobbies.create(alice.id, { visibility: 'open' });
    await meta.lobbies.invite(lobby.id, alice.id, { username: 'Bob' });
    expect(meta.lobbies.listIncomingInvites(bob.id)).toHaveLength(1);

    // Alice blocks Bob -> friendship removed & pending invite cancelled
    const blk = meta.friends.setBlock(alice.id, bob.id, true);
    expect(blk.removedFriendshipId).toBe(req.friendshipId);
    expect(meta.friends.areFriends(alice.id, bob.id)).toBe(false);
    expect(meta.lobbies.listIncomingInvites(bob.id)).toHaveLength(0);
    expect(meta.friends.listBlocked(alice.id)).toHaveLength(1);

    // Friend requests blocked in both directions
    expect(() => meta.friends.requestByUsernameOrId(bob.id, { username: 'Alice' })).toThrow(/cannot send/i);
    expect(() => meta.friends.requestByUsernameOrId(alice.id, { username: 'Bob' })).toThrow(/cannot send/i);

    // Lobby invites & open lobby visibility blocked
    await expect(meta.lobbies.invite(lobby.id, alice.id, { userId: bob.id })).rejects.toThrow(/cannot invite/i);
    expect(meta.lobbies.listOpen(bob.id)).toHaveLength(0);

    // Search hides blocked users
    expect(meta.users.search(bob.id, 'Ali')).toHaveLength(0);

    // DMs blocked
    await expect(meta.chat.sendMessage(bob, `dm:${alice.id}:${bob.id}`, 'hi')).rejects.toThrow(/cannot message/i);

    // Unblock restores ability to search/request
    meta.friends.setBlock(alice.id, bob.id, false);
    expect(meta.users.search(bob.id, 'Ali')).toHaveLength(1);

    meta.close();
  });

  it('computes highest-priority multi-lobby presence (offline -> online -> in_lobby -> in_game -> in_lobby -> online)', async () => {
    const { meta, alice, bob } = await setup();

    expect(meta.presence.getPresence(alice.id)).toEqual({
      status: 'offline',
      statusLabel: null,
      lobbyIds: [],
      matchIds: [],
    });

    meta.presence.connect(alice.id, 'sock-1');
    expect(meta.presence.getPresence(alice.id).status).toBe('online');

    // Join 2 waiting lobbies
    const lob1 = meta.lobbies.create(alice.id, { visibility: 'open', minPlayers: 2 });
    const lob2 = meta.lobbies.create(alice.id, { visibility: 'open', minPlayers: 2 });
    const pLobby = meta.presence.getPresence(alice.id);
    expect(pLobby.status).toBe('in_lobby');
    expect(pLobby.lobbyIds).toHaveLength(2);
    expect(pLobby.matchIds).toEqual([]);

    // Start lob1 -> in_game takes priority over in_lobby, both arrays populated
    meta.lobbies.join(lob1.id, bob.id);
    meta.lobbies.setReady(lob1.id, bob.id, true);
    const started = await meta.lobbies.start(lob1.id, alice.id);

    const pGame = meta.presence.getPresence(alice.id);
    expect(pGame.status).toBe('in_game');
    expect(pGame.matchIds).toEqual([started.matchId]);
    expect(pGame.lobbyIds).toEqual([lob2.id]);

    // Match status label propagates to presence
    meta.lobbies.setMatchStatus(started.matchId, 'Round 3');
    expect(meta.presence.getPresence(alice.id).statusLabel).toBe('Round 3');

    // Finish match -> drops back to in_lobby (since lob2 is still waiting)
    meta.lobbies.finishByMatchId(started.matchId);
    const pBackToLobby = meta.presence.getPresence(alice.id);
    expect(pBackToLobby.status).toBe('in_lobby');
    expect(pBackToLobby.statusLabel).toBeNull();
    expect(pBackToLobby.matchIds).toEqual([]);

    // Cancel lob2 -> drops back to online
    meta.lobbies.cancel(lob2.id, alice.id);
    expect(meta.presence.getPresence(alice.id).status).toBe('online');

    // Disconnect -> offline
    meta.presence.disconnect(alice.id, 'sock-1');
    expect(meta.presence.getPresence(alice.id).status).toBe('offline');

    meta.close();
  });
});
