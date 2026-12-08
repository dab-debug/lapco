// Applies the numbered SQL files in /migrations to the server database, once each, in order.
// Unlike the phone, the server applies EVERY migration (including the server-only 008).
//
// It records each applied migration with a checksum of the file. If a recorded migration is
// later edited or removed, the server refuses to start rather than run on a database whose
// history no longer matches the files. To change something, add a new migration.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

export interface MigrationResult {
  applied: string[];
  alreadyApplied: number;
}

const NAME = /^(\d{3})_[a-z0-9_]+\.sql$/i;

/** Same transform as scripts/generate-mobile-migrations.mjs: the runner supplies the transaction. */
function bodyOf(sql: string): string {
  return sql
    .replace(/^\s*PRAGMA foreign_keys\s*=\s*ON;\s*/i, "")
    .replace(/^\s*BEGIN TRANSACTION;\s*/i, "")
    .replace(/\s*COMMIT;\s*$/i, "")
    .trim();
}

interface Loaded { version: number; name: string; checksum: string; body: string }

function loadFiles(dir: string): Loaded[] {
  const names = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  if (names.length === 0) throw new Error(`No migration files found in ${dir}`);
  const loaded: Loaded[] = [];
  for (const name of names) {
    const match = NAME.exec(name);
    if (!match) throw new Error(`Migration file name is not NNN_name.sql: ${name}`);
    const text = readFileSync(join(dir, name), "utf8");
    if (text.trim() === "") throw new Error(`Migration ${name} is empty`);
    const body = bodyOf(text);
    if (body === "") throw new Error(`Migration ${name} is empty after removing its transaction wrapper`);
    loaded.push({ version: Number(match[1]), name, checksum: createHash("sha256").update(text).digest("hex"), body });
  }
  loaded.forEach((m, i) => {
    const previous = loaded[i - 1];
    if (previous && m.version === previous.version) throw new Error(`Duplicate migration number ${String(m.version).padStart(3, "0")}`);
    if (m.version !== i + 1) throw new Error(`Migration numbers have a gap: expected ${String(i + 1).padStart(3, "0")} but found ${String(m.version).padStart(3, "0")}`);
  });
  return loaded;
}

export function runMigrations(raw: DatabaseSync, dir: string, options: { now?: () => string } = {}): MigrationResult {
  const files = loadFiles(dir);
  raw.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    checksum TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )`);

  const recorded = raw.prepare("SELECT version, name, checksum FROM schema_migrations ORDER BY version").all() as unknown as Array<{ version: number; name: string; checksum: string }>;
  const byName = new Map(files.map((f) => [f.name, f]));
  for (const row of recorded) {
    const file = byName.get(row.name);
    if (!file) throw new Error(`Migration ${row.name} is recorded as applied but its file is missing`);
    if (file.checksum !== row.checksum) throw new Error(`Migration ${row.name} was changed after it was applied (checksum mismatch); add a new migration instead`);
  }

  const done = new Set(recorded.map((r) => r.name));
  const now = options.now ?? (() => new Date().toISOString());
  const applied: string[] = [];
  for (const file of files) {
    if (done.has(file.name)) continue;
    raw.exec("BEGIN");
    try {
      raw.exec(file.body);
      raw.prepare("INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)").run(file.version, file.name, file.checksum, now());
      raw.exec("COMMIT");
    } catch (e) {
      raw.exec("ROLLBACK");
      throw new Error(`Migration ${file.name} failed: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
    }
    applied.push(file.name);
  }
  return { applied, alreadyApplied: done.size };
}
