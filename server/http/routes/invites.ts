import type { IncomingMessage, ServerResponse } from 'node:http';
import { parseIntParam, sendJson, type RouteContext } from '../helpers.js';

export async function handleInviteRoutes(
  ctx: RouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  subPath: string,
): Promise<boolean> {
  const { lobbies } = ctx;

  let m = subPath.match(/^\/lobbies\/([^/]+)\/invites$/);
  if (method === 'POST' && m) {
    const user = ctx.requireAccessUser(req);
    const lobbyId = decodeURIComponent(m[1]!);
    const body = await ctx.readBody(req);
    const result = await lobbies.invite(lobbyId, user.id, {
      userId: body.userId != null ? Number(body.userId) : undefined,
      username: body.username != null ? String(body.username) : undefined,
      email: body.email != null ? String(body.email) : undefined,
    });
    sendJson(res, 201, result);
    return true;
  }

  if (method === 'GET' && subPath === '/invites') {
    const user = ctx.requireAccessUser(req);
    sendJson(res, 200, { invites: lobbies.listIncomingInvites(user.id) });
    return true;
  }

  m = subPath.match(/^\/invites\/([^/]+)\/(accept|decline)$/);
  if (method === 'POST' && m) {
    const user = ctx.requireAccessUser(req);
    const inviteId = parseIntParam(m[1]!, 'invite id');
    const action = m[2]!;
    if (action === 'accept') {
      sendJson(res, 200, lobbies.acceptInvite(inviteId, user.id));
    } else {
      sendJson(res, 200, lobbies.declineInvite(inviteId, user.id));
    }
    return true;
  }

  return false;
}
