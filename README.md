# meta-game-framework

A meta-game server and browser client SDK backed by SQLite. It provides passwordless email auth, open and private lobbies, reserved seats, invites, friends, live presence, and chat over a single HTTP and WebSocket port. It contains no game rules, turns, boards, or scores; game-specific lobby options are stored as an opaque JSON `settings` object validated by the host game. Requires Node.js >= 22.13.0 (`ws` is the only runtime dependency, and Node prints an `ExperimentalWarning` for `node:sqlite`).

## Install

```bash
npm install meta-game-framework
# or directly from a git tag
npm install github:gusatb/meta-game-framework#v0.3.0
```

## Quick start

Embed the handler and WebSocket server on any Node `http.Server` (pass an existing `DatabaseSync` handle via `db` to share one SQLite file with your game tables):

```js
import http from 'node:http';
import { createMetaGame } from 'meta-game-framework';

const meta = createMetaGame({
  appId: 'my-game',
  jwtSecret: process.env.JWT_SECRET,
  appBaseUrl: 'https://play.example.com',
  dataDir: './data',
  devAuthLog: process.env.NODE_ENV !== 'production',
  async onMatchStart(lobby) {
    return { matchId: `match_${lobby.id}` };
  },
});

const server = http.createServer(async (req, res) => {
  if (await meta.handler(req, res)) return;
  res.writeHead(404).end();
});
meta.attachWebSocket(server);
server.listen(8000, '0.0.0.0');
```

Connect from a frontend with `meta-game-framework/client` (zero dependencies):

```ts
import { MetaGameClient } from 'meta-game-framework/client';

const client = new MetaGameClient({ baseUrl: 'https://api.example.com' });
await client.auth.requestMagicLink('alice@example.com');
await client.auth.verifyMagicLink(tokenFromUrl); // or verifyMagicCode({ code, email })
await client.auth.chooseUsername('Alice');

client.on('lobby.started', ({ matchId, matchToken, seat }) => { /* connect to game */ });
await client.connect();
```

## Non-Node games

Run the standalone server (`npm start` or `docker compose up -d` using `compose.yml` and `.env.example`). Share `JWT_SECRET` and `APP_ID` with your game server and verify incoming bearer tokens:

```python
import os, jwt

def verify_token(token: str, purpose: str) -> dict:
    payload = jwt.decode(token, os.environ["JWT_SECRET"], algorithms=["HS256"], issuer=os.environ["APP_ID"])
    if payload.get("purpose") != purpose:
        raise ValueError("wrong token purpose")
    return payload
```

When a match ends, notify the standalone server using `SERVICE_SECRET` so lobby state and player presence update:

```bash
curl -X POST https://meta.example.com/api/meta/matches/$MATCH_ID/finish \
  -H "Authorization: Bearer $SERVICE_SECRET"
```

## Concepts

- Lobbies and reserved seats: lobbies are `open` or `private` with status `waiting`, `started`, `finished`, or `cancelled`. Hosts can add reserved seats (`{ kind: "reserved", label, metadata? }`) for bots or placeholders; they count toward `minPlayers` and `maxPlayers` and appear in match tokens with `id: null`.
- Match tokens: starting a lobby mints a per-player JWT containing the player's `sub`, `seat`, `match_id`, `lobby_id`, `host`, full `players` list, and `settings`. Players can refresh their token at any time with `GET /lobbies/:id/match-token`.
- Chat channels: `global`, `lobby:<id>`, `game:<id>`, and `dm:<minUserId>:<maxUserId>`. Override `authorizeChannel` to allow spectators to read `game:<id>`.
- Presence: derived from active WebSocket connections and waiting or started lobbies (`offline`, `online`, `in_lobby`, `in_game`, plus `lobbyIds`, `matchIds`, and optional `statusLabel`). Users may belong to multiple async lobbies at once.
- Isolation: every token carries `iss = appId` and verification rejects mismatches, so games remain isolated even if a signing secret is reused.

## Reference

| Config option | Env var (standalone) | Default | Notes |
| --- | --- | --- | --- |
| `appId` | `APP_ID` | required | Written to JWT `iss`; standalone `APP_ID` defaults to `meta-game` |
| `appName` | `APP_NAME` | `appId` | Display name used in emails |
| `jwtSecret` | `JWT_SECRET` | required | Min 16 chars; standalone generates an ephemeral secret outside prod |
| `jwtAudience` | `JWT_AUDIENCE` | unset | Optional JWT `aud` claim checked on sign and verify |
| `appBaseUrl` | `APP_BASE_URL` | required | Frontend URL for `/auth?token=...` and `/#join/<CODE>` (standalone: `http://localhost:5173`) |
| `serviceSecret` | `SERVICE_SECRET` | unset | Bearer token for `/matches/:matchId/*` |
| `dataDir` / `db` | `DATA_DIR` | `./data` | `/data` in Docker; pass `db` (`DatabaseSync`) to share a SQLite handle |
| `basePath` / `wsPath` | `META_BASE_PATH` / `META_WS_PATH` | `/api/meta` / `${basePath}/ws` | Embedded handler only claims `basePath` |
| `allowedOrigins` | `ALLOWED_ORIGINS` | `[]` | Array or CSV; supports one `*` in host |
| `allowLocalhostOrigins` | `ALLOW_LOCALHOST_ORIGINS` | `NODE_ENV !== 'production'` | Allows `localhost` and `127.0.0.1` |
| `trustedProxyHops` | `TRUSTED_PROXY_HOPS` | `0` | Hops from right in `X-Forwarded-For` (`trustProxy: true` maps to `1`, deprecated) |
| `adminEmails` | `ADMIN_EMAILS` | `""` | Array or CSV; if empty, first user becomes admin |
| `resendApiKey` / `resendFromEmail` | `RESEND_API_KEY` / `RESEND_FROM_EMAIL` | `""` / `${appName} <onboarding@resend.dev>` | Outbound Resend email config |
| `devAuthLog` | `DEV_AUTH_LOG` | `false` | Log sign-in codes, magic links, and invites to stdout when `resendApiKey` is unset |
| `accessTokenTtlSeconds` | `ACCESS_TOKEN_TTL_SECONDS` | `604800` (7d) | Also `signupTokenTtlSeconds` (`900`), `matchTokenTtlSeconds` (`86400`) |
| — | `PORT` / `HOST` | `8000` / `0.0.0.0` | Standalone HTTP and WebSocket bind settings |

Hooks on `createMetaGame`: `validateSettings(settings)`, `canStart(lobby)`, `onMatchStart(lobby)`, `onUserCreated(user)`, `onUserAuthenticated(user)`, `authorizeChannel(user, channel, mode)`, `onDevAuthEmail(event)`.

Server methods on the returned instance: `meta.handler`, `meta.expressMiddleware()`, `meta.koaMiddleware()`, `meta.attachWebSocket(httpServer)`, `meta.verifyAccessToken(token)`, `meta.verifySignupToken(token)`, `meta.verifyMatchToken(token)`, `meta.emitToUser(userId, event, payload)`, `meta.lobbies.finishByMatchId(matchId)`, `meta.lobbies.setMatchStatus(matchId, statusLabel)`, `meta.close()`.

HTTP routes under `basePath`:
- Health: `GET /health` (standalone also serves bare `GET /health`)
- Auth: `POST /auth/magic-link/request`, `POST /auth/magic-link/verify` (`{ token }` or `{ code, email }`), `POST /auth/choose-username`, `GET /auth/me`
- Users and friends: `GET /users/search`, `GET /friends`, `POST /friends/request`, `POST /friends/:id/(accept|decline|remove)`, `GET /blocks`, `POST /users/:id/block`, `POST /users/:id/unblock`
- Lobbies and invites: `POST /lobbies`, `GET /lobbies/open`, `GET /lobbies/mine`, `GET /lobbies/:id`, `POST /lobbies/join-code/:code`, `POST /lobbies/:id/(join|leave|ready|kick|transfer-host|start|cancel)`, `PATCH /lobbies/:id/settings`, `POST /lobbies/:id/reserved-seats`, `PATCH|DELETE /lobbies/:id/reserved-seats/:seat`, `GET /lobbies/:id/match-token`, `POST /lobbies/:id/invites`, `GET /invites`, `POST /invites/:id/(accept|decline)`
- Chat and service: `GET /chat/dms`, `POST /chat/dms/:userId/read`, `GET|POST /chat/channels/:channel/messages`, `DELETE /chat/messages/:id`, `POST /matches/:matchId/(finish|status)`

WebSocket (`wsPath`; authenticate with first message `{ "type": "auth", "token": "..." }`, never in the query string). Authenticated connections are automatically subscribed to `global` chat and open-lobby list updates. Client frames may include an optional `reqId` string (max 64 chars) to receive a matching `ack` response (`{ type: "ack", reqId, ok, data?, error?, code? }`):

| Direction | Types |
| --- | --- |
| Client to server | `auth`, `ping`, `presence.set`, `chat.subscribe`, `chat.unsubscribe`, `chat.send`, `chat.read`, `lobby.subscribe`, `lobby.unsubscribe` |
| Server to client | `auth.ok`, `auth.error`, `ack`, `pong`, `error`, `presence.snapshot`, `presence.update`, `friend.request`, `friend.accepted`, `friend.removed`, `lobby.updated`, `lobby.list_updated`, `lobby.started`, `lobby.finished`, `lobby.cancelled`, `lobby.kicked`, `invite.received`, `invite.updated`, `chat.message`, `chat.deleted`, `chat.read`, `custom` |

Token payloads (HS256; all user IDs inside JWTs are strings, while REST and WS JSON DTOs use numeric IDs; `aud` is included when `jwtAudience` is set):
- `signup`: `{ purpose: "signup", iss, aud?, sub, email, iat, exp }`
- `access`: `{ purpose: "access", iss, aud?, sub, username, email, is_admin, iat, exp }`
- `match`: `{ purpose: "match", iss, aud?, sub, seat, match_id, lobby_id, host: { id, username }, players: [{ id, username, seat, kind, metadata? }], settings, iat, exp }`

## Deployment notes

- Data directory and backups: SQLite runs in WAL mode inside `DATA_DIR`. Do not copy `meta.db` directly while the server is running; use SQLite's online backup command (`sqlite3 /data/meta.db ".backup /backups/meta.db"`) or `VACUUM INTO` so WAL frames are captured consistently.
- Reverse proxies: `trustedProxyHops` defaults to `0` and ignores `X-Forwarded-For`. Behind one reverse proxy such as Caddy, Traefik, or nginx, set `trustedProxyHops: 1` (or `TRUSTED_PROXY_HOPS=1`) so rate limits use the rightmost proxy-appended IP and ignore client-spoofed headers. Add 1 per additional proxy hop (for example `2` behind Cloudflare plus nginx).
- CORS: set `ALLOWED_ORIGINS` to your production frontend origin(s). `localhost` and `127.0.0.1` are disabled automatically when `NODE_ENV=production` unless `ALLOW_LOCALHOST_ORIGINS=1` is set. Responses omit `Access-Control-Allow-Credentials` because authentication uses `Authorization: Bearer` headers.

## License

MIT. See [LICENSE](LICENSE).
