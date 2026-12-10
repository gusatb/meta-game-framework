import type { IncomingMessage, ServerResponse } from 'node:http';

const LOCALHOST_REGEX = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;

export interface OriginCheckerOptions {
  allowLocalhost?: boolean;
}

export class OriginChecker {
  private readonly exact = new Set<string>();
  private readonly wildcardRules: Array<{ prefix: string; suffix: string }> = [];
  private readonly allowLocalhost: boolean;

  constructor(allowedOrigins: string[], options: OriginCheckerOptions = {}) {
    const isProd = String(process.env.NODE_ENV ?? '').toLowerCase() === 'production';
    this.allowLocalhost = options.allowLocalhost !== undefined ? Boolean(options.allowLocalhost) : !isProd;

    for (const raw of allowedOrigins) {
      const origin = raw.trim().replace(/\/+$/, '').toLowerCase();
      if (!origin) continue;
      if (origin === '*') {
        this.exact.add('*');
      } else if (
        (origin.startsWith('https://') || origin.startsWith('http://')) &&
        origin.includes('*')
      ) {
        const starIdx = origin.indexOf('*');
        if (starIdx === origin.lastIndexOf('*')) {
          const prefix = origin.slice(0, starIdx);
          const suffix = origin.slice(starIdx + 1);
          if (prefix.includes('://') && suffix.length > 0 && !suffix.includes('/')) {
            this.wildcardRules.push({ prefix, suffix });
          }
        }
      } else {
        this.exact.add(origin);
      }
    }
  }

  isAllowed(origin: string | undefined): boolean {
    if (!origin) return true;
    const norm = origin.trim().replace(/\/+$/, '').toLowerCase();
    if (!norm) return true;
    if (this.exact.has('*')) return true;
    if (this.allowLocalhost && LOCALHOST_REGEX.test(norm)) return true;
    if (this.exact.has(norm)) return true;

    for (const { prefix, suffix } of this.wildcardRules) {
      if (norm.startsWith(prefix) && norm.endsWith(suffix)) {
        const mid = norm.slice(prefix.length, norm.length - suffix.length);
        if (mid.length > 0 && !mid.includes('/') && !mid.includes(':')) {
          return true;
        }
      }
    }
    return false;
  }
}

export function applyCorsHeaders(
  req: IncomingMessage,
  res: ServerResponse,
  checker: OriginChecker,
): boolean {
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
  const allowed = checker.isAllowed(origin);
  if (origin && allowed) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
  }
  return allowed;
}
