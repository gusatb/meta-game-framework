import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type SqlParam = string | number | bigint | Uint8Array | null;

export interface RunResult {
  changes: number | bigint;
  lastInsertRowid: number | bigint;
}

export interface StatementLike {
  get(...params: SqlParam[]): unknown;
  all(...params: SqlParam[]): unknown[];
  run(...params: SqlParam[]): RunResult;
}

/**
 * Minimal synchronous SQLite driver interface.
 * Matches Node 22's built-in `node:sqlite` `DatabaseSync` and can be wrapped
 * around `better-sqlite3` with zero call-site changes.
 */
export interface DatabaseLike {
  exec(sql: string): void;
  prepare(sql: string): StatementLike;
  close(): void;
}

export interface SqliteDb {
  readonly raw: DatabaseLike;
  readonly ownsHandle: boolean;
  exec(sql: string): void;
  get<T = Record<string, unknown>>(sql: string, ...params: SqlParam[]): T | undefined;
  all<T = Record<string, unknown>>(sql: string, ...params: SqlParam[]): T[];
  run(sql: string, ...params: SqlParam[]): RunResult;
  transaction<T>(fn: () => T): T;
  close(): void;
}

export function openSqliteDb(opts: { db?: DatabaseLike; dataDir: string; fileName?: string }): SqliteDb {
  let raw: DatabaseLike;
  let ownsHandle = false;

  if (opts.db) {
    raw = opts.db;
    ownsHandle = false;
    raw.exec('PRAGMA foreign_keys = ON;');
  } else {
    const fileName = opts.fileName ?? 'meta.db';
    const fullPath = fileName === ':memory:' ? ':memory:' : path.join(opts.dataDir, fileName);
    if (fullPath !== ':memory:') {
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    }
    raw = new DatabaseSync(fullPath);
    ownsHandle = true;
    raw.exec('PRAGMA journal_mode = WAL;');
    raw.exec('PRAGMA foreign_keys = ON;');
    raw.exec('PRAGMA busy_timeout = 5000;');
    raw.exec('PRAGMA synchronous = NORMAL;');
  }

  let txDepth = 0;

  return {
    raw,
    ownsHandle,
    exec(sql: string): void {
      raw.exec(sql);
    },
    get<T = Record<string, unknown>>(sql: string, ...params: SqlParam[]): T | undefined {
      return raw.prepare(sql).get(...params) as T | undefined;
    },
    all<T = Record<string, unknown>>(sql: string, ...params: SqlParam[]): T[] {
      return raw.prepare(sql).all(...params) as T[];
    },
    run(sql: string, ...params: SqlParam[]): RunResult {
      return raw.prepare(sql).run(...params);
    },
    transaction<T>(fn: () => T): T {
      const savepoint = txDepth > 0 ? `meta_sp_${txDepth}` : null;
      txDepth += 1;
      try {
        if (savepoint) {
          raw.exec(`SAVEPOINT ${savepoint};`);
        } else {
          raw.exec('BEGIN IMMEDIATE;');
        }
        const result = fn();
        if (savepoint) {
          raw.exec(`RELEASE SAVEPOINT ${savepoint};`);
        } else {
          raw.exec('COMMIT;');
        }
        return result;
      } catch (err) {
        try {
          if (savepoint) {
            raw.exec(`ROLLBACK TO SAVEPOINT ${savepoint};`);
            raw.exec(`RELEASE SAVEPOINT ${savepoint};`);
          } else {
            raw.exec('ROLLBACK;');
          }
        } catch {
          // ignore secondary rollback errors
        }
        throw err;
      } finally {
        txDepth -= 1;
      }
    },
    close(): void {
      if (ownsHandle) {
        raw.close();
      }
    },
  };
}
