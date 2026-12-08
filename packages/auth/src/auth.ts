// Lapco V3 staff sign-in. SERVER ONLY: it handles password hashes, so it must never be
// bundled into the mobile app. The phone only ever holds a token.
//
//  - passwords: salted scrypt; the plaintext is never stored or logged
//  - tokens: 32 random bytes; only a SHA-256 hash is stored, so a copied database cannot be replayed
//  - role: read from the account on every request, so a role change applies immediately
//  - sign-in: wrong password and unknown user look identical; 5 wrong tries lock the account for 15 minutes
//  - administration: owner only; there is always at least one active owner
import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";

export const STAFF_ROLES = ["owner", "ceo", "manager", "cashier", "accounts", "sales", "worker"] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];

/** Same shape as the Db used by the workflow layer, so one database object serves both. */
export interface AuthDb {
  run(sql: string, params?: unknown[]): void;
  get<T = Record<string, unknown>>(sql: string, params?: unknown[]): T | undefined;
  all<T = Record<string, unknown>>(sql: string, params?: unknown[]): T[];
  transaction<T>(fn: () => T): T;
}

export interface AuthDeps {
  now(): string;
  newId(): string;
}

export interface ScryptParams { N: number; r: number; p: number }

export interface AuthOptions {
  /** How long a token works. Default 7 days. */
  sessionTtlMs?: number;
  /** Wrong passwords before a lock. Default 5. */
  maxFailedAttempts?: number;
  /** How long a lock lasts. Default 15 minutes. */
  lockMs?: number;
  /** Password hashing cost. Default N=16384, r=8, p=1. */
  scrypt?: ScryptParams;
}

/** The signed-in person. Structurally a valid workflow Actor ({ id, role }). */
export interface AuthActor {
  id: string;
  role: StaffRole;
  displayName: string;
}

export type AuthErrorCode =
  | "invalid_credentials" | "account_disabled" | "locked" | "forbidden"
  | "weak_password" | "invalid_input" | "not_found" | "conflict" | "last_owner";

export class AuthError extends Error {
  code: AuthErrorCode;
  retryAfterMs: number | null;
  constructor(code: AuthErrorCode, message: string, retryAfterMs: number | null = null) {
    super(message);
    this.name = "AuthError";
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface AccountSummary {
  id: string;
  username: string;
  displayName: string;
  role: StaffRole;
  status: "active" | "disabled";
  lockedUntil: string | null;
}

// ---------------------------------------------------------------- passwords
const DEFAULT_SCRYPT: ScryptParams = { N: 16384, r: 8, p: 1 };
const MAX_MEMORY = 64 * 1024 * 1024;
const COMMON_PASSWORDS: ReadonlySet<string> = new Set([
  "password", "password1", "12345678", "123456789", "1234567890", "qwertyui", "qwerty123", "iloveyou", "lapco123",
]);

function scryptAsync(password: string, salt: Buffer, params: ScryptParams): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password.normalize("NFKC"), salt, 32, { ...params, maxmem: MAX_MEMORY }, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}

async function hashPassword(password: string, params: ScryptParams): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, params);
  return `scrypt$${params.N}$${params.r}$${params.p}$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

/** Reads the cost from the stored hash, but refuses absurd values from a corrupted record. */
function parseHash(stored: string): { params: ScryptParams; salt: Buffer; key: Buffer } | null {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return null;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const saltText = parts[4];
  const keyText = parts[5];
  if (saltText === undefined || keyText === undefined) return null;
  const sane =
    Number.isInteger(N) && N >= 1024 && (N & (N - 1)) === 0 &&
    Number.isInteger(r) && r >= 1 && r <= 16 &&
    Number.isInteger(p) && p >= 1 && p <= 4 &&
    128 * N * r <= MAX_MEMORY;
  if (!sane) return null;
  const salt = Buffer.from(saltText, "base64url");
  const key = Buffer.from(keyText, "base64url");
  return salt.length > 0 && key.length === 32 ? { params: { N, r, p }, salt, key } : null;
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parsed = parseHash(stored);
  if (!parsed) return false;
  const candidate = await scryptAsync(password, parsed.salt, parsed.params);
  return candidate.length === parsed.key.length && timingSafeEqual(candidate, parsed.key);
}

function checkPassword(password: unknown, username: string): asserts password is string {
  if (typeof password !== "string") throw new AuthError("weak_password", "Password is required");
  if (password.length < 8) throw new AuthError("weak_password", "Use at least 8 characters");
  if (password.length > 128) throw new AuthError("weak_password", "Use at most 128 characters");
  const lower = password.toLowerCase();
  if (COMMON_PASSWORDS.has(lower) || /^(.)\1+$/.test(password)) throw new AuthError("weak_password", "That password is too easy to guess");
  if (username.length >= 3 && lower.includes(username)) throw new AuthError("weak_password", "The password must not contain the username");
}

// ------------------------------------------------------------------- misc
const USERNAME = /^[a-z0-9._-]{3,32}$/;
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;
const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");
const normalizeUsername = (u: unknown): string => (typeof u === "string" ? u.trim().toLowerCase() : "");
const blank = (s: unknown): boolean => typeof s !== "string" || s.trim().length === 0;
const BAD_LOGIN = "Wrong username or password";

interface AccountRow {
  id: string; username: string; display_name: string; role: StaffRole; password_hash: string;
  status: "active" | "disabled"; failed_attempts: number; locked_until: string | null;
}

type EventName =
  | "owner_bootstrapped" | "account_created" | "account_disabled" | "account_enabled" | "role_changed"
  | "sign_in_succeeded" | "sign_in_failed" | "account_locked" | "signed_out" | "sessions_revoked"
  | "password_changed" | "password_reset";

export function createAuthService(db: AuthDb, deps: AuthDeps, options: AuthOptions = {}) {
  const ttlMs = options.sessionTtlMs ?? 7 * 24 * 60 * 60 * 1000;
  const maxFailed = options.maxFailedAttempts ?? 5;
  const lockMs = options.lockMs ?? 15 * 60 * 1000;
  const params = options.scrypt ?? DEFAULT_SCRYPT;
  const plus = (iso: string, ms: number): string => new Date(Date.parse(iso) + ms).toISOString();

  let dummy: Promise<string> | null = null;
  const dummyHash = (): Promise<string> => (dummy ??= hashPassword(randomBytes(16).toString("hex"), params));

  function log(event: EventName, f: { accountId?: string | null; usernameAttempted?: string | null; actorId?: string | null; detail?: string | null }): void {
    db.run(
      "INSERT INTO auth_events (id, account_id, username_attempted, event, actor_id, detail, created_at) VALUES (?,?,?,?,?,?,?)",
      [deps.newId(), f.accountId ?? null, f.usernameAttempted?.slice(0, 64) ?? null, event, f.actorId ?? null, f.detail ?? null, deps.now()],
    );
  }

  const accountById = (id: string): AccountRow | undefined =>
    db.get<AccountRow>("SELECT * FROM staff_accounts WHERE id = ?", [id]);

  function revokeAll(accountId: string, reason: string): number {
    const open = db.get<{ c: number }>("SELECT COUNT(*) AS c FROM auth_sessions WHERE account_id = ? AND revoked_at IS NULL", [accountId])!.c;
    db.run("UPDATE auth_sessions SET revoked_at = ?, revoked_reason = ? WHERE account_id = ? AND revoked_at IS NULL", [deps.now(), reason, accountId]);
    return open;
  }

  /** Only a currently active owner may administer accounts; the stored account is checked, not the caller's copy. */
  function requireOwner(actor: { id: string }): void {
    const row = db.get<{ role: string; status: string }>("SELECT role, status FROM staff_accounts WHERE id = ?", [actor.id]);
    if (!row || row.role !== "owner" || row.status !== "active") throw new AuthError("forbidden", "Only an owner can do that");
  }

  function guard<T>(fn: () => T): T {
    try {
      return db.transaction(fn);
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      if (/UNIQUE constraint failed: staff_accounts\.username/.test(m)) throw new AuthError("conflict", "That username is taken");
      if (/last active owner/.test(m)) throw new AuthError("last_owner", "There must always be at least one active owner");
      throw e;
    }
  }

  function wouldRemoveLastOwner(target: AccountRow): boolean {
    if (target.role !== "owner" || target.status !== "active") return false;
    return db.get<{ c: number }>("SELECT COUNT(*) AS c FROM staff_accounts WHERE role = 'owner' AND status = 'active' AND id <> ?", [target.id])!.c === 0;
  }

  function validateNew(input: { username: string; displayName: string; role: StaffRole; password: string }): string {
    const username = normalizeUsername(input.username);
    if (!USERNAME.test(username)) throw new AuthError("invalid_input", "Usernames are 3-32 letters, digits, dots, dashes or underscores");
    if (blank(input.displayName)) throw new AuthError("invalid_input", "A display name is required");
    if (!(STAFF_ROLES as readonly string[]).includes(input.role)) throw new AuthError("invalid_input", "Unknown role");
    checkPassword(input.password, username);
    return username;
  }

  function insertAccount(username: string, displayName: string, role: StaffRole, hash: string, createdBy: string | null): string {
    const id = deps.newId();
    const now = deps.now();
    db.run(
      `INSERT INTO staff_accounts (id, username, display_name, role, password_hash, status, failed_attempts,
         password_changed_at, created_by, created_at, updated_at) VALUES (?,?,?,?,?,'active',0,?,?,?,?)`,
      [id, username, displayName.trim(), role, hash, now, createdBy, now, now],
    );
    return id;
  }

  /** Records a wrong password; locks the account when the limit is reached. */
  function recordFailure(account: AccountRow, detail: string): void {
    guard(() => {
      const now = deps.now();
      db.run("UPDATE staff_accounts SET failed_attempts = failed_attempts + 1, updated_at = ? WHERE id = ?", [now, account.id]);
      const attempts = db.get<{ f: number }>("SELECT failed_attempts AS f FROM staff_accounts WHERE id = ?", [account.id])!.f;
      log("sign_in_failed", { accountId: account.id, usernameAttempted: account.username, detail });
      if (attempts >= maxFailed) {
        db.run("UPDATE staff_accounts SET failed_attempts = 0, locked_until = ?, updated_at = ? WHERE id = ?", [plus(now, lockMs), now, account.id]);
        log("account_locked", { accountId: account.id, usernameAttempted: account.username, detail: `locked for ${lockMs / 60000} minutes` });
      }
    });
  }

  return {
    /** Creates the very first owner. Refused once any account exists. */
    async bootstrapOwner(input: { username: string; displayName: string; password: string }) {
      const username = validateNew({ ...input, role: "owner" });
      const hash = await hashPassword(input.password, params);
      return guard(() => {
        if (db.get<{ c: number }>("SELECT COUNT(*) AS c FROM staff_accounts")!.c > 0) throw new AuthError("conflict", "Accounts already exist");
        const id = insertAccount(username, input.displayName, "owner", hash, null);
        log("owner_bootstrapped", { accountId: id, usernameAttempted: username });
        return { id, username, role: "owner" as StaffRole };
      });
    },

    async createAccount(actor: { id: string }, input: { username: string; displayName: string; role: StaffRole; password: string }) {
      requireOwner(actor);
      const username = validateNew(input);
      const hash = await hashPassword(input.password, params);
      return guard(() => {
        requireOwner(actor);
        const id = insertAccount(username, input.displayName, input.role, hash, actor.id);
        log("account_created", { accountId: id, actorId: actor.id, detail: `role ${input.role}` });
        return { id, username, role: input.role };
      });
    },

    async signIn(input: { username: string; password: string; deviceId?: string }) {
      const username = normalizeUsername(input.username);
      const password = typeof input.password === "string" ? input.password : "";
      const account = USERNAME.test(username)
        ? db.get<AccountRow>("SELECT * FROM staff_accounts WHERE username = ?", [username])
        : undefined;

      if (!account) {
        await verifyPassword(password, await dummyHash()); // same work as a real check
        guard(() => log("sign_in_failed", { usernameAttempted: username, detail: "unknown user" }));
        throw new AuthError("invalid_credentials", BAD_LOGIN);
      }

      const now = deps.now();
      if (account.locked_until !== null && account.locked_until > now) {
        guard(() => log("sign_in_failed", { accountId: account.id, usernameAttempted: username, detail: "account is locked" }));
        throw new AuthError("locked", "Too many wrong attempts. Try again later.", Date.parse(account.locked_until) - Date.parse(now));
      }

      if (!(await verifyPassword(password, account.password_hash))) {
        recordFailure(account, "wrong password");
        throw new AuthError("invalid_credentials", BAD_LOGIN);
      }
      if (account.status !== "active") {
        guard(() => log("sign_in_failed", { accountId: account.id, usernameAttempted: username, detail: "account is disabled" }));
        throw new AuthError("account_disabled", "This account has been disabled");
      }

      const token = randomBytes(32).toString("base64url");
      const expiresAt = plus(deps.now(), ttlMs);
      guard(() => {
        db.run("UPDATE staff_accounts SET failed_attempts = 0, locked_until = NULL, updated_at = ? WHERE id = ?", [deps.now(), account.id]);
        db.run(
          "INSERT INTO auth_sessions (id, account_id, token_hash, device_id, created_at, expires_at) VALUES (?,?,?,?,?,?)",
          [deps.newId(), account.id, sha256(token), input.deviceId ?? null, deps.now(), expiresAt],
        );
        log("sign_in_succeeded", { accountId: account.id, usernameAttempted: username, detail: input.deviceId ? `device ${input.deviceId}` : null });
      });
      const actor: AuthActor = { id: account.id, role: account.role, displayName: account.display_name };
      return { token, expiresAt, actor };
    },

    /** The signed-in person for a token, or null. Cheap enough to call on every request. */
    authenticate(token: unknown): AuthActor | null {
      if (typeof token !== "string" || !TOKEN_SHAPE.test(token)) return null;
      const row = db.get<{
        sid: string; expires_at: string; revoked_at: string | null; last_used_at: string | null;
        id: string; role: StaffRole; display_name: string; status: string;
      }>(
        `SELECT s.id AS sid, s.expires_at, s.revoked_at, s.last_used_at, a.id, a.role, a.display_name, a.status
         FROM auth_sessions s JOIN staff_accounts a ON a.id = s.account_id WHERE s.token_hash = ?`,
        [sha256(token)],
      );
      const now = deps.now();
      if (!row || row.revoked_at !== null || row.expires_at <= now || row.status !== "active") return null;
      if (row.last_used_at === null || Date.parse(now) - Date.parse(row.last_used_at) >= 60_000) {
        db.run("UPDATE auth_sessions SET last_used_at = ? WHERE id = ?", [now, row.sid]);
      }
      return { id: row.id, role: row.role, displayName: row.display_name };
    },

    /** Ends one session. Returns false if it was already over or unknown. */
    signOut(token: unknown): boolean {
      if (typeof token !== "string" || !TOKEN_SHAPE.test(token)) return false;
      return guard(() => {
        const s = db.get<{ id: string; account_id: string }>("SELECT id, account_id FROM auth_sessions WHERE token_hash = ? AND revoked_at IS NULL", [sha256(token)]);
        if (!s) return false;
        db.run("UPDATE auth_sessions SET revoked_at = ?, revoked_reason = 'signed out' WHERE id = ?", [deps.now(), s.id]);
        log("signed_out", { accountId: s.account_id, actorId: s.account_id });
        return true;
      });
    },

    async changePassword(actor: { id: string }, oldPassword: string, newPassword: string) {
      const account = accountById(actor.id);
      if (!account || account.status !== "active") throw new AuthError("forbidden", "Sign in again");
      if (account.locked_until !== null && account.locked_until > deps.now()) {
        throw new AuthError("locked", "Too many wrong attempts. Try again later.", Date.parse(account.locked_until) - Date.parse(deps.now()));
      }
      if (!(await verifyPassword(typeof oldPassword === "string" ? oldPassword : "", account.password_hash))) {
        recordFailure(account, "wrong current password while changing password");
        throw new AuthError("invalid_credentials", BAD_LOGIN);
      }
      checkPassword(newPassword, account.username);
      const hash = await hashPassword(newPassword, params);
      guard(() => {
        const now = deps.now();
        db.run("UPDATE staff_accounts SET password_hash = ?, password_changed_at = ?, failed_attempts = 0, locked_until = NULL, updated_at = ? WHERE id = ?", [hash, now, now, account.id]);
        revokeAll(account.id, "password changed");
        log("password_changed", { accountId: account.id, actorId: account.id });
      });
    },

    async resetPassword(actor: { id: string }, accountId: string, newPassword: string) {
      requireOwner(actor);
      const target = accountById(accountId) ?? (() => { throw new AuthError("not_found", "No such account"); })();
      checkPassword(newPassword, target.username);
      const hash = await hashPassword(newPassword, params);
      guard(() => {
        requireOwner(actor);
        const now = deps.now();
        db.run("UPDATE staff_accounts SET password_hash = ?, password_changed_at = ?, failed_attempts = 0, locked_until = NULL, updated_at = ? WHERE id = ?", [hash, now, now, target.id]);
        revokeAll(target.id, "password reset by owner");
        log("password_reset", { accountId: target.id, actorId: actor.id });
      });
    },

    async disableAccount(actor: { id: string }, accountId: string, reason: string) {
      requireOwner(actor);
      if (blank(reason)) throw new AuthError("invalid_input", "A reason is required");
      const target = accountById(accountId);
      if (!target) throw new AuthError("not_found", "No such account");
      if (wouldRemoveLastOwner(target)) throw new AuthError("last_owner", "There must always be at least one active owner");
      guard(() => {
        db.run("UPDATE staff_accounts SET status = 'disabled', updated_at = ? WHERE id = ?", [deps.now(), target.id]);
        revokeAll(target.id, "account disabled");
        log("account_disabled", { accountId: target.id, actorId: actor.id, detail: reason.trim() });
      });
    },

    async enableAccount(actor: { id: string }, accountId: string) {
      requireOwner(actor);
      const target = accountById(accountId);
      if (!target) throw new AuthError("not_found", "No such account");
      guard(() => {
        db.run("UPDATE staff_accounts SET status = 'active', failed_attempts = 0, locked_until = NULL, updated_at = ? WHERE id = ?", [deps.now(), target.id]);
        log("account_enabled", { accountId: target.id, actorId: actor.id });
      });
    },

    async changeRole(actor: { id: string }, accountId: string, role: StaffRole) {
      requireOwner(actor);
      if (!(STAFF_ROLES as readonly string[]).includes(role)) throw new AuthError("invalid_input", "Unknown role");
      const target = accountById(accountId);
      if (!target) throw new AuthError("not_found", "No such account");
      if (role !== "owner" && wouldRemoveLastOwner(target)) throw new AuthError("last_owner", "There must always be at least one active owner");
      guard(() => {
        db.run("UPDATE staff_accounts SET role = ?, updated_at = ? WHERE id = ?", [role, deps.now(), target.id]);
        log("role_changed", { accountId: target.id, actorId: actor.id, detail: `${target.role} -> ${role}` });
      });
    },

    /** Ends every session of one account (for example a lost phone). Returns how many were open. */
    async revokeSessions(actor: { id: string }, accountId: string, reason: string): Promise<number> {
      requireOwner(actor);
      if (blank(reason)) throw new AuthError("invalid_input", "A reason is required");
      if (!accountById(accountId)) throw new AuthError("not_found", "No such account");
      return guard(() => {
        const ended = revokeAll(accountId, reason.trim());
        log("sessions_revoked", { accountId, actorId: actor.id, detail: `${reason.trim()} (${ended} sessions)` });
        return ended;
      });
    },

    listAccounts(actor: { id: string }): AccountSummary[] {
      requireOwner(actor);
      return db
        .all<{ id: string; username: string; display_name: string; role: StaffRole; status: "active" | "disabled"; locked_until: string | null }>(
          "SELECT id, username, display_name, role, status, locked_until FROM staff_accounts ORDER BY username")
        .map((r) => ({ id: r.id, username: r.username, displayName: r.display_name, role: r.role, status: r.status, lockedUntil: r.locked_until }));
    },
  };
}

export type AuthService = ReturnType<typeof createAuthService>;
0

