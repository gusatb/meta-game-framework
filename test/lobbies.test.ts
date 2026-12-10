import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { createMetaGame } from '../server/index.js';
import { formatJoinHash, parseJoinHash } from '../client/index.js';

const SECRET = 'super-secret-signing-key-for-tests-1234';

async function setup(overrides: Partial<Parameters<typeof createMetaGame>[0]> = {}) {
  const db = new DatabaseSync(':memory:');
  const meta = createMetaGame({
    appId: 'lobby-test',
    jwtSecret: SECRET,
    appBaseUrl: 'http://localhost:5173',
    db,
    devAuthLog: true,
    quiet: true,
    ...overrides,
  });

  const makeUser = async (email: string, username: string) => {
    const { user } = await meta.users.findOrCreateByVerifiedEmail(email);
    const session = meta.users.chooseUsername(user.id, username);
    return session.user;
  };

  const alice = await makeUser('alice@example.com', 'alice');
  const bob = await makeUser('bob@example.com', 'bob');
  const carol = await makeUser('carol@example.com', 'carol');
  return { meta, alice, bob, carol };
}

describe('Lobbies, reserved seats, hooks & match tokens', () => {
  it('formats and parses #join/<CODE> hashes', () => {
    expect(formatJoinHash('ab3k7p')).toBe('#join/AB3K7P');
    expect(formatJoinHash('ab3k7p', 'https://game.example.com/')).toBe('https://game.example.com/#join/AB3K7P');
    expect(parseJoinHash('#join/ab3k7p')).toBe('AB3K7P');
    expect(parseJoinHash('#other/123')).toBeNull();
  });

  it('supports reserved seats, opaque settings validation, canStart, onMatchStart, and per-player match tokens', async () => {
    const onMatchStart = vi.fn(async (lobby) => ({
      matchId: `custom_${lobby.id}`,
      metadata: { seeded: true },
    }));
    const validateSettings = vi.fn((s: Record<string, unknown>) => {
      if (s.ranked !== undefined && typeof s.ranked !== 'boolean') {
        throw new Error('ranked must be boolean');
      }
      return {
        ranked: s.ranked ?? true,
        map: s.map ?? 'classic',
        ...(s.blockedByHook ? { blockedByHook: true } : {}),
      };
    });
    const canStart = vi.fn((lobby) => {
      if (lobby.settings.blockedByHook) return { ok: false, error: 'Blocked by game hook' };
      return true;
    });

    const { meta, alice, bob } = await setup({ onMatchStart, validateSettings, canStart });

    // Invalid settings rejected
    expect(() => meta.lobbies.create(alice.id, { settings: { ranked: 'nope' } })).toThrow(/ranked must be boolean/);

    // Create private lobby
    const created = meta.lobbies.create(alice.id, {
      visibility: 'private',
      minPlayers: 3,
      maxPlayers: 4,
      settings: { ranked: false, map: 'forest' },
    });
    expect(created.visibility).toBe('private');
    expect(created.settings).toEqual({ ranked: false, map: 'forest' });
    expect(created.seatsFilled).toBe(1);

    // Direct join rejected on private lobby; joinByCode works
    expect(() => meta.lobbies.join(created.id, bob.id)).toThrow(/private/i);
    const joined = meta.lobbies.joinByCode(created.code, bob.id);
    expect(joined.alreadySeated).toBe(false);
    expect(joined.lobby.seatsFilled).toBe(2);

    // Cannot start below minPlayers (2 < 3)
    meta.lobbies.setReady(created.id, bob.id, true);
    await expect(meta.lobbies.start(created.id, alice.id)).rejects.toThrow(/at least 3/i);

    // Host adds a reserved seat (e.g. bot) — counts toward minPlayers & maxPlayers
    const withBot = meta.lobbies.addReservedSeat(created.id, alice.id, {
      label: 'ValueBot',
      metadata: { engine: 'v2' },
    });
    expect(withBot.seatsFilled).toBe(3);
    expect(withBot.seats[2]).toMatchObject({
      kind: 'reserved',
      userId: null,
      label: 'ValueBot',
      metadata: { engine: 'v2' },
      isReady: true,
    });

    // canStart gate rejects start with custom error
    meta.lobbies.updateSettings(created.id, alice.id, { settings: { ranked: false, map: 'forest', blockedByHook: true } });
    await expect(meta.lobbies.start(created.id, alice.id)).rejects.toThrow(/Blocked by game hook/);

    // Clearing blockedByHook allows start
    meta.lobbies.updateSettings(created.id, alice.id, { settings: { ranked: false, map: 'forest' } });
    const started = await meta.lobbies.start(created.id, alice.id);
    expect(onMatchStart).toHaveBeenCalledTimes(1);
    expect(started.matchId).toBe(`custom_${created.id}`);
    expect(started.lobby.status).toBe('started');

    // Per-player match tokens for Alice (seat 0) and Bob (seat 1)
    const aliceToken = started.tokensByUserId.get(alice.id)!;
    const bobToken = started.tokensByUserId.get(bob.id)!;
    expect(aliceToken.seat).toBe(0);
    expect(bobToken.seat).toBe(1);

    const aliceClaims = meta.verifyMatchToken(aliceToken.matchToken);
    expect(aliceClaims.sub).toBe(String(alice.id));
    expect(aliceClaims.host).toEqual({ id: String(alice.id), username: 'alice' });
    expect(aliceClaims.seat).toBe(0);
    expect(aliceClaims.match_id).toBe(started.matchId);
    expect(aliceClaims.players).toHaveLength(3);
    expect(aliceClaims.players[0]?.id).toBe(String(alice.id));
    expect(aliceClaims.players[1]?.id).toBe(String(bob.id));
    expect(aliceClaims.players[2]).toEqual({
      id: null,
      username: 'ValueBot',
      seat: 2,
      kind: 'reserved',
      metadata: { engine: 'v2' },
    });

    // Fresh match token fetch for async games
    const freshBob = meta.lobbies.getMatchToken(created.id, bob.id);
    expect(meta.verifyMatchToken(freshBob.matchToken).sub).toBe(String(bob.id));

    // Finish match
    const fin = meta.lobbies.finishByMatchId(started.matchId);
    expect(fin.alreadyFinished).toBe(false);
    expect(meta.lobbies.getById(created.id)?.status).toBe('finished');

    // Cannot mint match token after finished
    expect(() => meta.lobbies.getMatchToken(created.id, bob.id)).toThrow(/started lobbies/i);

    meta.close();
  });

  it('supports host kick, host transfer, leave auto-transfer/cancel, and multiple concurrent lobbies', async () => {
    const { meta, alice, bob, carol } = await setup();

    const lob1 = meta.lobbies.create(alice.id, { visibility: 'open', maxPlayers: 4 });
    const lob2 = meta.lobbies.create(alice.id, { visibility: 'open', maxPlayers: 4 });

    meta.lobbies.join(lob1.id, bob.id);
    meta.lobbies.join(lob1.id, carol.id);
    meta.lobbies.join(lob2.id, bob.id);

    // Multiple lobbies at once
    expect(meta.lobbies.listMine(bob.id)).toHaveLength(2);

    // Kick carol
    const afterKick = meta.lobbies.kick(lob1.id, alice.id, carol.id);
    expect(afterKick.seatsFilled).toBe(2);

    // Transfer host to bob
    const afterTransfer = meta.lobbies.transferHost(lob1.id, alice.id, bob.id);
    expect(afterTransfer.hostUserId).toBe(bob.id);

    // Bob leaves -> auto-transfers host back to alice
    const afterLeave = meta.lobbies.leave(lob1.id, bob.id);
    expect(afterLeave.cancelled).toBe(false);
    expect(afterLeave.lobby?.hostUserId).toBe(alice.id);

    // Alice leaves -> lobby auto-cancelled
    const emptyLeave = meta.lobbies.leave(lob1.id, alice.id);
    expect(emptyLeave.cancelled).toBe(true);
    expect(meta.lobbies.getById(lob1.id)?.status).toBe('cancelled');

    meta.close();
  });

  it('enforces max_players counting reserved seats for both human joins and additional reserved seats', async () => {
    const { meta, alice, bob, carol } = await setup();

    const lob = meta.lobbies.create(alice.id, { visibility: 'open', minPlayers: 2, maxPlayers: 3 });
    meta.lobbies.addReservedSeat(lob.id, alice.id, { label: 'Bot 1' });
    meta.lobbies.join(lob.id, bob.id);

    // 3/3 seats filled (host + 1 reserved + bob) -> carol cannot join, host cannot add another bot
    expect(() => meta.lobbies.join(lob.id, carol.id)).toThrow(/full/i);
    expect(() => meta.lobbies.addReservedSeat(lob.id, alice.id, { label: 'Bot 2' })).toThrow(/no empty seats/i);

    // Removing the reserved seat frees a chair so carol can join
    meta.lobbies.removeReservedSeat(lob.id, alice.id, 1);
    const joined = meta.lobbies.join(lob.id, carol.id);
    expect(joined.lobby.seatsFilled).toBe(3);

    meta.close();
  });

  it('rejects non-host attempts at kick, transfer, start, cancel, settings, and reserved-seat changes with 403', async () => {
    const { meta, alice, bob, carol } = await setup();

    const lob = meta.lobbies.create(alice.id, { visibility: 'open', minPlayers: 2, maxPlayers: 4 });
    meta.lobbies.join(lob.id, bob.id);
    meta.lobbies.addReservedSeat(lob.id, alice.id, { label: 'Bot 1' });
    meta.lobbies.setReady(lob.id, bob.id, true);

    expect(() => meta.lobbies.kick(lob.id, bob.id, alice.id)).toThrow(/only the host/i);
    expect(() => meta.lobbies.transferHost(lob.id, bob.id, bob.id)).toThrow(/already the host|only the host/i);
    expect(() => meta.lobbies.transferHost(lob.id, bob.id, carol.id)).toThrow(/only the host/i);
    await expect(meta.lobbies.start(lob.id, bob.id)).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    expect(() => meta.lobbies.cancel(lob.id, bob.id)).toThrow(/only the host/i);
    expect(() => meta.lobbies.updateSettings(lob.id, bob.id, { settings: { x: 1 } })).toThrow(/only the host/i);
    expect(() => meta.lobbies.addReservedSeat(lob.id, bob.id, { label: 'SneakyBot' })).toThrow(/only the host/i);
    expect(() => meta.lobbies.updateReservedSeat(lob.id, bob.id, 2, { label: 'Edited' })).toThrow(/only the host/i);
    expect(() => meta.lobbies.removeReservedSeat(lob.id, bob.id, 2)).toThrow(/only the host/i);

    meta.close();
  });
});
