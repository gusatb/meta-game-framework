import http from 'node:http';
import { createMetaGame } from 'meta-game-framework';

const meta = createMetaGame({
  appId: process.env.APP_ID || 'example-game',
  appName: 'Example Game',
  jwtSecret: process.env.JWT_SECRET || 'dev-secret-change-in-production-1234',
  appBaseUrl: process.env.APP_BASE_URL || 'http://localhost:5173',
  dataDir: process.env.DATA_DIR || './data',
  devAuthLog: true,
  async onMatchStart(lobby) {
    console.log('[game] starting match for lobby', lobby.id, {
      seats: lobby.seats,
      settings: lobby.settings,
    });
    // Return a game-generated matchId (or omit to let the framework generate one).
    return { matchId: `match_${lobby.id}` };
  },
});

const server = http.createServer(async (req, res) => {
  if (await meta.handler(req, res)) return;

  // Your own game HTTP routes live here on the same port.
  if (req.url === '/api/game/ping') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not found' }));
});

meta.attachWebSocket(server);

const PORT = Number(process.env.PORT) || 8000;
server.listen(PORT, '0.0.0.0', () => {
  console.log(`Listening on http://0.0.0.0:${PORT}`);
});

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.once(sig, () => {
    meta.close();
    server.close(() => process.exit(0));
  });
}
