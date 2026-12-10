import { parseIntParam, parseNonNegIntParam, sendJson, type SubRouter } from '../helpers.js';

export const handleLobbyRoutes: SubRouter = async (ctx, req, res, method, subPath) => {
  const { lobbies } = ctx;

  if (method === 'POST' && subPath === '/lobbies') {
    const user = ctx.requireAccessUser(req);
    const body = await ctx.readBody(req);
    const lobby = lobbies.create(user.id, {
      visibility: body.visibility === 'open' ? 'open' : 'private',
      minPlayers: body.minPlayers != null ? Number(body.minPlayers) : undefined,
      maxPlayers: body.maxPlayers != null ? Number(body.maxPlayers) : undefined,
      settings: body.settings as Record<string, unknown> | undefined,
    });
    sendJson(res, 201, { lobby });
    return true;
  }

  if (method === 'GET' && subPath === '/lobbies/open') {
    const user = ctx.requireAccessUser(req);
    sendJson(res, 200, { lobbies: lobbies.listOpen(user.id) });
    return true;
  }

  if (method === 'GET' && subPath === '/lobbies/mine') {
    const user = ctx.requireAccessUser(req);
    sendJson(res, 200, { lobbies: lobbies.listMine(user.id) });
    return true;
  }

  let m = subPath.match(/^\/lobbies\/join-code\/([^/]+)$/);
  if (method === 'POST' && m) {
    const user = ctx.requireAccessUser(req);
    const code = decodeURIComponent(m[1]!);
    const result = lobbies.joinByCode(code, user.id);
    sendJson(res, 200, { ok: true, ...result });
    return true;
  }

  m = subPath.match(/^\/lobbies\/([^/]+)$/);
  if (method === 'GET' && m) {
    const user = ctx.requireAccessUser(req);
    const lobbyId = decodeURIComponent(m[1]!);
    const lobby = lobbies.getForViewer(lobbyId, user.id);
    sendJson(res, 200, { lobby });
    return true;
  }

  m = subPath.match(/^\/lobbies\/([^/]+)\/join$/);
  if (method === 'POST' && m) {
    const user = ctx.requireAccessUser(req);
    const lobbyId = decodeURIComponent(m[1]!);
    const result = lobbies.join(lobbyId, user.id);
    sendJson(res, 200, { ok: true, ...result });
    return true;
  }

  m = subPath.match(/^\/lobbies\/([^/]+)\/leave$/);
  if (method === 'POST' && m) {
    const user = ctx.requireAccessUser(req);
    const lobbyId = decodeURIComponent(m[1]!);
    const result = lobbies.leave(lobbyId, user.id);
    sendJson(res, 200, { ok: true, ...result });
    return true;
  }

  m = subPath.match(/^\/lobbies\/([^/]+)\/ready$/);
  if (method === 'POST' && m) {
    const user = ctx.requireAccessUser(req);
    const lobbyId = decodeURIComponent(m[1]!);
    const body = await ctx.readBody(req);
    const ready = body.ready !== false;
    const lobby = lobbies.setReady(lobbyId, user.id, ready);
    sendJson(res, 200, { ok: true, lobby });
    return true;
  }

  m = subPath.match(/^\/lobbies\/([^/]+)\/settings$/);
  if (method === 'PATCH' && m) {
    const user = ctx.requireAccessUser(req);
    const lobbyId = decodeURIComponent(m[1]!);
    const body = await ctx.readBody(req);
    const lobby = lobbies.updateSettings(lobbyId, user.id, {
      settings: body.settings as Record<string, unknown> | undefined,
      visibility: body.visibility as 'open' | 'private' | undefined,
      minPlayers: body.minPlayers != null ? Number(body.minPlayers) : undefined,
      maxPlayers: body.maxPlayers != null ? Number(body.maxPlayers) : undefined,
    });
    sendJson(res, 200, { ok: true, lobby });
    return true;
  }

  m = subPath.match(/^\/lobbies\/([^/]+)\/kick$/);
  if (method === 'POST' && m) {
    const user = ctx.requireAccessUser(req);
    const lobbyId = decodeURIComponent(m[1]!);
    const body = await ctx.readBody(req);
    const targetUserId = parseIntParam(String(body.userId ?? ''), 'userId');
    const lobby = lobbies.kick(lobbyId, user.id, targetUserId);
    sendJson(res, 200, { ok: true, lobby });
    return true;
  }

  m = subPath.match(/^\/lobbies\/([^/]+)\/transfer-host$/);
  if (method === 'POST' && m) {
    const user = ctx.requireAccessUser(req);
    const lobbyId = decodeURIComponent(m[1]!);
    const body = await ctx.readBody(req);
    const nextHostUserId = parseIntParam(String(body.userId ?? ''), 'userId');
    const lobby = lobbies.transferHost(lobbyId, user.id, nextHostUserId);
    sendJson(res, 200, { ok: true, lobby });
    return true;
  }

  m = subPath.match(/^\/lobbies\/([^/]+)\/reserved-seats$/);
  if (method === 'POST' && m) {
    const user = ctx.requireAccessUser(req);
    const lobbyId = decodeURIComponent(m[1]!);
    const body = await ctx.readBody(req);
    const lobby = lobbies.addReservedSeat(lobbyId, user.id, {
      label: String(body.label ?? ''),
      metadata: body.metadata as Record<string, unknown> | null | undefined,
      seat: body.seat != null ? Number(body.seat) : undefined,
    });
    sendJson(res, 201, { ok: true, lobby });
    return true;
  }

  m = subPath.match(/^\/lobbies\/([^/]+)\/reserved-seats\/([^/]+)$/);
  if ((method === 'PATCH' || method === 'DELETE') && m) {
    const user = ctx.requireAccessUser(req);
    const lobbyId = decodeURIComponent(m[1]!);
    const seatIndex = parseNonNegIntParam(m[2]!, 'seat index');
    if (method === 'PATCH') {
      const body = await ctx.readBody(req);
      const lobby = lobbies.updateReservedSeat(lobbyId, user.id, seatIndex, {
        label: body.label !== undefined ? String(body.label) : undefined,
        metadata: body.metadata as Record<string, unknown> | null | undefined,
      });
      sendJson(res, 200, { ok: true, lobby });
    } else {
      const lobby = lobbies.removeReservedSeat(lobbyId, user.id, seatIndex);
      sendJson(res, 200, { ok: true, lobby });
    }
    return true;
  }

  m = subPath.match(/^\/lobbies\/([^/]+)\/start$/);
  if (method === 'POST' && m) {
    const user = ctx.requireAccessUser(req);
    const lobbyId = decodeURIComponent(m[1]!);
    const started = await lobbies.start(lobbyId, user.id);
    const hostToken = started.tokensByUserId.get(user.id);
    sendJson(res, 200, {
      ok: true,
      lobby: started.lobby,
      matchId: started.matchId,
      seat: hostToken?.seat ?? 0,
      matchToken: hostToken?.matchToken ?? null,
      expiresAt: hostToken?.expiresAt ?? null,
      ...(started.metadata ? { metadata: started.metadata } : {}),
    });
    return true;
  }

  m = subPath.match(/^\/lobbies\/([^/]+)\/cancel$/);
  if (method === 'POST' && m) {
    const user = ctx.requireAccessUser(req);
    const lobbyId = decodeURIComponent(m[1]!);
    const result = lobbies.cancel(lobbyId, user.id);
    sendJson(res, 200, result);
    return true;
  }

  m = subPath.match(/^\/lobbies\/([^/]+)\/match-token$/);
  if (method === 'GET' && m) {
    const user = ctx.requireAccessUser(req);
    const lobbyId = decodeURIComponent(m[1]!);
    const tokenResp = lobbies.getMatchToken(lobbyId, user.id);
    sendJson(res, 200, tokenResp);
    return true;
  }

  return false;
};
