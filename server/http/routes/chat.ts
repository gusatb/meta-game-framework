import type { IncomingMessage, ServerResponse } from 'node:http';
import { MetaError } from '../../errors.js';
import { parseIntParam, sendJson, type RouteContext } from '../helpers.js';

export async function handleChatRoutes(
  ctx: RouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  subPath: string,
  query: URLSearchParams,
): Promise<boolean> {
  const { chat } = ctx;

  if (method === 'GET' && subPath === '/chat/dms') {
    const user = ctx.requireAccessUser(req);
    const limit = Number(query.get('limit') ?? 40);
    sendJson(res, 200, { conversations: chat.listDmConversations(user.id, limit) });
    return true;
  }

  let m = subPath.match(/^\/chat\/dms\/([^/]+)\/read$/);
  if (method === 'POST' && m) {
    const user = ctx.requireAccessUser(req);
    const otherUserId = parseIntParam(m[1]!, 'userId');
    const body = await ctx.readBody(req);
    const lastId = body.lastReadMessageId != null ? Number(body.lastReadMessageId) : undefined;
    sendJson(res, 200, { ok: true, ...chat.markDmRead(user.id, otherUserId, lastId) });
    return true;
  }

  m = subPath.match(/^\/chat\/channels\/([^/]+)\/messages$/);
  if (m && (method === 'GET' || method === 'POST')) {
    const channel = decodeURIComponent(m[1]!);
    if (method === 'GET') {
      const user = ctx.optionalAccessUser(req);
      const beforeId = query.get('beforeId') ? Number(query.get('beforeId')) : null;
      const limit = query.get('limit') ? Number(query.get('limit')) : undefined;
      const page = await chat.getHistory(user, channel, { beforeId, limit });
      sendJson(res, 200, page);
    } else {
      const user = ctx.requireAccessUser(req);
      const body = await ctx.readBody(req);
      const message = await chat.sendMessage(user, channel, body.body);
      sendJson(res, 201, { ok: true, message });
    }
    return true;
  }

  m = subPath.match(/^\/chat\/messages\/([^/]+)$/);
  if (method === 'DELETE' && m) {
    const user = ctx.requireAccessUser(req);
    if (!user.isAdmin) {
      throw new MetaError(403, 'ADMIN_ONLY', 'Admin privileges required');
    }
    const messageId = parseIntParam(m[1]!, 'message id');
    sendJson(res, 200, chat.softDeleteMessage(messageId));
    return true;
  }

  return false;
}
