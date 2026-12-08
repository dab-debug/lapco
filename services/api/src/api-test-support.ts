// Shared helpers for the API tests: a real in-memory SQLite database migrated with the real
// migration runner, a controllable clock, and a ready-made app context.
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createAuthService } from "@biz/auth";
import type { Deps } from "@biz/sync/server";
import { createSqliteDb } from "@biz/database/db";
import { runMigrations } from "@biz/database/migrations";

import type { AppContext, HttpRequest } from "./app.js";

/** Set MIGRATIONS_DIR to the folder holding 001-008; otherwise <repo>/migrations is used. */
export const MIGRATIONS_DIR = process.env["MIGRATIONS_DIR"] ?? fileURLToPath(new URL("../../../migrations/", import.meta.url));
export const T = "2026-12-04T10:00:00.000Z";
const FAST = { N: 1024, r: 8, p: 1 }; // cheap password hashing, tests only

export function makeContext(over: Partial<AppContext> = {}) {
  const raw = new DatabaseSync(":memory:");
  raw.exec("PRAGMA foreign_keys = ON");
  runMigrations(raw, MIGRATIONS_DIR);
  const db = createSqliteDb(raw);
  let clock = Date.parse(T);
  let n = 0;
  const deps: Deps = {
    now: () => new Date(clock).toISOString(),
    newId: () => `id-${++n}`,
    hash: (s) => createHash("sha256").update(s).digest("hex"),
  };
  const auth = createAuthService(db, { now: deps.now, newId: deps.newId }, { scrypt: FAST });
  db.run("INSERT INTO products(id,name,opening_quantity,selling_price,created_at,updated_at) VALUES('p1','Titus',100,100000,?,?)", [T, T]);
  const logs: string[] = [];
  const ctx: AppContext = { db, deps, auth, logger: (l) => logs.push(l), ...over };
  return { raw, db, deps, auth, ctx, logs, advance: (ms: number) => { clock += ms; } };
}

export function request(method: string, path: string, o: { token?: string; body?: unknown; rawBody?: string; headers?: Record<string, string>; ip?: string } = {}): HttpRequest {
  const body = o.rawBody ?? (o.body === undefined ? "" : JSON.stringify(o.body));
  const headers: Record<string, string | undefined> = { ...(body !== "" ? { "content-type": "application/json" } : {}), ...(o.headers ?? {}) };
  if (o.token !== undefined) headers["authorization"] = `Bearer ${o.token}`;
  return { method, path, headers, body, ip: o.ip ?? "10.0.0.1" };
}

export const json = (r: { body: string }): Record<string, unknown> => JSON.parse(r.body) as Record<string, unknown>;
