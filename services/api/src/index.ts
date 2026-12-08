// Starts the Lapco API server.
//
//   LAPCO_DB_PATH          database file            (default ./data/lapco.db)
//   LAPCO_MIGRATIONS_DIR   folder with 001-008 .sql  (default <repo>/migrations)
//   HOST                   address to listen on     (default 127.0.0.1 - this machine only)
//   PORT                   port                     (default 3000)
//   TRUST_PROXY=1          read the client address from X-Forwarded-For (only behind a reverse proxy)
//
// Tokens travel in a header, so serve this over HTTPS (put a TLS reverse proxy in front) before
// it is reachable from outside this machine.
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createAuthService } from "@biz/auth";
import { createApp } from "./app.js";
import { createSqliteDb, openDatabase } from "@biz/database/db";
import { runMigrations } from "@biz/database/migrations";
import { startServer } from "./http-listener.js";


const env = process.env;
const raw = openDatabase(env["LAPCO_DB_PATH"] ?? "./data/lapco.db");
const migrated = runMigrations(raw, env["LAPCO_MIGRATIONS_DIR"] ?? fileURLToPath(new URL("../../../migrations/", import.meta.url)));
console.log(`Database ready: ${migrated.applied.length} migration(s) applied, ${migrated.alreadyApplied} already in place.`);

const db = createSqliteDb(raw);
const deps = {
  now: () => new Date().toISOString(),
  newId: () => crypto.randomUUID(),
  hash: (s: string) => createHash("sha256").update(s).digest("hex"),
};
const auth = createAuthService(db, { now: deps.now, newId: deps.newId });
const app = createApp({ db, deps, auth, logger: (line) => console.log(line) });

const server = await startServer(app, {
  port: Number(env["PORT"] ?? 3000),
  host: env["HOST"] ?? "127.0.0.1",
  trustProxy: env["TRUST_PROXY"] === "1",
});
console.log(`Lapco API listening on ${server.url}`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void server.close().then(() => { raw.close(); process.exit(0); });
  });
}
