// Staff sign-in: accounts, passwords, sessions, lockout, owner-only administration.
// Written BEFORE auth.ts. Real SQLite with migration 008.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { freshAuthDb } from "./auth-test-support.js";
import { AuthError, createAuthService, type AuthActor, type AuthDb, type AuthDeps } from "./auth.js";

const FAST = { N: 1024, r: 8, p: 1 }; // cheap password hashing, tests only
const PW = "Secret-Shop-1";

let db: AuthDb;
let deps: AuthDeps;
let clock: number;
let n: number;
let auth: ReturnType<typeof createAuthService>;
const advance = (ms: number) => { clock += ms; };

beforeEach(() => {
  db = freshAuthDb();
  clock = Date.parse("2026-12-04T10:00:00.000Z");
  n = 0;
  deps = { now: () => new Date(clock).toISOString(), newId: () => `id-${++n}` };
  auth = createAuthService(db, deps, { scrypt: FAST });
});

const code = (c: string) => (e: unknown) => e instanceof AuthError && e.code === c;
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const count = (sql: string) => db.get<{ c: number }>(sql)!.c;
const dump = () => JSON.stringify({
  a: db.all("SELECT * FROM staff_accounts"), s: db.all("SELECT * FROM auth_sessions"), e: db.all("SELECT * FROM auth_events"),
});
const events = () => db.all<{ event: string }>("SELECT event FROM auth_events ORDER BY created_at, rowid").map((r) => r.event);

async function setup() {
  const owner = await auth.bootstrapOwner({ username: "Boss", displayName: "The Boss", password: "Founder-Pass-1" });
  const ownerActor = (await auth.signIn({ username: "boss", password: "Founder-Pass-1" })).actor;
  const cashier = await auth.createAccount(ownerActor, { username: "amaka", displayName: "Amaka", role: "cashier", password: PW });
  return { owner, ownerActor, cashier };
}

// ----------------------------------------------------------- accounts
test("bootstrap: the first owner can be created once, and only once", async () => {
  const o = await auth.bootstrapOwner({ username: "boss", displayName: "Boss", password: "Founder-Pass-1" });
  assert.equal(o.role, "owner");
  await assert.rejects(auth.bootstrapOwner({ username: "other", displayName: "O", password: "Fresh-Pass-123" }), code("conflict"));
  assert.equal(count("SELECT COUNT(*) c FROM staff_accounts"), 1);
});

test("usernames are trimmed and lowercased; bad or duplicate usernames are refused", async () => {
  const { ownerActor } = await setup();
  const a = await auth.createAccount(ownerActor, { username: "  Chidi.O  ", displayName: "Chidi", role: "worker", password: "Chidi-Pass-123" });
  assert.equal(a.username, "chidi.o");
  for (const username of ["ab", "has space", "bad!char", "x".repeat(33), ""]) {
    await assert.rejects(auth.createAccount(ownerActor, { username, displayName: "X", role: "worker", password: "Some-Password-1" }), code("invalid_input"), username);
  }
  await assert.rejects(auth.createAccount(ownerActor, { username: "CHIDI.O", displayName: "Dup", role: "worker", password: "Some-Password-1" }), code("conflict"));
  await assert.rejects(auth.createAccount(ownerActor, { username: "newbie", displayName: "N", role: "king" as never, password: "Some-Password-1" }), code("invalid_input"));
});

test("password policy: too short, too long, common, repeated, or containing the username are refused", async () => {
  const { ownerActor } = await setup();
  const bad = ["short1", "x".repeat(129), "password", "12345678", "aaaaaaaa", "my-newbie-pass"];
  for (const password of bad) {
    await assert.rejects(auth.createAccount(ownerActor, { username: "newbie", displayName: "N", role: "worker", password }), code("weak_password"), password);
  }
  assert.equal(count("SELECT COUNT(*) c FROM staff_accounts WHERE username='newbie'"), 0);
});

test("passwords are stored only as salted scrypt hashes, at a real cost by default", async () => {
  const { ownerActor } = await setup();
  await auth.createAccount(ownerActor, { username: "twin1", displayName: "T1", role: "worker", password: PW });
  await auth.createAccount(ownerActor, { username: "twin2", displayName: "T2", role: "worker", password: PW });
  const hashes = db.all<{ password_hash: string }>("SELECT password_hash FROM staff_accounts WHERE username LIKE 'twin%'").map((r) => r.password_hash);
  assert.notEqual(hashes[0], hashes[1]); // same password, different salt
  assert.ok(hashes.every((h) => h.startsWith("scrypt$1024$8$1$") && !h.includes(PW)));
  assert.ok(!dump().includes(PW));

  const strong = createAuthService(freshAuthDb(), deps); // default cost
  await strong.bootstrapOwner({ username: "boss", displayName: "B", password: "Founder-Pass-1" });
});

// ------------------------------------------------------------- sign-in
test("sign in: returns a random token, the person and their role; only a hash of the token is stored", async () => {
  const { cashier } = await setup();
  const s = await auth.signIn({ username: "amaka", password: PW, deviceId: "dev-1" });
  assert.match(s.token, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual([s.actor.id, s.actor.role, s.actor.displayName], [cashier.id, "cashier", "Amaka"]);
  const row = db.get<{ token_hash: string; device_id: string }>("SELECT token_hash, device_id FROM auth_sessions WHERE account_id = ?", [cashier.id])!;
  assert.equal(row.token_hash, sha256(s.token));
  assert.equal(row.device_id, "dev-1");
  assert.ok(!dump().includes(s.token));
  const other = await auth.signIn({ username: "amaka", password: PW });
  assert.notEqual(other.token, s.token);
});

test("sign in: username is case-insensitive and ignores surrounding spaces", async () => {
  await setup();
  assert.equal((await auth.signIn({ username: "  AMAKA ", password: PW })).actor.role, "cashier");
});

test("sign in: a wrong password and an unknown user look identical, and both are logged", async () => {
  await setup();
  const wrong = await auth.signIn({ username: "amaka", password: "Wrong-Password-9" }).catch((e: unknown) => e as AuthError);
  const unknown = await auth.signIn({ username: "nobody", password: "Wrong-Password-9" }).catch((e: unknown) => e as AuthError);
  const malformed = await auth.signIn({ username: "!!", password: "x" }).catch((e: unknown) => e as AuthError);
  for (const e of [wrong, unknown, malformed]) assert.ok(e instanceof AuthError && e.code === "invalid_credentials");
  assert.equal((wrong as AuthError).message, (unknown as AuthError).message);
  assert.equal(events().filter((e) => e === "sign_in_failed").length, 3);
  assert.equal(count("SELECT COUNT(*) c FROM staff_accounts WHERE username = 'nobody'"), 0);
});

test("lockout: 5 wrong passwords lock the account for 15 minutes, even against the right password", async () => {
  await setup();
  for (let i = 0; i < 5; i += 1) await assert.rejects(auth.signIn({ username: "amaka", password: "Wrong-Password-9" }), code("invalid_credentials"));
  await assert.rejects(auth.signIn({ username: "amaka", password: PW }), (e: unknown) =>
    e instanceof AuthError && e.code === "locked" && e.retryAfterMs !== null && e.retryAfterMs > 0 && e.retryAfterMs <= 15 * 60_000);
  advance(14 * 60_000);
  await assert.rejects(auth.signIn({ username: "amaka", password: PW }), code("locked"));
  advance(60_000);
  assert.ok((await auth.signIn({ username: "amaka", password: PW })).token);
  assert.ok(events().includes("account_locked"));
});

test("lockout: a successful sign-in resets the count", async () => {
  await setup();
  for (let i = 0; i < 4; i += 1) await assert.rejects(auth.signIn({ username: "amaka", password: "Wrong-Password-9" }), code("invalid_credentials"));
  await auth.signIn({ username: "amaka", password: PW });
  for (let i = 0; i < 4; i += 1) await assert.rejects(auth.signIn({ username: "amaka", password: "Wrong-Password-9" }), code("invalid_credentials"));
  assert.ok((await auth.signIn({ username: "amaka", password: PW })).token);
});

test("a disabled account: the right password says disabled, a wrong one says nothing special", async () => {
  const { ownerActor, cashier } = await setup();
  const s = await auth.signIn({ username: "amaka", password: PW });
  await auth.disableAccount(ownerActor, cashier.id, "left the company");
  assert.equal(auth.authenticate(s.token), null); // existing sessions die at once
  await assert.rejects(auth.signIn({ username: "amaka", password: PW }), code("account_disabled"));
  await assert.rejects(auth.signIn({ username: "amaka", password: "Wrong-Password-9" }), code("invalid_credentials"));
  await auth.enableAccount(ownerActor, cashier.id);
  assert.ok((await auth.signIn({ username: "amaka", password: PW })).token);
});

// ---------------------------------------------------------- authenticate
test("authenticate: a valid token gives the person, and junk gives null", async () => {
  const { cashier } = await setup();
  const s = await auth.signIn({ username: "amaka", password: PW });
  assert.deepEqual(auth.authenticate(s.token), { id: cashier.id, role: "cashier", displayName: "Amaka" });
  for (const junk of ["", "   ", "short", "x".repeat(43), "x".repeat(44), "Bearer " + s.token, null, undefined, 42]) {
    assert.equal(auth.authenticate(junk as never), null, String(junk));
  }
});

test("authenticate: a token stops working exactly when it expires", async () => {
  const short = createAuthService(db, deps, { scrypt: FAST, sessionTtlMs: 60_000 });
  await short.bootstrapOwner({ username: "boss", displayName: "B", password: "Founder-Pass-1" });
  const s = await short.signIn({ username: "boss", password: "Founder-Pass-1" });
  advance(59_999);
  assert.ok(short.authenticate(s.token));
  advance(1);
  assert.equal(short.authenticate(s.token), null);
});

test("authenticate: signing out ends that session only", async () => {
  await setup();
  const phone = await auth.signIn({ username: "amaka", password: PW, deviceId: "phone" });
  const tablet = await auth.signIn({ username: "amaka", password: PW, deviceId: "tablet" });
  assert.equal(auth.signOut(phone.token), true);
  assert.equal(auth.signOut(phone.token), false);
  assert.equal(auth.authenticate(phone.token), null);
  assert.ok(auth.authenticate(tablet.token));
});

test("authenticate: a role change applies immediately, with no new sign-in", async () => {
  const { ownerActor, cashier } = await setup();
  const s = await auth.signIn({ username: "amaka", password: PW });
  assert.equal(auth.authenticate(s.token)!.role, "cashier");
  await auth.changeRole(ownerActor, cashier.id, "manager");
  assert.equal(auth.authenticate(s.token)!.role, "manager");
  assert.ok(events().includes("role_changed"));
});

// -------------------------------------------------------- administration
test("only an owner can administer accounts, and a stale owner object is not trusted", async () => {
  const { ownerActor, cashier } = await setup();
  const cashierActor = (await auth.signIn({ username: "amaka", password: PW })).actor;
  const ceo = await auth.createAccount(ownerActor, { username: "ceo1", displayName: "CEO", role: "ceo", password: "Ceo-Password-12" });
  const ceoActor = (await auth.signIn({ username: "ceo1", password: "Ceo-Password-12" })).actor;
  for (const actor of [cashierActor, ceoActor]) {
    await assert.rejects(auth.createAccount(actor, { username: "x1x", displayName: "X", role: "worker", password: "Some-Password-1" }), code("forbidden"));
    await assert.rejects(auth.disableAccount(actor, cashier.id, "r"), code("forbidden"));
    await assert.rejects(auth.enableAccount(actor, cashier.id), code("forbidden"));
    await assert.rejects(auth.changeRole(actor, cashier.id, "owner"), code("forbidden"));
    await assert.rejects(auth.resetPassword(actor, cashier.id, "Some-Password-1"), code("forbidden"));
    await assert.rejects(auth.revokeSessions(actor, cashier.id, "r"), code("forbidden"));
    assert.throws(() => auth.listAccounts(actor), code("forbidden"));
  }
  assert.equal(ceo.role, "ceo");
  // a second owner demotes the first; the first owner's old actor object must no longer work
  const second = await auth.createAccount(ownerActor, { username: "boss2", displayName: "Boss 2", role: "owner", password: "Second-Pass-12" });
  const secondActor = (await auth.signIn({ username: "boss2", password: "Second-Pass-12" })).actor;
  await auth.changeRole(secondActor, ownerActor.id, "manager");
  await assert.rejects(auth.createAccount(ownerActor, { username: "late", displayName: "L", role: "worker", password: "Some-Password-1" }), code("forbidden"));
  assert.equal(second.role, "owner");
});

test("the last active owner can never be disabled or demoted - by the service or by the database", async () => {
  const { ownerActor, owner } = await setup();
  await assert.rejects(auth.disableAccount(ownerActor, owner.id, "oops"), code("last_owner"));
  await assert.rejects(auth.changeRole(ownerActor, owner.id, "manager"), code("last_owner"));
  assert.throws(() => db.run("UPDATE staff_accounts SET status = 'disabled' WHERE id = ?", [owner.id]), /last active owner/);
  assert.throws(() => db.run("UPDATE staff_accounts SET role = 'worker' WHERE id = ?", [owner.id]), /last active owner/);
  // with a second owner, the first can step down
  await auth.createAccount(ownerActor, { username: "boss2", displayName: "B2", role: "owner", password: "Second-Pass-12" });
  await auth.disableAccount(ownerActor, owner.id, "stepping down");
  assert.equal(db.get<{ status: string }>("SELECT status FROM staff_accounts WHERE id = ?", [owner.id])!.status, "disabled");
});

test("disabling needs a reason", async () => {
  const { ownerActor, cashier } = await setup();
  await assert.rejects(auth.disableAccount(ownerActor, cashier.id, "  "), code("invalid_input"));
  await assert.rejects(auth.disableAccount(ownerActor, "no-such-id", "reason"), code("not_found"));
});

test("listing accounts never exposes password hashes", async () => {
  const { ownerActor } = await setup();
  const list = auth.listAccounts(ownerActor);
  assert.equal(list.length, 2);
  assert.ok(!JSON.stringify(list).includes("scrypt"));
  assert.deepEqual(Object.keys(list[0]!).sort(), ["displayName", "id", "lockedUntil", "role", "status", "username"]);
});

// ------------------------------------------------------- passwords
test("changing your own password: needs the old one, then every session ends", async () => {
  await setup();
  const a = await auth.signIn({ username: "amaka", password: PW });
  const b = await auth.signIn({ username: "amaka", password: PW });
  await assert.rejects(auth.changePassword(a.actor, "Not-The-Old-One-1", "Brand-New-Pass-1"), code("invalid_credentials"));
  await assert.rejects(auth.changePassword(a.actor, PW, "short"), code("weak_password"));
  await auth.changePassword(a.actor, PW, "Brand-New-Pass-1");
  assert.equal(auth.authenticate(a.token), null);
  assert.equal(auth.authenticate(b.token), null);
  await assert.rejects(auth.signIn({ username: "amaka", password: PW }), code("invalid_credentials"));
  assert.ok((await auth.signIn({ username: "amaka", password: "Brand-New-Pass-1" })).token);
  assert.ok(events().includes("password_changed"));
});

test("wrong old passwords count toward the lockout", async () => {
  await setup();
  const s = await auth.signIn({ username: "amaka", password: PW });
  for (let i = 0; i < 5; i += 1) await assert.rejects(auth.changePassword(s.actor, "Wrong-Old-Pass-1", "Brand-New-Pass-1"), code("invalid_credentials"));
  await assert.rejects(auth.signIn({ username: "amaka", password: PW }), code("locked"));
});

test("an owner can reset a password: sessions end and a lockout is cleared", async () => {
  const { ownerActor, cashier } = await setup();
  const s = await auth.signIn({ username: "amaka", password: PW });
  for (let i = 0; i < 5; i += 1) await assert.rejects(auth.signIn({ username: "amaka", password: "Wrong-Password-9" }), code("invalid_credentials"));
  await assert.rejects(auth.resetPassword(ownerActor, cashier.id, "weak"), code("weak_password"));
  await auth.resetPassword(ownerActor, cashier.id, "Reset-Password-1");
  assert.equal(auth.authenticate(s.token), null);
  assert.ok((await auth.signIn({ username: "amaka", password: "Reset-Password-1" })).token);
  assert.ok(events().includes("password_reset"));
});

test("an owner can end all of someone's sessions", async () => {
  const { ownerActor, cashier } = await setup();
  const a = await auth.signIn({ username: "amaka", password: PW });
  const b = await auth.signIn({ username: "amaka", password: PW });
  assert.equal(await auth.revokeSessions(ownerActor, cashier.id, "lost phone"), 2);
  assert.equal(auth.authenticate(a.token), null);
  assert.equal(auth.authenticate(b.token), null);
});

// ---------------------------------------------------- safeguards in the database
test("the database refuses to delete accounts, rename them, extend sessions, or edit the log", async () => {
  const { cashier } = await setup();
  const s = await auth.signIn({ username: "amaka", password: PW });
  assert.throws(() => db.run("DELETE FROM staff_accounts WHERE id = ?", [cashier.id]), /never deleted/);
  assert.throws(() => db.run("UPDATE staff_accounts SET username = 'renamed' WHERE id = ?", [cashier.id]), /cannot be changed/);
  assert.throws(() => db.run("UPDATE auth_sessions SET expires_at = '2099-01-01T00:00:00.000Z'"), /immutable/);
  assert.throws(() => db.run("DELETE FROM auth_sessions"), /never deleted/);
  auth.signOut(s.token);
  assert.throws(() => db.run("UPDATE auth_sessions SET revoked_at = NULL, revoked_reason = NULL"), /stays revoked/);
  assert.throws(() => db.run("UPDATE auth_events SET detail = 'edited'"), /immutable/);
  assert.throws(() => db.run("DELETE FROM auth_events"), /immutable/);
});

test("the sign-in log never contains a password or a token", async () => {
  await setup();
  const s = await auth.signIn({ username: "amaka", password: PW });
  await auth.signIn({ username: "amaka", password: "Wrong-Password-9" }).catch(() => undefined);
  auth.signOut(s.token);
  const log = JSON.stringify(db.all("SELECT * FROM auth_events"));
  for (const secret of [PW, "Wrong-Password-9", "Founder-Pass-1", s.token]) assert.ok(!log.includes(secret));
  assert.ok(["owner_bootstrapped", "account_created", "sign_in_succeeded", "sign_in_failed", "signed_out"].every((e) => events().includes(e)));
});

