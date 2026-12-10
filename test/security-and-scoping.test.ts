import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket as NodeWebSocket } from 'ws';
import { MetaGameClient } from '../client/index.js';
import { createMetaGame, type MetaGameInstance } from '../server/index.js';
import { startStandaloneServer, type RunningStandaloneServer } from '../standalone/server.js';

const SECRET = 'security-and-scoping-test-secret-12345';

describe('Security limits, unblock endpoint, non-host HTTP 403s & embedded /health scoping', () => {
  let running: RunningStandaloneServer | null = null;
  let embeddedMeta: MetaGameInstance | null = null;
  let embeddedServer: http.Server | null = null;

  afterEach(async () => {
    if (running) {
      await running.close();
      running = null;
    }
    if (embeddedMeta) {
      embeddedMeta.close();
      embeddedMeta = null;
    }
    if (embeddedServer) {
      await new Promise<void>((resolve) => embeddedServer!.close(() => resolve()));
      embeddedServer = null;
    }
  });

  async function bootStandalone(overrides: Partial<Parameters<typeof startStandaloneServer>[0]> = {}) {
    const db = new DatabaseSync(':memory:');
    running = await startStandaloneServer({
      port: 0,
      host: '127.0.0.1',
      installSignalHandlers: false,
      appId: 'sec-test',
      jwtSecret: SECRET,
      appBaseUrl: 'http://localhost:5173',
      db,
      devAuthLog: true,
      quiet: true,
      ...overrides,
    });
    return running;
  }

  async function createAuthedUser(meta: MetaGameInstance, email: string, username: string) {
    const { user } = await meta.users.findOrCreateByVerifiedEmail(email);
    const session = meta.users.chooseUsername(user.id, username);
    return { user: session.user, token: session.token };
  }

  it('supports POST /users/:id/unblock via HTTP and MetaGameClient.blocks.unblock()', async () => {
    const srv = await bootStandalone();
    const alice = await createAuthedUser(srv.meta, 'alice@example.com', 'Alice');
    const bob = await createAuthedUser(srv.meta, 'bob@example.com', 'Bob');

    const aliceClient = new MetaGameClient({ baseUrl: srv.baseUrl, token: alice.token });
    const bobClient = new MetaGameClient({ baseUrl: srv.baseUrl, token: bob.token });

    // Block Bob
    await aliceClient.blocks.block(bob.user.id);
    expect((await aliceClient.blocks.list()).blocked).toHaveLength(1);
    await expect(bobClient.friends.requestByUsername('Alice')).rejects.toMatchObject({
      status: 403,
      code: 'BLOCKED',
    });

    // Unblock via POST /api/meta/users/:id/unblock
    const unblocked = await aliceClient.blocks.unblock(bob.user.id);
    expect(unblocked).toEqual({ ok: true, blocked: false });
    expect((await aliceClient.blocks.list()).blocked).toHaveLength(0);

    // Friend request succeeds after unblock
    const req = await bobClient.friends.requestByUsername('Alice');
    expect(req.friendship.status).toBe('pending');
  });

  it('returns HTTP 403 for all non-host lobby control endpoints', async () => {
    const srv = await bootStandalone();
    const alice = await createAuthedUser(srv.meta, 'alice@example.com', 'Alice');
    const bob = await createAuthedUser(srv.meta, 'bob@example.com', 'Bob');
    const carol = await createAuthedUser(srv.meta, 'carol@example.com', 'Carol');

    const aliceClient = new MetaGameClient({ baseUrl: srv.baseUrl, token: alice.token });
    const bobClient = new MetaGameClient({ baseUrl: srv.baseUrl, token: bob.token });

    const { lobby } = await aliceClient.lobbies.create({ visibility: 'open', minPlayers: 2, maxPlayers: 4 });
    await bobClient.lobbies.join(lobby.id);
    await aliceClient.lobbies.addReservedSeat(lobby.id, { label: 'Bot A' });
    await bobClient.lobbies.setReady(lobby.id, true);

    await expect(bobClient.lobbies.kick(lobby.id, alice.user.id)).rejects.toMatchObject({ status: 403 });
    await expect(bobClient.lobbies.transferHost(lobby.id, carol.user.id)).rejects.toMatchObject({ status: 403 });
    await expect(bobClient.lobbies.start(lobby.id)).rejects.toMatchObject({ status: 403 });
    await expect(bobClient.lobbies.cancel(lobby.id)).rejects.toMatchObject({ status: 403 });
    await expect(bobClient.lobbies.updateSettings(lobby.id, { settings: { a: 1 } })).rejects.toMatchObject({ status: 403 });
    await expect(bobClient.lobbies.addReservedSeat(lobby.id, { label: 'Bot B' })).rejects.toMatchObject({ status: 403 });
    await expect(bobClient.lobbies.updateReservedSeat(lobby.id, 2, { label: 'Hack' })).rejects.toMatchObject({ status: 403 });
    await expect(bobClient.lobbies.removeReservedSeat(lobby.id, 2)).rejects.toMatchObject({ status: 403 });
  });

  it('rejects oversized HTTP JSON bodies with 413 and oversized WS frames with close code 1009', async () => {
    const srv = await bootStandalone({ httpMaxBodyBytes: 4096, wsMaxPayloadBytes: 4096 });
    const alice = await createAuthedUser(srv.meta, 'alice@example.com', 'Alice');

    // Oversized HTTP JSON body (>4 KB) -> HTTP 413
    const hugeBody = JSON.stringify({ settings: { blob: 'x'.repeat(10_000) } });
    const res = await fetch(`${srv.baseUrl}/api/meta/lobbies`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${alice.token}`,
        'Content-Type': 'application/json',
      },
      body: hugeBody,
    });
    expect(res.status).toBe(413);
    const json = (await res.json()) as { code: string };
    expect(json.code).toBe('PAYLOAD_TOO_LARGE');

    // Oversized WS payload (>4 KB) -> WS closes with 1009 (Message Too Big)
    const wsUrl = srv.baseUrl.replace('http://', 'ws://') + '/api/meta/ws';
    const closeCode = await new Promise<number>((resolve, reject) => {
      const ws = new NodeWebSocket(wsUrl);
      ws.once('error', () => {
        // ws may emit error before close on 1009; wait for close
      });
      ws.once('open', () => {
        ws.send(JSON.stringify({ type: 'auth', token: alice.token }));
      });
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString('utf8')) as { type: string };
        if (msg.type === 'auth.ok') {
          ws.send(JSON.stringify({ type: 'chat.send', channel: 'global', body: 'y'.repeat(10_000) }));
        }
      });
      ws.once('close', (code) => resolve(code));
      setTimeout(() => reject(new Error('Timed out waiting for oversized WS close')), 3000);
    });
    expect(closeCode).toBe(1009);
  });

  it('closes a WS connection that never sends auth after wsAuthTimeoutMs with 4001', async () => {
    const srv = await bootStandalone({ wsAuthTimeoutMs: 120 });
    const wsUrl = srv.baseUrl.replace('http://', 'ws://') + '/api/meta/ws';

    const result = await new Promise<{ frames: Array<Record<string, unknown>>; closeCode: number }>(
      (resolve, reject) => {
        const frames: Array<Record<string, unknown>> = [];
        const ws = new NodeWebSocket(wsUrl);
        ws.on('message', (data) => {
          frames.push(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
        });
        ws.once('close', (code) => resolve({ frames, closeCode: code }));
        ws.once('error', reject);
        setTimeout(() => reject(new Error('Timed out waiting for auth timeout close')), 3000);
      },
    );

    expect(result.closeCode).toBe(4001);
    expect(result.frames.some((f) => f.type === 'auth.error' && f.code === 'AUTH_TIMEOUT')).toBe(true);
  });

  it('in embedded mode, only claims paths under basePath so host /health is never shadowed, and supports meta.emitToUser()', async () => {
    const db = new DatabaseSync(':memory:');
    embeddedMeta = createMetaGame({
      appId: 'embedded-game',
      jwtSecret: SECRET,
      appBaseUrl: 'http://localhost:5173',
      db,
      quiet: true,
    });

    embeddedServer = http.createServer(async (req, res) => {
      if (await embeddedMeta!.handler(req, res)) return;

      if (req.method === 'GET' && req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, source: 'host-game' }));
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Host 404' }));
    });
    embeddedMeta.attachWebSocket(embeddedServer);

    await new Promise<void>((resolve) => embeddedServer!.listen(0, '127.0.0.1', resolve));
    const addr = embeddedServer.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // Bare /health MUST reach the host server
    const hostHealth = await fetch(`${baseUrl}/health`);
    expect(hostHealth.status).toBe(200);
    expect(await hostHealth.json()).toEqual({ ok: true, source: 'host-game' });

    // /api/meta/health MUST be served by the framework
    const metaHealth = await fetch(`${baseUrl}/api/meta/health`);
    expect(metaHealth.status).toBe(200);
    expect(await metaHealth.json()).toEqual({ ok: true, appId: 'embedded-game' });

    // meta.emitToUser() pushes custom events over the framework WS
    const alice = await createAuthedUser(embeddedMeta, 'alice@example.com', 'Alice');
    const client = new MetaGameClient({ baseUrl, token: alice.token, autoReconnect: false });
    await client.connect();

    const received = new Promise<{ event: string; payload: unknown }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for custom event')), 3000);
      client.on('custom', (ev) => {
        clearTimeout(timer);
        resolve(ev);
      });
    });

    embeddedMeta.emitToUser(alice.user.id, 'turn_ping', { matchId: 'm_42' });
    expect(await received).toMatchObject({
      type: 'custom',
      event: 'turn_ping',
      payload: { matchId: 'm_42' },
    });
    client.disconnect();
  });

  it('OriginChecker supports exact, subdomain wildcard, and prefix-scoped host wildcards', async () => {
    const { OriginChecker } = await import('../server/http/cors.js');
    const checker = new OriginChecker([
      'https://game.example.com',
      'https://mygame-*.vercel.app',
      'https://*.trusted.example',
    ]);

    expect(checker.isAllowed('https://game.example.com')).toBe(true);
    expect(checker.isAllowed('http://localhost:5173')).toBe(true);
    expect(checker.isAllowed('https://mygame-git-pr-42.vercel.app')).toBe(true);
    expect(checker.isAllowed('https://foo.trusted.example')).toBe(true);

    expect(checker.isAllowed('https://other-app.vercel.app')).toBe(false);
    expect(checker.isAllowed('http://mygame-git-pr-42.vercel.app')).toBe(false);
    expect(checker.isAllowed('https://mygame-a/evil.vercel.app')).toBe(false);
    expect(checker.isAllowed('https://evil.example')).toBe(false);

    // allowLocalhost: false rejects localhost and 127.0.0.1
    const prodChecker = new OriginChecker(['https://game.example.com'], { allowLocalhost: false });
    expect(prodChecker.isAllowed('https://game.example.com')).toBe(true);
    expect(prodChecker.isAllowed('http://localhost:5173')).toBe(false);
    expect(prodChecker.isAllowed('http://127.0.0.1:5173')).toBe(false);
  });

  it('rejects code-only HTTP verify, accepts single-use link token verify, and omits Access-Control-Allow-Credentials', async () => {
    const sent: Array<{ code?: string; token?: string; url?: string }> = [];
    const srv = await bootStandalone({
      allowedOrigins: ['https://app.example.com'],
      allowLocalhostOrigins: false,
      onDevAuthEmail: (ev) => sent.push(ev),
    });

    // CORS rejects localhost when allowLocalhostOrigins is false, and omits Allow-Credentials for allowed origin
    const localPreflight = await fetch(`${srv.baseUrl}/api/meta/health`, {
      method: 'OPTIONS',
      headers: { Origin: 'http://localhost:5173' },
    });
    expect(localPreflight.status).toBe(403);
    expect(localPreflight.headers.get('access-control-allow-origin')).toBeNull();

    const allowedPreflight = await fetch(`${srv.baseUrl}/api/meta/health`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://app.example.com' },
    });
    expect(allowedPreflight.status).toBe(204);
    expect(allowedPreflight.headers.get('access-control-allow-origin')).toBe('https://app.example.com');
    expect(allowedPreflight.headers.get('access-control-allow-credentials')).toBeNull();

    // Request magic link and verify url carries ?token=... (not ?code=...)
    const client = new MetaGameClient({ baseUrl: srv.baseUrl });
    await client.auth.requestMagicLink('alice@example.com');
    const mail = sent[0]!;
    expect(mail.token).toBeTruthy();
    expect(mail.url).toContain(`token=${encodeURIComponent(mail.token!)}`);
    expect(mail.url).not.toContain('code=');

    // Code-only POST without email is rejected with 400 EMAIL_REQUIRED
    const codeOnlyRes = await fetch(`${srv.baseUrl}/api/meta/auth/magic-link/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: mail.code }),
    });
    expect(codeOnlyRes.status).toBe(400);
    expect(await codeOnlyRes.json()).toMatchObject({ code: 'EMAIL_REQUIRED' });

    // Link token verification works once via SDK, then second attempt fails
    const session = await client.auth.verifyMagicLink(mail.token!);
    expect(session.tokenPurpose).toBe('signup');
    await expect(client.auth.verifyMagicLink(mail.token!)).rejects.toMatchObject({
      status: 400,
      code: 'USED_TOKEN',
    });
  });

  it('prevents X-Forwarded-For spoofing under default trustedProxyHops=0 and trustedProxyHops=1 (and deprecated trustProxy)', async () => {
    // Default trustedProxyHops = 0 ignores X-Forwarded-For completely
    const srvDefault = await bootStandalone({
      magicLinkMaxPerIp: 2,
      magicLinkMaxPerEmail: 10,
    });

    const reqWithXff = (email: string, xff: string) =>
      fetch(`${srvDefault.baseUrl}/api/meta/auth/magic-link/request`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': xff,
        },
        body: JSON.stringify({ email }),
      });

    expect((await reqWithXff('u1@example.com', '1.1.1.1')).status).toBe(200);
    expect((await reqWithXff('u2@example.com', '2.2.2.2')).status).toBe(200);
    // Spoofing a new IP still hits the socket remoteAddress limit
    expect((await reqWithXff('u3@example.com', '3.3.3.3')).status).toBe(429);

    await srvDefault.close();
    running = null;

    // With trustedProxyHops = 1, only the rightmost XFF entry is trusted (attacker-prepended IPs ignored)
    const srvProxy = await bootStandalone({
      trustedProxyHops: 1,
      magicLinkMaxPerIp: 2,
      magicLinkMaxPerEmail: 10,
    });

    const reqProxy = (email: string, xff: string) =>
      fetch(`${srvProxy.baseUrl}/api/meta/auth/magic-link/request`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': xff,
        },
        body: JSON.stringify({ email }),
      });

    // Attacker spoofs different leading IPs, but the proxy appended real client IP 198.51.100.10
    expect((await reqProxy('a1@example.com', '9.9.9.9, 198.51.100.10')).status).toBe(200);
    expect((await reqProxy('a2@example.com', '8.8.8.8, 198.51.100.10')).status).toBe(200);
    expect((await reqProxy('a3@example.com', '7.7.7.7, 198.51.100.10')).status).toBe(429);
    // A genuinely different rightmost client IP is unaffected
    expect((await reqProxy('a4@example.com', '9.9.9.9, 198.51.100.20')).status).toBe(200);

    await srvProxy.close();
    running = null;

    // Deprecated trustProxy: true resolves to trustedProxyHops: 1
    const srvCompat = await bootStandalone({
      trustProxy: true,
      magicLinkMaxPerIp: 1,
      magicLinkMaxPerEmail: 10,
    });
    expect(srvCompat.meta.config.trustedProxyHops).toBe(1);
  });

  it('refuses to start standalone server in production without JWT_SECRET, rejects localhost CORS in production, and generates ephemeral secret in dev', async () => {
    const { configFromEnv } = await import('../standalone/server.js');
    const prevNodeEnv = process.env.NODE_ENV;
    const prevJwt = process.env.JWT_SECRET;
    const prevAllowLocal = process.env.ALLOW_LOCALHOST_ORIGINS;

    try {
      delete process.env.JWT_SECRET;
      delete process.env.ALLOW_LOCALHOST_ORIGINS;

      // Production without JWT_SECRET throws
      process.env.NODE_ENV = 'production';
      expect(() => configFromEnv({ quiet: true })).toThrow(/JWT_SECRET must be set in production/i);

      // Production with JWT_SECRET defaults allowLocalhostOrigins to false
      const prodCfg = configFromEnv({ jwtSecret: SECRET, quiet: true });
      const prodMeta = createMetaGame({ ...prodCfg, db: new DatabaseSync(':memory:') });
      expect(prodMeta.config.allowLocalhostOrigins).toBe(false);
      prodMeta.close();

      // Non-production without JWT_SECRET generates a random per-process secret
      process.env.NODE_ENV = 'development';
      const devA = configFromEnv({ quiet: true });
      const devB = configFromEnv({ quiet: true });
      expect(devA.jwtSecret.length).toBeGreaterThanOrEqual(32);
      expect(devB.jwtSecret.length).toBeGreaterThanOrEqual(32);
      expect(devA.jwtSecret).not.toBe(devB.jwtSecret);
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      if (prevJwt === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = prevJwt;
      if (prevAllowLocal === undefined) delete process.env.ALLOW_LOCALHOST_ORIGINS;
      else process.env.ALLOW_LOCALHOST_ORIGINS = prevAllowLocal;
    }
  });
});
