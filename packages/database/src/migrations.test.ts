// The server's migration runner. Unlike the phone, the server applies EVERY migration (001-008).
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { runMigrations } from "./migrations.js";
const MIGRATIONS_DIR = process.env["MIGRATIONS_DIR"] ?? fileURLToPath(new URL("../../../migrations/", import.meta.url));

const memory = () => { const raw = new DatabaseSync(":memory:"); raw.exec("PRAGMA foreign_keys = ON"); return raw; };
const rows = (raw: DatabaseSync, sql: string): unknown => JSON.parse(JSON.stringify(raw.prepare(sql).all()));
function tempDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "mig-"));
  for (const [name, sql] of Object.entries(files)) writeFileSync(join(dir, name), sql);
  return dir;
}
const wrap = (sql: string) => `PRAGMA foreign_keys = ON;\nBEGIN TRANSACTION;\n${sql}\nCOMMIT;\n`;

test("a new database gets every migration, recorded with its checksum", () => {
  const raw = memory();
  const result = runMigrations(raw, MIGRATIONS_DIR);
  assert.equal(result.applied.length, 8);
  assert.equal(result.alreadyApplied, 0);
  const history = rows(raw, "SELECT version, name, checksum FROM schema_migrations ORDER BY version") as Array<{ version: number; name: string; checksum: string }>;
  assert.equal(history.length, 8);
  assert.equal(history[0]!.version, 1);
  assert.equal(history[7]!.name, "008_auth_accounts.sql");
  const expected = createHash("sha256").update(readFileSync(join(MIGRATIONS_DIR, history[7]!.name), "utf8")).digest("hex");
  assert.equal(history[7]!.checksum, expected);
  assert.deepEqual(rows(raw, "SELECT name FROM sqlite_master WHERE name = 'staff_accounts'"), [{ name: "staff_accounts" }]);
  assert.deepEqual(rows(raw, "PRAGMA foreign_key_check"), []);
});

test("running again does nothing", () => {
  const raw = memory();
  runMigrations(raw, MIGRATIONS_DIR);
  const again = runMigrations(raw, MIGRATIONS_DIR);
  assert.deepEqual([again.applied.length, again.alreadyApplied], [0, 8]);
});

test("only the new migrations are applied to an existing database", () => {
  const dir = tempDir({ "001_a.sql": wrap("CREATE TABLE a (id INTEGER);"), "002_b.sql": wrap("CREATE TABLE b (id INTEGER);") });
  const raw = memory();
  runMigrations(raw, dir);
  writeFileSync(join(dir, "003_c.sql"), wrap("CREATE TABLE c (id INTEGER);"));
  const r = runMigrations(raw, dir);
  assert.deepEqual([r.applied, r.alreadyApplied], [["003_c.sql"], 2]);
});

test("a recorded migration that was edited afterwards stops the server", () => {
  const dir = tempDir({ "001_a.sql": wrap("CREATE TABLE a (id INTEGER);") });
  const raw = memory();
  runMigrations(raw, dir);
  writeFileSync(join(dir, "001_a.sql"), wrap("CREATE TABLE a (id INTEGER, sneaky TEXT);"));
  assert.throws(() => runMigrations(raw, dir), /001_a\.sql.*changed/i);
});

test("a recorded migration whose file disappeared stops the server", () => {
  const dir = tempDir({ "001_a.sql": wrap("CREATE TABLE a (id INTEGER);"), "002_b.sql": wrap("CREATE TABLE b (id INTEGER);") });
  const raw = memory();
  runMigrations(raw, dir);
  const only = tempDir({ "001_a.sql": wrap("CREATE TABLE a (id INTEGER);") });
  assert.throws(() => runMigrations(raw, only), /002_b\.sql.*missing/i);
});

test("gaps, duplicates and badly named files are refused before anything runs", () => {
  const gap = tempDir({ "001_a.sql": wrap("CREATE TABLE a (id INTEGER);"), "003_c.sql": wrap("CREATE TABLE c (id INTEGER);") });
  assert.throws(() => runMigrations(memory(), gap), /gap|sequence/i);
  const dup = tempDir({ "001_a.sql": wrap("CREATE TABLE a (id INTEGER);"), "001_b.sql": wrap("CREATE TABLE b (id INTEGER);") });
  assert.throws(() => runMigrations(memory(), dup), /duplicate/i);
  const empty = tempDir({ "001_a.sql": "   \n" });
  assert.throws(() => runMigrations(memory(), empty), /empty/i);
  const none = tempDir({});
  assert.throws(() => runMigrations(memory(), none), /no migration files/i);
});

test("a failing migration rolls back completely and is not recorded; earlier ones stay", () => {
  const dir = tempDir({
    "001_a.sql": wrap("CREATE TABLE a (id INTEGER);"),
    "002_bad.sql": wrap("CREATE TABLE b (id INTEGER);\nINSERT INTO does_not_exist VALUES (1);"),
  });
  const raw = memory();
  assert.throws(() => runMigrations(raw, dir), /002_bad\.sql/);
  assert.deepEqual(rows(raw, "SELECT name FROM schema_migrations"), [{ name: "001_a.sql" }]);
  assert.deepEqual(rows(raw, "SELECT name FROM sqlite_master WHERE name = 'b'"), []);
});
