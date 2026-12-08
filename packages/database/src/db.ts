// SQLite for the server: Node's built-in node:sqlite (no native add-on to compile on a phone).
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
export interface Db {
  run(sql: string, params?: unknown[]): void;
  get<T = Record<string, unknown>>(sql: string, params?: unknown[]): T | undefined;
  all<T = Record<string, unknown>>(sql: string, params?: unknown[]): T[];
  transaction<T>(fn: () => T): T;
}

/** Opens (creating if needed) the database file with the safety settings the schema relies on. */
export function openDatabase(path: string): DatabaseSync {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const raw = new DatabaseSync(path);
  raw.exec("PRAGMA foreign_keys = ON");
  raw.exec("PRAGMA busy_timeout = 5000");
  if (path !== ":memory:") raw.exec("PRAGMA journal_mode = WAL");
  return raw;
}

/** The small Db interface the workflow, sync and auth code use. Transactions nest as savepoints. */
export function createSqliteDb(raw: DatabaseSync): Db {
  let depth = 0;
  return {
    run: (sql, params = []) => { raw.prepare(sql).run(...(params as never[])); },
    get: (sql, params = []) => raw.prepare(sql).get(...(params as never[])) as never,
    all: (sql, params = []) => raw.prepare(sql).all(...(params as never[])) as never,
    transaction: (fn) => {
      const name = `sp_${depth}`;
      raw.exec(depth === 0 ? "BEGIN" : `SAVEPOINT ${name}`);
      depth += 1;
      try {
        const result = fn();
        depth -= 1;
        raw.exec(depth === 0 ? "COMMIT" : `RELEASE ${name}`);
        return result;
      } catch (e) {
        depth -= 1;
        raw.exec(depth === 0 ? "ROLLBACK" : `ROLLBACK TO ${name}; RELEASE ${name}`);
        throw e;
      }
    },
  };
}
