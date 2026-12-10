import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket as NodeWebSocket } from 'ws';
import { MetaGameClient, type WsServerEventMap } from '../client/index.js';
import { signAccessToken, type DevAuthEmailEvent } from '../server/index.js';
import { startStandaloneServer, type RunningStandaloneServer } from '../standalone/server.js';

const JWT_SECRET = 'integration-test-jwt-secret-key-98765';
const SERVICE_SECRET = 'integration-test-service-secret-54321';

function waitForEvent<K extends keyof WsServerEventMap>(
  client: MetaGameClient,
  event: K,
  predicate: (payload: WsServerEventMap[K]) => boolean = () => true,
  timeoutMs = 5000,
): Promise<WsServerEventMap[K]> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      off();
      reject(new Error(`Timed out waiting for WS event "${event}"`));
    }, timeoutMs);
    const off = client.on(event, (payload) => {
      if (predicate(payload)) {
        clearTimeout(timer);
        off();
        resolve(payload);
      }
    });
  });
}

describe('Standalone server full end-to-end integration', () => {
  let running: RunningStandaloneServer | null = null;
  let tmpDir: string | null = null;
  const openClients: MetaGameClient[] = [];

  afterEach(async () => {
    for (const c of openClients) {
      c.disconnect();
    }
    openClients.length = 0;
    if (running) {
      await running.close();
      running = null;
    }
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = null;
    }
  });

  function makeClient(baseUrl: string): MetaGameClient {
    const c = new MetaGameClient({
      baseUrl,
      WebSocketImpl: NodeWebSocket as unknown as typeof WebSocket,
      autoReconnect: false,
    });
    openClients.push(c);
    return c;
  }

  it('runs the full meta-game flow: magic-link -> username -> friends -> private lobby -> join by code -> reserved seat -> ready -> start -> lobby.started -> fresh match-token -> verify -> service finish -> presence online', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meta-game-int-'));
    const sentEmails: DevAuthEmailEvent[] = [];

    running = await startStandaloneServer({
      port: 0,
      host: '127.0.0.1',
      installSignalHandlers: false,
      appId: 'my-game',
      appName: 'My Game',
      jwtSecret: JWT_SECRET,
      serviceSecret: SERVICE_SECRET,
      appBaseUrl: 'http://localhost:5173',
      dataDir: tmpDir,
      devAuthLog: true,
      quiet: true,
      allowedOrigins: ['https://play.my-game.example'],
      onDevAuthEmail: (ev) => sentEmails.push(ev),
    });

    // Health + CORS preflight
    const health = await fetch(`${running.baseUrl}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true, appId: 'my-game' });

    const preflight = await fetch(`${running.baseUrl}/api/meta/lobbies/open`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://play.my-game.example' },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('https://play.my-game.example');

    const alice = makeClient(running.baseUrl);
    const bob = makeClient(running.baseUrl);

    // 1. Magic-link sign-in (DEV_AUTH_LOG) -> short-lived signup token -> choose username -> access token
    async function signInAndPickName(
      client: MetaGameClient,
      email: string,
      username: string,
      mode: 'token' | 'code',
    ) {
      const beforeCount = sentEmails.length;
      await client.auth.requestMagicLink(email);
      expect(sentEmails.length).toBe(beforeCount + 1);
      const sent = sentEmails[sentEmails.length - 1]!;
      expect(sent.code).toHaveLength(4);
      expect(sent.token).toBeTruthy();

      const verifyRes =
        mode === 'token'
          ? await client.auth.verifyMagicLink(sent.token!)
          : await client.auth.verifyMagicCode({ code: sent.code!, email });
      expect(verifyRes.tokenPurpose).toBe('signup');
      expect(verifyRes.needsUsername).toBe(true);

      // Signup token MUST be rejected on normal endpoints and WS
      await expect(client.friends.list()).rejects.toThrow(/expected access token/i);

      const chosen = await client.auth.chooseUsername(username);
      expect(chosen.tokenPurpose).toBe('access');
      expect(chosen.needsUsername).toBe(false);
      expect(chosen.user.username).toBe(username);
      return chosen.user;
    }

    const aliceUser = await signInAndPickName(alice, 'alice@example.com', 'Alice', 'token');
    const bobUser = await signInAndPickName(bob, 'bob@example.com', 'Bob', 'code');
    expect(aliceUser.isAdmin).toBe(true); // First user auto-admin (ADMIN_EMAILS unset)
    expect(bobUser.isAdmin).toBe(false);

    // Verify WS rejects token in URL query string
    const wsUrlWithToken = running.baseUrl.replace('http://', 'ws://') + `/api/meta/ws?token=${alice.getToken()}`;
    await expect(
      new Promise((resolve, reject) => {
        const badWs = new NodeWebSocket(wsUrlWithToken);
        badWs.once('open', () => {
          badWs.close();
          resolve('opened');
        });
        badWs.once('error', reject);
        badWs.once('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
      }),
    ).rejects.toThrow(/400/);

    // Connect both over WS (first-message JWT auth)
    const aliceAuth = await alice.connect();
    const bobAuth = await bob.connect();
    expect(aliceAuth.presence.status).toBe('online');
    expect(bobAuth.presence.status).toBe('online');

    // 2. Friend request by username + real-time WS delivery + accept
    const bobGotReq = waitForEvent(bob, 'friend.request');
    const fr = await alice.friends.requestByUsername('Bob');
    const reqEvent = await bobGotReq;
    expect(reqEvent.fromUsername).toBe('Alice');

    const aliceGotAccept = waitForEvent(alice, 'friend.accepted');
    await bob.friends.accept(fr.friendship.friendshipId);
    const accEvent = await aliceGotAccept;
    expect(accEvent.username).toBe('Bob');

    // 3. Create private lobby -> join by code -> add reserved seat -> ready -> start
    const { lobby: created } = await alice.lobbies.create({
      visibility: 'private',
      minPlayers: 3,
      maxPlayers: 4,
      settings: { variant: 'standard', turnLimitSec: 86400 },
    });
    expect(created.visibility).toBe('private');
    expect(created.code).toHaveLength(6);

    const { lobby: joinedLobby } = await bob.lobbies.joinByCode(created.code);
    expect(joinedLobby.id).toBe(created.id);
    expect(joinedLobby.seatsFilled).toBe(2);

    const { lobby: withBot } = await alice.lobbies.addReservedSeat(created.id, {
      label: 'BotPlayer',
      metadata: { engine: 'heuristic' },
    });
    expect(withBot.seatsFilled).toBe(3);

    // Cannot start before Bob is ready
    await expect(alice.lobbies.start(created.id)).rejects.toThrow(/ready/i);

    // Bob readies up
    await bob.lobbies.setReady(created.id, true);

    // Listen for per-player `lobby.started` WS events on BOTH clients
    const aliceStartedP = waitForEvent(alice, 'lobby.started');
    const bobStartedP = waitForEvent(bob, 'lobby.started');

    const startRes = await alice.lobbies.start(created.id);
    expect(startRes.matchId).toBeTruthy();

    const [aliceStarted, bobStarted] = await Promise.all([aliceStartedP, bobStartedP]);
    expect(aliceStarted.matchId).toBe(startRes.matchId);
    expect(bobStarted.matchId).toBe(startRes.matchId);
    expect(aliceStarted.seat).toBe(0);
    expect(bobStarted.seat).toBe(1);
    expect(aliceStarted.matchToken).not.toBe(bobStarted.matchToken);

    // 4. Fetch a fresh match token via REST (for async games) & verify claims
    const freshBob = await bob.lobbies.getMatchToken(created.id);
    const verifiedBobMatch = running.meta.verifyMatchToken(freshBob.matchToken);
    expect(verifiedBobMatch.purpose).toBe('match');
    expect(verifiedBobMatch.iss).toBe('my-game');
    expect(verifiedBobMatch.sub).toBe(String(bobUser.id));
    expect(verifiedBobMatch.seat).toBe(1);
    expect(verifiedBobMatch.match_id).toBe(startRes.matchId);
    expect(verifiedBobMatch.lobby_id).toBe(created.id);
    expect(verifiedBobMatch.host).toEqual({ id: String(aliceUser.id), username: 'Alice' });
    expect(verifiedBobMatch.players).toEqual([
      { id: String(aliceUser.id), username: 'Alice', seat: 0, kind: 'user' },
      { id: String(bobUser.id), username: 'Bob', seat: 1, kind: 'user' },
      { id: null, username: 'BotPlayer', seat: 2, kind: 'reserved', metadata: { engine: 'heuristic' } },
    ]);
    expect(verifiedBobMatch.settings).toEqual({ variant: 'standard', turnLimitSec: 86400 });

    // Both Alice & Bob should now be `in_game`
    const aliceFriends = await alice.friends.list();
    expect(aliceFriends.accepted[0]?.presence?.status).toBe('in_game');
    expect(aliceFriends.accepted[0]?.presence?.matchIds).toEqual([startRes.matchId]);

    // 5. Service-secret status label update -> live presence update
    const aliceSeesLabel = waitForEvent(
      alice,
      'presence.update',
      (p) => p.userId === bobUser.id && p.presence.statusLabel === 'Round 4',
    );
    const statusRes = await fetch(
      `${running.baseUrl}/api/meta/matches/${encodeURIComponent(startRes.matchId)}/status`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${SERVICE_SECRET}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ statusLabel: 'Round 4' }),
      },
    );
    expect(statusRes.status).toBe(200);
    await aliceSeesLabel;

    // 6. Service-secret finish -> lobby finished & presence returns to `online`
    const aliceSeesOnline = waitForEvent(
      alice,
      'presence.update',
      (p) => p.userId === bobUser.id && p.presence.status === 'online',
    );
    const bobSeesFinished = waitForEvent(bob, 'lobby.finished');

    // Wrong service secret rejected
    const badFinish = await fetch(
      `${running.baseUrl}/api/meta/matches/${encodeURIComponent(startRes.matchId)}/finish`,
      {
        method: 'POST',
        headers: { Authorization: 'Bearer wrong-secret' },
      },
    );
    expect(badFinish.status).toBe(401);

    const finishRes = await fetch(
      `${running.baseUrl}/api/meta/matches/${encodeURIComponent(startRes.matchId)}/finish`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${SERVICE_SECRET}` },
      },
    );
    expect(finishRes.status).toBe(200);

    const [presAfter, finEvent] = await Promise.all([aliceSeesOnline, bobSeesFinished]);
    expect(finEvent.matchId).toBe(startRes.matchId);
    expect(presAfter.presence.status).toBe('online');
    expect(presAfter.presence.matchIds).toEqual([]);
    expect(presAfter.presence.statusLabel).toBeNull();
  });

  it('enforces wrong-iss token rejection, 5-wrong-guess lockout, chat pagination & DM unread, and blocks over HTTP + WS', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meta-game-sec-'));
    const sentEmails: DevAuthEmailEvent[] = [];

    running = await startStandaloneServer({
      port: 0,
      host: '127.0.0.1',
      installSignalHandlers: false,
      appId: 'game-one',
      jwtSecret: JWT_SECRET,
      serviceSecret: SERVICE_SECRET,
      appBaseUrl: 'http://localhost:5173',
      dataDir: tmpDir,
      devAuthLog: true,
      quiet: true,
      magicCodeMaxAttempts: 5,
      magicVerifyMaxPerIp: 50,
      chatRateLimit: 10,
      onDevAuthEmail: (ev) => sentEmails.push(ev),
    });

    const alice = makeClient(running.baseUrl);
    const bob = makeClient(running.baseUrl);

    // 5-wrong-guess lockout over HTTP
    await alice.auth.requestMagicLink('alice@example.com');
    const realCode = sentEmails[0]!.code!;
    const badCode = realCode === 'AAAA' ? 'BBBB' : 'AAAA';
    for (let i = 0; i < 4; i += 1) {
      await expect(alice.auth.verifyMagicCode({ code: badCode, email: 'alice@example.com' })).rejects.toMatchObject({
        status: 400,
        code: 'INVALID_CODE',
      });
    }
    await expect(alice.auth.verifyMagicCode({ code: badCode, email: 'alice@example.com' })).rejects.toMatchObject({
      status: 400,
      code: 'CODE_LOCKED',
    });
    // Real code is now locked too
    await expect(alice.auth.verifyMagicCode({ code: realCode, email: 'alice@example.com' })).rejects.toMatchObject({
      status: 400,
      code: 'CODE_LOCKED',
    });

    // Fresh code works
    await alice.auth.requestMagicLink('alice@example.com');
    const freshCode = sentEmails[1]!.code!;
    await alice.auth.verifyMagicCode({ code: freshCode, email: 'alice@example.com' });
    const aliceUser = (await alice.auth.chooseUsername('Alice')).user;

    await bob.auth.requestMagicLink('bob@example.com');
    await bob.auth.verifyMagicCode({ code: sentEmails[2]!.code!, email: 'bob@example.com' });
    const bobUser = (await bob.auth.chooseUsername('Bob')).user;

    // Wrong `iss` token with the EXACT SAME JWT_SECRET is rejected on HTTP and WS
    const foreignToken = signAccessToken(
      { userId: aliceUser.id, username: 'Alice', email: 'alice@example.com', isAdmin: false },
      { secret: JWT_SECRET, issuer: 'other-game', ttlSeconds: 3600 },
    ).token;
    const foreignClient = makeClient(running.baseUrl);
    foreignClient.setToken(foreignToken);
    await expect(foreignClient.friends.list()).rejects.toMatchObject({
      status: 401,
      code: 'INVALID_ISSUER',
    });
    await expect(foreignClient.connect()).rejects.toMatchObject({
      code: 'INVALID_ISSUER',
    });

    // Live DM over WS + unread counts + read receipt + cursor pagination
    await alice.connect();
    await bob.connect();

    const dmChannel = `dm:${Math.min(aliceUser.id, bobUser.id)}:${Math.max(aliceUser.id, bobUser.id)}`;
    const bobGotDm = waitForEvent(bob, 'chat.message', (e) => e.message.channel === dmChannel);
    const m1 = await alice.chat.send(dmChannel, 'first dm');
    const dmEvent = await bobGotDm;
    expect(dmEvent.message.id).toBe(m1.id);

    const m2 = await alice.chat.send(dmChannel, 'second dm');
    const m3 = await alice.chat.send(dmChannel, 'third dm');

    const convos1 = await bob.chat.listDms();
    expect(convos1.conversations[0]?.unreadCount).toBe(3);

    // Cursor pagination over REST
    const p1 = await bob.chat.history(dmChannel, { limit: 2 });
    expect(p1.messages.map((m) => m.id)).toEqual([m2.id, m3.id]);
    expect(p1.hasMore).toBe(true);
    const p2 = await bob.chat.history(dmChannel, { beforeId: p1.nextCursor!, limit: 2 });
    expect(p2.messages.map((m) => m.id)).toEqual([m1.id]);
    expect(p2.hasMore).toBe(false);

    // Mark DM read + live read receipt
    const aliceGotRead = waitForEvent(alice, 'chat.read');
    await bob.chat.markDmRead(aliceUser.id, m3.id);
    const readEv = await aliceGotRead;
    expect(readEv.lastReadMessageId).toBe(m3.id);

    const convos2 = await bob.chat.listDms();
    expect(convos2.conversations[0]?.unreadCount).toBe(0);

    // Block enforcement over HTTP + WS
    await bob.blocks.block(aliceUser.id);
    await expect(alice.chat.send(dmChannel, 'blocked msg')).rejects.toMatchObject({ code: 'BLOCKED' });
    await expect(alice.friends.requestByUsername('Bob')).rejects.toMatchObject({ status: 403, code: 'BLOCKED' });
  });
});
