import type { IncomingMessage, ServerResponse } from 'node:http';
import { sendJson, type RouteContext } from '../helpers.js';

export async function handleServiceRoutes(
  ctx: RouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  subPath: string,
): Promise<boolean> {
  const { lobbies } = ctx;

  let m = subPath.match(/^\/matches\/([^/]+)\/finish$/);
  if (method === 'POST' && m) {
    ctx.requireServiceAuth(req);
    const matchId = decodeURIComponent(m[1]!);
    sendJson(res, 200, lobbies.finishByMatchId(matchId));
    return true;
  }

  m = subPath.match(/^\/matches\/([^/]+)\/status$/);
  if (method === 'POST' && m) {
    ctx.requireServiceAuth(req);
    const matchId = decodeURIComponent(m[1]!);
    const body = await ctx.readBody(req);
    const statusLabel =
      body.statusLabel === null || body.statusLabel === undefined ? null : String(body.statusLabel);
    sendJson(res, 200, lobbies.setMatchStatus(matchId, statusLabel));
    return true;
  }

  return false;
}
