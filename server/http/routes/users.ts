import { parseIntParam, sendJson, type SubRouter } from '../helpers.js';

export const handleUserRoutes: SubRouter = async (ctx, req, res, method, subPath, query) => {
  const { users, friends, presence, wsHub } = ctx;

  if (method === 'GET' && subPath === '/users/search') {
    const user = ctx.requireAccessUser(req);
    const q = query.get('q') ?? '';
    const limit = Number(query.get('limit') ?? 20);
    sendJson(res, 200, { users: users.search(user.id, q, limit) });
    return true;
  }

  if (method === 'GET' && subPath === '/friends') {
    const user = ctx.requireAccessUser(req);
    const bundle = friends.listBundle(user.id);
    const acceptedIds = bundle.accepted.map((f) => f.userId);
    const snap = presence.getSnapshot(acceptedIds);
    sendJson(res, 200, {
      ...bundle,
      accepted: bundle.accepted.map((f) => ({
        ...f,
        presence: snap[f.userId] ?? {
          status: 'offline',
          statusLabel: null,
          lobbyIds: [],
          matchIds: [],
        },
      })),
    });
    return true;
  }

  if (method === 'POST' && subPath === '/friends/request') {
    const user = ctx.requireAccessUser(req);
    const body = await ctx.readBody(req);
    const result = friends.requestByUsernameOrId(user.id, {
      username: body.username != null ? String(body.username) : undefined,
      userId: body.userId != null ? Number(body.userId) : undefined,
    });
    if (result.status === 'pending') {
      wsHub.emitToUser(result.otherUserId, 'friend.request', {
        friendshipId: result.friendshipId,
        fromUserId: user.id,
        fromUsername: user.username!,
      });
    } else {
      wsHub.emitToUser(result.otherUserId, 'friend.accepted', {
        friendshipId: result.friendshipId,
        userId: user.id,
        username: user.username!,
      });
    }
    sendJson(res, 200, { friendship: result });
    return true;
  }

  let m = subPath.match(/^\/friends\/([^/]+)\/(accept|decline|remove)$/);
  if (method === 'POST' && m) {
    const user = ctx.requireAccessUser(req);
    const fid = parseIntParam(m[1]!, 'friendship id');
    const action = m[2]!;
    if (action === 'accept') {
      const result = friends.accept(user.id, fid);
      wsHub.emitToUser(result.otherUserId, 'friend.accepted', {
        friendshipId: result.friendshipId,
        userId: user.id,
        username: user.username!,
      });
      sendJson(res, 200, result);
    } else if (action === 'decline') {
      const result = friends.decline(user.id, fid);
      sendJson(res, 200, result);
    } else {
      const result = friends.remove(user.id, fid);
      wsHub.emitToUser(result.otherUserId, 'friend.removed', {
        friendshipId: result.friendshipId,
        userId: user.id,
      });
      sendJson(res, 200, result);
    }
    return true;
  }

  if (method === 'GET' && subPath === '/blocks') {
    const user = ctx.requireAccessUser(req);
    sendJson(res, 200, { blocked: friends.listBlocked(user.id) });
    return true;
  }

  m = subPath.match(/^\/users\/([^/]+)\/block$/);
  if (method === 'POST' && m) {
    const user = ctx.requireAccessUser(req);
    const targetId = parseIntParam(m[1]!, 'user id');
    const body = await ctx.readBody(req);
    const blocked = body.blocked !== false;
    const result = friends.setBlock(user.id, targetId, blocked);
    if (result.removedFriendshipId != null) {
      wsHub.emitToUser(targetId, 'friend.removed', {
        friendshipId: result.removedFriendshipId,
        userId: user.id,
      });
    }
    sendJson(res, 200, { ok: true, blocked: result.blocked });
    return true;
  }

  m = subPath.match(/^\/users\/([^/]+)\/unblock$/);
  if (method === 'POST' && m) {
    const user = ctx.requireAccessUser(req);
    const targetId = parseIntParam(m[1]!, 'user id');
    const result = friends.setBlock(user.id, targetId, false);
    sendJson(res, 200, { ok: true, blocked: result.blocked });
    return true;
  }

  return false;
};
