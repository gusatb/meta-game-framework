import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { signAccessToken, signMatchToken } from '../server/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PKG_ROOT = path.resolve(__dirname, '..');

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as { port: number };
      srv.close(() => resolve(addr.port));
    });
  });
}

async function waitForHttpOk(url: string, timeoutMs = 10_000): Promise<Response> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return res;
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${url}: ${String(lastErr)}`);
}

async function waitForExit(child: ChildProcess, timeoutMs = 5000): Promise<number | null> {
  if (child.exitCode !== null) return child.exitCode;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('Child process did not exit cleanly within timeout'));
    }, timeoutMs);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

describe('Executable integration examples', () => {
  const children: ChildProcess[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const child of children) {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await waitForExit(child, 3000).catch(() => {});
      }
    }
    children.length = 0;
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    tempDirs.length = 0;
  });

  it('boots examples/node-minimal/server.mjs and serves /api/meta/health and /api/game/ping', async () => {
    const port = await getFreePort();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meta-node-example-'));
    tempDirs.push(dataDir);

    const child = spawn(process.execPath, [path.join(PKG_ROOT, 'examples/node-minimal/server.mjs')], {
      cwd: PKG_ROOT,
      env: {
        ...process.env,
        PORT: String(port),
        DATA_DIR: dataDir,
        APP_ID: 'example-minimal',
        JWT_SECRET: 'example-minimal-secret-key-123456',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);

    let stderr = '';
    child.stderr?.on('data', (d) => {
      stderr += d.toString();
    });

    const health = await waitForHttpOk(`http://127.0.0.1:${port}/api/meta/health`, 8000);
    expect(await health.json()).toEqual({ ok: true, appId: 'example-minimal' });

    const ping = await fetch(`http://127.0.0.1:${port}/api/game/ping`);
    expect(ping.status).toBe(200);
    expect(await ping.json()).toEqual({ ok: true });

    // Clean SIGTERM exit
    child.kill('SIGTERM');
    const code = await waitForExit(child, 5000);
    expect(code, `node-minimal stderr: ${stderr}`).toBe(0);
  });

  it('runs examples/fastapi-verify/app.py in a venv and verifies real access + match tokens and wrong-iss rejection', async (ctx) => {
    try {
      execFileSync('python3', ['--version'], { stdio: 'ignore' });
    } catch {
      console.warn('[examples.test] Skipping fastapi-verify test: python3 is not available');
      ctx.skip();
    }

    const venvDir = path.join(os.tmpdir(), 'meta-game-fastapi-verify-venv');
    const venvPython = path.join(venvDir, 'bin', 'python');
    const venvPip = path.join(venvDir, 'bin', 'pip');

    try {
      if (!fs.existsSync(venvPython)) {
        execFileSync('python3', ['-m', 'venv', venvDir], { stdio: 'pipe', timeout: 30_000 });
      }
      try {
        execFileSync(venvPython, ['-c', 'import fastapi, uvicorn, jwt'], { stdio: 'ignore' });
      } catch {
        execFileSync(venvPip, ['install', '--quiet', 'fastapi', 'uvicorn', 'pyjwt'], {
          stdio: 'pipe',
          timeout: 60_000,
        });
      }
    } catch (err) {
      console.warn(
        `[examples.test] Skipping fastapi-verify test: Python venv or network package install unavailable (${String((err as Error)?.message || err)})`,
      );
      ctx.skip();
    }

    const port = await getFreePort();
    const secret = 'fastapi-verify-shared-jwt-secret-1234';
    const appId = 'my-game-demo';

    const child = spawn(
      venvPython,
      ['-m', 'uvicorn', 'app:app', '--host', '127.0.0.1', '--port', String(port)],
      {
        cwd: path.join(PKG_ROOT, 'examples/fastapi-verify'),
        env: {
          ...process.env,
          JWT_SECRET: secret,
          APP_ID: appId,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    children.push(child);

    // Wait for FastAPI OpenAPI doc endpoint to confirm uvicorn is up
    await waitForHttpOk(`http://127.0.0.1:${port}/openapi.json`, 10_000);

    // 1. Valid framework-issued access token
    const { token: accessToken } = signAccessToken(
      { userId: 42, username: 'Alice', email: 'alice@example.com', isAdmin: false },
      { secret, issuer: appId, ttlSeconds: 3600 },
    );
    const whoamiRes = await fetch(`http://127.0.0.1:${port}/api/game/whoami`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    expect(whoamiRes.status).toBe(200);
    const whoamiBody = (await whoamiRes.json()) as { user_id: string; username: string };
    expect(whoamiBody).toEqual({ user_id: '42', username: 'Alice' });

    // 2. Valid framework-issued per-player match token
    const { token: matchToken } = signMatchToken(
      {
        userId: 42,
        seat: 0,
        matchId: 'm_py_1',
        lobbyId: 'lob_py_1',
        host: { id: 42, username: 'Alice' },
        players: [
          { id: 42, username: 'Alice', seat: 0, kind: 'user' },
          { id: null, username: 'Bot', seat: 1, kind: 'reserved', metadata: { level: 2 } },
        ],
        settings: { quorum: 3 },
      },
      { secret, issuer: appId, ttlSeconds: 3600 },
    );
    const joinRes = await fetch(`http://127.0.0.1:${port}/api/game/join`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${matchToken}` },
    });
    expect(joinRes.status).toBe(200);
    const joinBody = (await joinRes.json()) as {
      user_id: string;
      match_id: string;
      seat: number;
      host: { id: string; username: string };
      players: Array<{ id: string | null; username: string; seat: number; kind: string; metadata?: unknown }>;
      settings: Record<string, unknown>;
    };
    expect(joinBody).toEqual({
      user_id: '42',
      match_id: 'm_py_1',
      seat: 0,
      host: { id: '42', username: 'Alice' },
      players: [
        { id: '42', username: 'Alice', seat: 0, kind: 'user' },
        { id: null, username: 'Bot', seat: 1, kind: 'reserved', metadata: { level: 2 } },
      ],
      settings: { quorum: 3 },
    });

    // Plain equality check: access token `sub` matches match token `players[].id` and `host.id` without casting
    expect(joinBody.players.some((p) => p.id === whoamiBody.user_id)).toBe(true);
    expect(joinBody.host.id === whoamiBody.user_id).toBe(true);
    expect(joinBody.user_id === whoamiBody.user_id).toBe(true);

    // 3. Wrong purpose rejected (match token sent to access-only endpoint)
    const wrongPurpose = await fetch(`http://127.0.0.1:${port}/api/game/whoami`, {
      headers: { Authorization: `Bearer ${matchToken}` },
    });
    expect(wrongPurpose.status).toBe(401);

    // 4. Wrong `iss` rejected (same secret, different appId)
    const { token: foreignToken } = signAccessToken(
      { userId: 42, username: 'Alice', email: 'alice@example.com', isAdmin: false },
      { secret, issuer: 'some-other-game', ttlSeconds: 3600 },
    );
    const wrongIss = await fetch(`http://127.0.0.1:${port}/api/game/whoami`, {
      headers: { Authorization: `Bearer ${foreignToken}` },
    });
    expect(wrongIss.status).toBe(401);
  }, 60_000);
});
