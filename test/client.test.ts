import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { MetaGameClient, type MetaClientEventMap } from '../client/index.js';
import type { DevAuthEmailEvent } from '../server/index.js';
import { startStandaloneServer, type RunningStandaloneServer } from '../standalone/server.js';

const SECRET = 'client-sdk-global-websocket-test-secret';

function waitFor<K extends keyof MetaClientEventMap>(
  client: MetaGameClient,
  event: K,
  predicate: (payload: MetaClientEventMap[K]) => boolean = () => true,
  timeoutMs = 5000,
): Promise<MetaClientEventMap[K]> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      off();
      reject(new Error(`Timed out waiting for "${event}"`));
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

describe('MetaGameClient SDK (using Node >= 22 built-in global WebSocket)', () => {
  let running: RunningStandaloneServer | null = null;
  const clients: MetaGameClient[] = [];

  afterEach(async () => {
    for (const c of clients) c.disconnect();
    clients.length = 0;
    if (running) {
      await running.close();
      running = null;
    }
  });

  it('runs sign-in, lobby create/join/start, chat send/receive, and auto-reconnect re-subscribing to channels & lobbies', async () => {
    // Confirm we are genuinely using Node's native global WebSocket (zero ws import in this test)
    expect(typeof globalThis.WebSocket).toBe('function');

    const sentEmails: DevAuthEmailEvent[] = [];
    const db = new DatabaseSync(':memory:');
    running = await startStandaloneServer({
      port: 0,
      host: '127.0.0.1',
      installSignalHandlers: false,
      appId: 'sdk-test',
      jwtSecret: SECRET,
      appBaseUrl: 'http://localhost:5173',
      db,
      devAuthLog: true,
      quiet: true,
      onDevAuthEmail: (ev) => sentEmails.push(ev),
    });

    const alice = new MetaGameClient({
      baseUrl: running.baseUrl,
      autoReconnect: true,
      reconnectBaseMs: 100,
      reconnectMaxMs: 300,
    });
    const bob = new MetaGameClient({
      baseUrl: running.baseUrl,
      autoReconnect: true,
      reconnectBaseMs: 100,
      reconnectMaxMs: 300,
    });
    clients.push(alice, bob);

    // 1. Sign-in flow (magic-link -> signup -> choose-username)
    await alice.auth.requestMagicLink('alice@sdk.test');
    const aVerify = await alice.auth.verifyMagicCode({ code: sentEmails[0]!.code!, email: 'alice@sdk.test' });
    expect(aVerify.tokenPurpose).toBe('signup');
    const aSession = await alice.auth.chooseUsername('SdkAlice');
    expect(aSession.tokenPurpose).toBe('access');

    await bob.auth.requestMagicLink('bob@sdk.test');
    await bob.auth.verifyMagicCode({ code: sentEmails[1]!.code!, email: 'bob@sdk.test' });
    const bSession = await bob.auth.chooseUsername('SdkBob');

    // Connect both using globalThis.WebSocket
    await alice.connect();
    await bob.connect();
    expect(alice.isConnected()).toBe(true);
    expect(bob.isConnected()).toBe(true);

    // 2. Global chat send/receive
    const bobGotGlobal = waitFor(bob, 'chat.message', (e) => e.message.channel === 'global');
    await alice.chat.send('global', 'hello from global WebSocket');
    expect((await bobGotGlobal).message.body).toBe('hello from global WebSocket');

    // 3. Create open lobby, subscribe to lobby + lobby chat on Bob (non-member observer -> then joins)
    const { lobby } = await alice.lobbies.create({ visibility: 'open', minPlayers: 2, maxPlayers: 4 });
    const lobbyChannel = `lobby:${lobby.id}`;

    // Bob subscribes to lobby & lobby chat BEFORE joining (as an open-lobby viewer), so after a socket drop
    // receiving updates proves auto-resubscription (not just member fan-out!).
    await bob.lobbies.subscribe(lobby.id);
    await bob.chat.subscribe(lobbyChannel);

    // 4. Server drops Bob's active WebSocket -> Bob must auto-reconnect & re-subscribe
    const bobReconnected = waitFor(bob, 'ws.open', (ev) => ev.reconnected === true, 5000);
    const droppedCount = running.meta.ws.disconnectUser(bSession.user.id);
    expect(droppedCount).toBe(1);
    await bobReconnected;
    expect(bob.isConnected()).toBe(true);

    // Give the re-subscribe frames a tiny tick to process on the server
    await new Promise((r) => setTimeout(r, 50));

    // Verify re-subscribed lobby updates arrive on Bob (still not a member!)
    const bobGotLobbyUpdate = waitFor(
      bob,
      'lobby.updated',
      (e) => e.lobby.id === lobby.id && e.lobby.settings.round === 2,
    );
    await alice.lobbies.updateSettings(lobby.id, { settings: { round: 2 } });
    expect((await bobGotLobbyUpdate).lobby.settings.round).toBe(2);

    // Verify re-subscribed lobby chat channel delivers Alice's message to Bob (still not a member!)
    const bobGotLobbyChat = waitFor(
      bob,
      'chat.message',
      (e) => e.message.channel === lobbyChannel && e.message.body === 'after reconnect',
    );
    await alice.chat.send(lobbyChannel, 'after reconnect');
    expect((await bobGotLobbyChat).message.body).toBe('after reconnect');

    // 5. Bob joins, readies up, Alice starts -> both receive lobby.started
    await bob.lobbies.join(lobby.id);
    await bob.lobbies.setReady(lobby.id, true);

    const aliceStartedP = waitFor(alice, 'lobby.started');
    const bobStartedP = waitFor(bob, 'lobby.started');
    const started = await alice.lobbies.start(lobby.id);

    const [aStarted, bStarted] = await Promise.all([aliceStartedP, bobStartedP]);
    expect(aStarted.matchId).toBe(started.matchId);
    expect(bStarted.matchId).toBe(started.matchId);
    expect(aStarted.seat).toBe(0);
    expect(bStarted.seat).toBe(1);
  });
});
