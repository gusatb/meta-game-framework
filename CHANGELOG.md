# Changelog

All notable changes to this project are documented in this file.

## [0.3.0] - 2026-12-09

### Upgrading from 0.2

Magic-link emails now point to `/auth?token=<token>` instead of `/auth?code=<code>&email=<email>`, and `POST /auth/magic-link/verify` no longer accepts a 4-character code without an email. Update the `/auth` route handler in existing frontends to call `client.auth.verifyMagicLink(token)` when `token` is present in the query string, and always pass `{ code, email }` to `client.auth.verifyMagicCode` when a player enters the 4-character code manually.

### Security

- Breaking: issue a separate 32-byte random token for magic links (`/auth?token=...`), stored hashed and invalidated together with its 4-character code on use, expiry, or lockout.
- Breaking: remove code-only verification on `POST /auth/magic-link/verify`; verifying a 4-character code now requires the matching `email` so the 5-attempt lockout always applies.
- Replace `trustProxy` (previously defaulting to `true`) with `trustedProxyHops` (default `0`), reading `X-Forwarded-For` from the right so spoofed leading headers cannot bypass rate limits. Deprecated `trustProxy: true` maps to `trustedProxyHops: 1`.
- Cap failed code verification attempts per email per window independent of IP address (`magicVerifyMaxFailuresPerEmail`, default `15`).
- Hash magic-link codes and link tokens with HMAC-SHA256 keyed from `jwtSecret` instead of plain SHA-256.
- Generate magic-link codes and lobby join codes with `crypto.randomInt` to avoid modulo bias.
- Remove the hard-coded fallback JWT secret in the standalone server; refuse to start in production when `JWT_SECRET` is unset, and generate an ephemeral per-process secret outside production.
- Allow `localhost` and `127.0.0.1` CORS origins only when `allowLocalhostOrigins` is true (default `true` outside production, `false` in production), and remove the `Access-Control-Allow-Credentials` header.

### Added

- Add `client.auth.verifyMagicLink(token)` to the client SDK.
- Add `SECURITY.md`, MIT `LICENSE`, and full npm package metadata.

### Changed

- Split the HTTP router into per-area route modules and split `server/modules/lobbies.ts` into focused modules.
- Skip the Python FastAPI example test cleanly when Python or network access is unavailable.

## [0.2.0] - 2026-12-09

### Added

- Support a single `*` wildcard anywhere in the hostname for `allowedOrigins` and `ALLOWED_ORIGINS` (for example `https://my-game-*.vercel.app`).

## [0.1.0] - 2026-12-09

### Added

- Passwordless email sign-in via Resend or `DEV_AUTH_LOG`, 4-character sign-in codes, username selection, `ADMIN_EMAILS`, and a guest-ready `users` table.
- HS256 JWT signing and verification using `node:crypto` for `signup`, `access`, and per-player `match` tokens with string user IDs and strict `iss`, `aud`, `alg`, `exp`, and `purpose` checks.
- Open and private lobbies, 6-character join codes, reserved seats, host controls, friend and email invites, lobby hooks, `GET /lobbies/:id/match-token`, and `SERVICE_SECRET` match finish and status routes.
- Friends, mutual request auto-accept, blocks, unblock endpoint, and connection-derived presence across multiple lobbies and matches.
- Unified chat across `global`, `lobby:<id>`, `game:<id>`, and `dm:<min>:<max>` with cursor pagination, DM unread counts, read receipts, rate limits, and admin soft-delete.
- Embedded HTTP handler, WebSocket hub, zero-dependency client SDK with auto-reconnect, standalone server, Dockerfile, Compose example, and Node and FastAPI examples.
