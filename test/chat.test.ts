import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { createMetaGame, dmChannelKey, gameChannelKey, lobbyChannelKey } from '../server/index.js';

const SECRET = 'super-secret-signing-key-for-tests-1234';

async function setup(overrides: Partial<Parameters<typeof createMetaGame>[0]> = {}) {
  const db = new DatabaseSync(':memory:');
  const meta = createMetaGame({
    appId: 'chat-test',
    jwtSecret: SECRET,
    appBaseUrl: 'http://localhost:5173',
    db,
    quiet: true,
    ...overrides,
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

describe('Unified chat', () => {
  it('supports global, lobby:<id>, game:<id>, and canonical dm:<userA>:<userB> channels with ID-cursor pagination', async () => {
    const { meta, alice, bob, carol } = await setup({ chatRateLimit: 50 });

    // Global messages + cursor pagination
    for (let i = 1; i <= 7; i += 1) {
      await meta.chat.sendMessage(alice, 'global', `msg-${i}`);
    }
    const page1 = await meta.chat.getHistory(bob, 'global', { limit: 3 });
    expect(page1.messages.map((m) => m.body)).toEqual(['msg-5', 'msg-6', 'msg-7']);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBe(page1.messages[0]!.id);

    const page2 = await meta.chat.getHistory(bob, 'global', { beforeId: page1.nextCursor, limit: 3 });
    expect(page2.messages.map((m) => m.body)).toEqual(['msg-2', 'msg-3', 'msg-4']);
    expect(page2.hasMore).toBe(true);

    const page3 = await meta.chat.getHistory(bob, 'global', { beforeId: page2.nextCursor, limit: 3 });
    expect(page3.messages.map((m) => m.body)).toEqual(['msg-1']);
    expect(page3.hasMore).toBe(false);
    expect(page3.nextCursor).toBeNull();

    // Lobby chat & Game chat access controls
    const lob = meta.lobbies.create(alice.id, { visibility: 'private', minPlayers: 2 });
    meta.lobbies.joinByCode(lob.code, bob.id);
    const lobCh = lobbyChannelKey(lob.id);

    await meta.chat.sendMessage(alice, lobCh, 'glhf');
    await expect(meta.chat.getHistory(carol, lobCh)).rejects.toThrow(/restricted/i);
    await expect(meta.chat.sendMessage(carol, lobCh, 'intruder')).rejects.toThrow(/only lobby members/i);

    meta.lobbies.setReady(lob.id, bob.id, true);
    const started = await meta.lobbies.start(lob.id, alice.id);
    const gameCh = gameChannelKey(started.matchId);
    await meta.chat.sendMessage(bob, gameCh, 'your move');
    expect((await meta.chat.getHistory(alice, gameCh)).messages).toHaveLength(1);
    await expect(meta.chat.getHistory(carol, gameCh)).rejects.toThrow(/only match participants/i);

    meta.close();
  });

  it('tracks DM unread counts, read receipts, rate limits, length caps, and block filtering', async () => {
    const { meta, alice, bob } = await setup({ chatMaxLength: 20, chatRateLimit: 4, chatRateWindowMs: 60_000 });
    const dmCh = dmChannelKey(bob.id, alice.id);
    expect(dmCh).toBe(`dm:${Math.min(alice.id, bob.id)}:${Math.max(alice.id, bob.id)}`);

    // Length cap & empty rejection
    await expect(meta.chat.sendMessage(alice, dmCh, '   ')).rejects.toThrow(/empty/i);
    await expect(meta.chat.sendMessage(alice, dmCh, 'x'.repeat(21))).rejects.toThrow(/maximum length/i);

    // Send 3 DMs from Alice to Bob
    const m1 = await meta.chat.sendMessage(alice, dmCh, 'one');
    const m2 = await meta.chat.sendMessage(alice, dmCh, 'two');
    const m3 = await meta.chat.sendMessage(alice, dmCh, 'three');

    // Bob sees 3 unread
    let bobConvos = meta.chat.listDmConversations(bob.id);
    expect(bobConvos).toHaveLength(1);
    expect(bobConvos[0]?.unreadCount).toBe(3);

    // Mark read up to m2 -> 1 unread left
    meta.chat.markDmRead(bob.id, alice.id, m2.id);
    bobConvos = meta.chat.listDmConversations(bob.id);
    expect(bobConvos[0]?.unreadCount).toBe(1);
    expect(bobConvos[0]?.lastReadMessageId).toBe(m2.id);

    // Mark read latest -> 0 unread
    meta.chat.markDmRead(bob.id, alice.id);
    bobConvos = meta.chat.listDmConversations(bob.id);
    expect(bobConvos[0]?.unreadCount).toBe(0);
    expect(bobConvos[0]?.lastReadMessageId).toBe(m3.id);

    // Rate limit (4 allowed; 5th rejected)
    await meta.chat.sendMessage(alice, 'global', 'fourth');
    await expect(meta.chat.sendMessage(alice, 'global', 'fifth')).rejects.toThrow(/too many messages/i);

    // Block hides Alice's global messages from Bob
    meta.friends.setBlock(bob.id, alice.id, true);
    const filtered = await meta.chat.getHistory(bob, 'global');
    expect(filtered.messages).toHaveLength(0);

    // Admin soft-delete (alice is first user -> admin)
    meta.chat.softDeleteMessage(m1.id);
    meta.friends.setBlock(bob.id, alice.id, false);
    const afterDelete = await meta.chat.getHistory(bob, dmCh);
    expect(afterDelete.messages.map((m) => m.id)).toEqual([m2.id, m3.id]);

    meta.close();
  });
});
