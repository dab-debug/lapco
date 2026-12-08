// Shared test helpers: real SQLite (node:sqlite) with migrations 001-008 applied the same
// way the mobile app applies them (scripts/generate-mobile-migrations.mjs strips the
// outer PRAGMA/BEGIN/COMMIT, then each migration runs in its own transaction, foreign keys ON).
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Db, Deps } from "./workflow.js";

const HERE = fileURLToPath(new URL(".", import.meta.url));
/** Set MIGRATIONS_DIR to the folder holding 001-008; otherwise <repo>/migrations is tried. */
const DIRS = [process.env["MIGRATIONS_DIR"] ?? "", `${HERE}../../../migrations/`, "./migrations/"];

export const MIGRATION_FILES = [
  "001_initial_schema.sql",
  "002_integrity_and_sync_triggers.sql",
  "003_order_fulfilment_surveys_disputes_refunds.sql",
  "004_sync_outbox_reliability.sql",
  "005_audit_actor_roles.sql",
  "006_close_acceptance_gaps.sql",
  "007_rejected_order_resolution.sql",
  "008_auth_accounts.sql",
] as const;

export function sqlOf(file: string): string {
  const dir = DIRS.map((d) => (d === "" || d.endsWith("/") ? d : `${d}/`)).find((d) => d !== "" && existsSync(d + file));
  if (!dir) throw new Error(`migration not found: ${file} (set MIGRATIONS_DIR)`);
  return readFileSync(dir + file, "utf8");
}

/** Exactly the transform in scripts/generate-mobile-migrations.mjs. */
export function bundlerSql(sql: string): string {
  return sql
    .replace(/^\s*PRAGMA foreign_keys\s*=\s*ON;\s*/i, "")
    .replace(/^\s*BEGIN TRANSACTION;\s*/i, "")
    .replace(/\s*COMMIT;\s*$/i, "")
    .trim();
}

export function applyMigration(raw: DatabaseSync, file: string): void {
  const sql = bundlerSql(sqlOf(file));
  raw.exec("BEGIN");
  try {
    raw.exec(sql);
    raw.exec("COMMIT");
  } catch (e) {
    raw.exec("ROLLBACK");
    throw e;
  }
}

/** A database migrated up to (and including) the first `upTo` migrations. */
export function rawDb(upTo: number = MIGRATION_FILES.length): DatabaseSync {
  const raw = new DatabaseSync(":memory:");
  raw.exec("PRAGMA foreign_keys = ON");
  for (const f of MIGRATION_FILES.slice(0, upTo)) applyMigration(raw, f);
  return raw;
}

/** Re-entrant transactions: the outermost is BEGIN/COMMIT, nested ones are savepoints. */
export function adapt(raw: DatabaseSync): Db {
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
        const r = fn();
        depth -= 1;
        raw.exec(depth === 0 ? "COMMIT" : `RELEASE ${name}`);
        return r;
      } catch (e) {
        depth -= 1;
        raw.exec(depth === 0 ? "ROLLBACK" : `ROLLBACK TO ${name}; RELEASE ${name}`);
        throw e;
      }
    },
  };
}

export function freshDb(): Db {
  return adapt(rawDb());
}

export function makeDeps(): Deps {
  let n = 0;
  return {
    now: () => "2026-12-04T10:00:00.000Z",
    newId: () => `id-${++n}`,
    hash: (s) => createHash("sha256").update(s).digest("hex"),
  };
}
