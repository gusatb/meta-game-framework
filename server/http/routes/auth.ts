import { sendMagicLinkEmail } from '../../auth/email.js';
import { normalizeEmail } from '../../auth/magicLink.js';
import { getClientIp, sendJson, type SubRouter } from '../helpers.js';

export const handleAuthRoutes: SubRouter = async (ctx, req, res, method, subPath) => {
  const { config, magicLinks, users } = ctx;

  if (method === 'POST' && subPath === '/auth/magic-link/request') {
    const body = await ctx.readBody(req);
    const generic = {
      ok: true,
      message: 'If that email can receive mail, a sign-in code is on its way.',
    };
    const email = normalizeEmail(body.email);
    if (!email) {
      sendJson(res, 200, generic);
      return true;
    }
    const ip = getClientIp(req, config.trustedProxyHops);
    magicLinks.assertRequestRateLimit(email, ip);
    const { code, token } = magicLinks.issueCode(email, ip);
    const verifyUrl = `${config.appBaseUrl}/auth?token=${encodeURIComponent(token)}`;
    try {
      await sendMagicLinkEmail(config, { to: email, code, token, verifyUrl });
    } catch (err) {
      if (!config.quiet) {
        console.error(`[meta-game:${config.appId}] magic-link send failed:`, err);
      }
    }
    sendJson(res, 200, generic);
    return true;
  }

  if (method === 'POST' && subPath === '/auth/magic-link/verify') {
    const body = await ctx.readBody(req);
    const ip = getClientIp(req, config.trustedProxyHops);
    const rawToken = body.token == null ? '' : String(body.token).trim();

    const { email } = rawToken
      ? magicLinks.verifyToken({ token: rawToken, ipAddress: ip })
      : magicLinks.verifyCode({
          code: String(body.code ?? ''),
          email: body.email == null ? null : String(body.email),
          ipAddress: ip,
        });

    const { user } = await users.findOrCreateByVerifiedEmail(email);
    const session = users.issueSession(user);
    sendJson(res, 200, session);
    return true;
  }

  if (method === 'POST' && subPath === '/auth/choose-username') {
    const { user } = ctx.requireSignupOrAccessUser(req);
    const body = await ctx.readBody(req);
    const session = users.chooseUsername(user.id, body.username);
    sendJson(res, 200, session);
    return true;
  }

  if (method === 'GET' && subPath === '/auth/me') {
    const { user, purpose } = ctx.requireSignupOrAccessUser(req);
    sendJson(res, 200, { user, tokenPurpose: purpose });
    return true;
  }

  return false;
};
