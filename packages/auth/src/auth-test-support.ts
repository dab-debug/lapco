// Test helper for packages/auth: a real SQLite database (node:sqlite) with only the
// accounts migration, applied the same way the app's migration runner applies SQL.
import { DatabaseSync } from "node:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { AuthDb } from "./auth.js";

const HERE = fileURLToPath(new URL(".", import.meta.url));
/** Set MIGRATIONS_DIR to the folder holding 008; otherwise <repo>/migrations is tried. */
const DIRS = [process.env["MIGRATIONS_DIR"] ?? "", `${HERE}../../../migrations/`, "./migrations/"];
const FILE = "008_auth_accounts.sql";

export function freshAuthDb(): AuthDb {
  const dir = DIRS.map((d) => (d === "" || d.endsWith("/") ? d : `${d}/`)).find((d) => d !== "" && existsSync(d + FILE));
  if (!dir) throw new Error(`migration not found: ${FILE} (set MIGRATIONS_DIR)`);
  const sql = readFileSync(dir + FILE, "utf8")
    .replace(/^\s*PRAGMA foreign_keys\s*=\s*ON;\s*/i, "")
    .replace(/^\s*BEGIN TRANSACTION;\s*/i, "")
    .replace(/\s*COMMIT;\s*$/i, "")
    .trim();

  const raw = new DatabaseSync(":memory:");
  raw.exec("PRAGMA foreign_keys = ON");
  raw.exec("BEGIN");
  raw.exec(sql);
  raw.exec("COMMIT");

  let depth = 0;
  return {
    run: (q, params = []) => { raw.prepare(q).run(...(params as never[])); },
    get: (q, params = []) => raw.prepare(q).get(...(params as never[])) as never,
    all: (q, params = []) => raw.prepare(q).all(...(params as never[])) as never,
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

