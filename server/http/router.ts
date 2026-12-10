import type { IncomingMessage, ServerResponse } from 'node:http';
import { isMetaError } from '../errors.js';
import { applyCorsHeaders } from './cors.js';
import { createRouteContext, sendJson, type RouteDeps, type SubRouter } from './helpers.js';
import { handleAuthRoutes } from './routes/auth.js';
import { handleUserRoutes } from './routes/users.js';
import { handleLobbyRoutes } from './routes/lobbies.js';
import { handleInviteRoutes } from './routes/invites.js';
import { handleChatRoutes } from './routes/chat.js';
import { handleServiceRoutes } from './routes/service.js';

export type HttpHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  next?: (err?: unknown) => void,
) => Promise<boolean>;

const SUB_ROUTERS: readonly SubRouter[] = [
  handleAuthRoutes,
  handleUserRoutes,
  handleLobbyRoutes,
  handleInviteRoutes,
  handleChatRoutes,
  handleServiceRoutes,
];

export function createMetaHttpHandler(deps: RouteDeps): HttpHandler {
  const ctx = createRouteContext(deps);
  const { config, origins } = deps;

  async function dispatch(
    req: IncomingMessage,
    res: ServerResponse,
    subPath: string,
    query: URLSearchParams,
  ): Promise<boolean> {
    const method = (req.method ?? 'GET').toUpperCase();

    if (method === 'GET' && subPath === '/health') {
      sendJson(res, 200, { ok: true, appId: config.appId });
      return true;
    }

    for (const subRouter of SUB_ROUTERS) {
      if (await subRouter(ctx, req, res, method, subPath, query)) {
        return true;
      }
    }

    return false;
  }

  return async function metaHttpHandler(
    req: IncomingMessage,
    res: ServerResponse,
    next?: (err?: unknown) => void,
  ): Promise<boolean> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = url.pathname;

    const isInScope =
      config.basePath === '' ||
      pathname === config.basePath ||
      pathname.startsWith(`${config.basePath}/`);

    if (!isInScope) {
      next?.();
      return false;
    }

    const originAllowed = applyCorsHeaders(req, res, origins);

    if ((req.method ?? 'GET').toUpperCase() === 'OPTIONS') {
      res.statusCode = originAllowed ? 204 : 403;
      res.end();
      return true;
    }

    const subPath =
      config.basePath === ''
        ? pathname
        : pathname.slice(config.basePath.length) || '/';

    try {
      const handled = await dispatch(req, res, subPath, url.searchParams);
      if (!handled) {
        if (next) {
          next();
          return false;
        }
        sendJson(res, 404, { error: 'Not found', code: 'NOT_FOUND' });
        return true;
      }
      return true;
    } catch (err) {
      if (isMetaError(err)) {
        sendJson(res, err.status, { error: err.message, code: err.code });
        return true;
      }
      if (!config.quiet) {
        console.error(`[meta-game:${config.appId}] unhandled HTTP error:`, err);
      }
      sendJson(res, 500, { error: 'Internal server error', code: 'INTERNAL_ERROR' });
      return true;
    }
  };
}
