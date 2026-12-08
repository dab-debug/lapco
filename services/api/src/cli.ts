// Command-line tools for the server. Run with:  pnpm --filter @biz/api owner -- --username founder
//
//   create-owner --username <name> [--name <display name>]
//       Creates the very first owner. The password is read from the LAPCO_OWNER_PASSWORD
//       environment variable so it never lands in shell history or a process list:
//           read -s LAPCO_OWNER_PASSWORD; export LAPCO_OWNER_PASSWORD
import { pathToFileURL } from "node:url";
import { AuthError, createAuthService, type AuthService } from "@biz/auth";
import { createSqliteDb, openDatabase } from "@biz/database/db";
import { runMigrations } from "@biz/database/migrations";

import { fileURLToPath } from "node:url";

export interface CliContext {
  auth: AuthService;
  env: Record<string, string | undefined>;
  out(line: string): void;
  err(line: string): void;
}

const USAGE = [
  "Usage: create-owner --username <name> [--name <display name>]",
  "  The password is read from the LAPCO_OWNER_PASSWORD environment variable.",
].join("\n");

function flags(args: string[]): Map<string, string> | null {
  const found = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i];
    const value = args[i + 1];
    if (key === undefined || !key.startsWith("--") || value === undefined || value.startsWith("--")) return null;
    found.set(key.slice(2), value);
  }
  return found;
}

/** Returns the process exit code: 0 ok, 1 could not do it, 2 wrong usage. */
export async function runCli(argv: string[], c: CliContext): Promise<number> {
  const [command, ...rest] = argv;
  const parsed = flags(rest);
  const username = parsed?.get("username");
  if (command !== "create-owner" || parsed === null || username === undefined) {
    c.err(USAGE);
    return 2;
  }
  const password = c.env["LAPCO_OWNER_PASSWORD"];
  if (password === undefined || password === "") {
    c.err("Set the LAPCO_OWNER_PASSWORD environment variable first (read -s LAPCO_OWNER_PASSWORD; export LAPCO_OWNER_PASSWORD).");
    return 1;
  }
  try {
    const owner = await c.auth.bootstrapOwner({ username, displayName: parsed.get("name") ?? username, password });
    c.out(`Created the owner "${owner.username}". Sign in with that username and the password you set.`);
    return 0;
  } catch (e) {
    if (e instanceof AuthError) {
      c.err(`Cannot create the owner: ${e.message}`);
      return 1;
    }
    throw e;
  }
}

async function main(): Promise<void> {
  const raw = openDatabase(process.env["LAPCO_DB_PATH"] ?? "./data/lapco.db");
  runMigrations(raw, process.env["LAPCO_MIGRATIONS_DIR"] ?? fileURLToPath(new URL("../../../migrations/", import.meta.url)));
  const db = createSqliteDb(raw);
  const auth = createAuthService(db, { now: () => new Date().toISOString(), newId: () => crypto.randomUUID() });
  const code = await runCli(process.argv.slice(2), { auth, env: process.env, out: console.log, err: console.error });
  raw.close();
  process.exit(code);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) void main();
