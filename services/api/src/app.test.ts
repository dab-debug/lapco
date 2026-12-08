// The HTTP API as a pure function: request in, response out. Written BEFORE app.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { SyncEvent } from "@biz/sync";
import { createApp, type AppContext } from "./app.js";
import { T, json, makeContext, request } from "./api-test-support.js";

const OWNER = { username: "founder", password: "Ledger-Key-77" };
const CASHIER = { username: "amaka", password: "Secret-Shop-1" };
const WORKER = { username: "chidi", password: "Mango-Tree-88" };

type Made = ReturnType<typeof makeContext>;
const appFor = (m: Made, over: Partial<AppContext> = {}) => createApp({ ...m.ctx, ...over });

/** An owner, a cashier and a worker, each with a live token obtained through the real login route. */
async function world(over: Partial<AppContext> = {}) {
  const m = makeContext(over);
  const app = createApp(m.ctx);
  await m.auth.bootstrapOwner({ username: OWNER.username, displayName: "Founder", password: OWNER.password });
  const login = async (u: { username: string; password: string }) => json(await app(request("POST", "/auth/login", { body: u }))) as { token: string };
  const ownerToken = (await login(OWNER)).token;
  const create = async (u: { username: string; password: string }, displayName: string, role: string) =>
    json(await app(request("POST", "/admin/accounts", { token: ownerToken, body: { ...u, displayName, role } }))) as { id: string };
  const cashier = await create(CASHIER, "Amaka", "cashier");
  const worker = await create(WORKER, "Chidi", "worker");
  return { m, app, ownerToken, cashierToken: (await login(CASHIER)).token, workerToken: (await login(WORKER)).token, cashierId: cashier.id, workerId: worker.id };
}
const err = (r: { body: string }) => (json(r)["error"] as { code: string; message: string });
const count = (m: Made, sql: string) => m.db.get<{ c: number }>(sql)!.c;

const orderEvent = (n: number): SyncEvent => ({
  id: `e-${n}`, deviceId: "dev-1", sequenceNumber: n, idempotencyKey: `k-${n}`, entityType: "order", entityId: `ord-${n}`,
  operation: "create", createdAt: T, expectedRevision: 0,
  payload: { invoiceNumber: `I-${n}`, saleType: "paid", lines: [{ productId: "p1", quantity: 1 }], payment: { method: "cash", amount: 100000 } },
});

// ------------------------------------------------------------ basics
test("health check answers, and every response is JSON, uncacheable and not sniffable", async () => {
  const app = appFor(makeContext());
  for (const r of [await app(request("GET", "/health")), await app(request("GET", "/nope")), await app(request("POST", "/auth/login", { body: {} }))]) {
    assert.match(r.headers["content-type"] ?? "", /application\/json/);
    assert.equal(r.headers["cache-control"], "no-store");
    assert.equal(r.headers["x-content-type-options"], "nosniff");
  }
  const h = await app(request("GET", "/health"));
  assert.deepEqual([h.status, json(h)], [200, { ok: true }]);
});

test("unknown paths are 404; a known path with the wrong method is 405 with an Allow header", async () => {
  const app = appFor(makeContext());
  const nope = await app(request("GET", "/nope"));
  assert.deepEqual([nope.status, err(nope).code], [404, "not_found"]);
  const wrong = await app(request("GET", "/auth/login"));
  assert.deepEqual([wrong.status, wrong.headers["allow"]], [405, "POST"]);
  assert.equal((await app(request("POST", "/health"))).status, 405);
  assert.equal((await app(request("GET", "/sync/events"))).status, 405);
});

test("bodies must be JSON and within the size limit", async () => {
  const app = appFor(makeContext({ maxBodyBytes: 200 }));
  const text = await app(request("POST", "/auth/login", { rawBody: "{}", headers: { "content-type": "text/plain" } }));
  assert.deepEqual([text.status, err(text).code], [415, "unsupported_media_type"]);
  const broken = await app(request("POST", "/auth/login", { rawBody: "{nope" }));
  assert.deepEqual([broken.status, err(broken).code], [400, "invalid_json"]);
  const big = await app(request("POST", "/auth/login", { rawBody: JSON.stringify({ username: "x".repeat(500) }) }));
  assert.deepEqual([big.status, err(big).code], [413, "payload_too_large"]);
});

// ------------------------------------------------------------ login
test("login: returns a token and the person, and the token works on /auth/me", async () => {
  const w = await world();
  const r = await w.app(request("POST", "/auth/login", { body: { ...CASHIER, deviceId: "dev-1" } }));
  assert.equal(r.status, 200);
  const body = json(r) as { token: string; expiresAt: string; user: { id: string; role: string; displayName: string } };
  assert.match(body.token, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(body.user, { id: w.cashierId, role: "cashier", displayName: "Amaka" });
  assert.ok(!r.body.includes(CASHIER.password) && !r.body.includes("scrypt"));
  const me = await w.app(request("GET", "/auth/me", { token: body.token }));
  assert.deepEqual([me.status, json(me)], [200, { user: body.user }]);
});

test("login: wrong password and unknown user get the same 401; missing fields are 400", async () => {
  const w = await world();
  const a = await w.app(request("POST", "/auth/login", { body: { username: "amaka", password: "Wrong-Password-9" } }));
  const b = await w.app(request("POST", "/auth/login", { body: { username: "ghost", password: "Wrong-Password-9" } }));
  assert.deepEqual([a.status, b.status], [401, 401]);
  assert.deepEqual(json(a), json(b));
  assert.equal(err(a).code, "invalid_credentials");
  for (const body of [{}, { username: "amaka" }, { password: "x" }, { username: 5, password: "x" }]) {
    assert.equal((await w.app(request("POST", "/auth/login", { body }))).status, 400);
  }
});

test("login: a locked account is 429 with Retry-After; a disabled account is 403", async () => {
  const w = await world();
  for (let i = 0; i < 5; i += 1) await w.app(request("POST", "/auth/login", { body: { username: "amaka", password: "Wrong-Password-9" }, ip: `10.0.0.${i}` }));
  const locked = await w.app(request("POST", "/auth/login", { body: CASHIER }));
  assert.deepEqual([locked.status, err(locked).code], [429, "locked"]);
  assert.ok(Number(locked.headers["retry-after"]) >= 1);
  await w.app(request("POST", `/admin/accounts/${w.workerId}/disable`, { token: w.ownerToken, body: { reason: "left" } }));
  const disabled = await w.app(request("POST", "/auth/login", { body: WORKER }));
  assert.deepEqual([disabled.status, err(disabled).code], [403, "account_disabled"]);
});

test("login: too many attempts from one address are throttled, then allowed again", async () => {
  const m = makeContext({ loginRateLimit: { max: 3, windowMs: 60_000 } });
  const app = createApp(m.ctx);
  const attempt = (ip: string) => app(request("POST", "/auth/login", { body: { username: "ghost", password: "Wrong-Password-9" }, ip }));
  for (let i = 0; i < 3; i += 1) assert.equal((await attempt("1.1.1.1")).status, 401);
  const blocked = await attempt("1.1.1.1");
  assert.deepEqual([blocked.status, err(blocked).code], [429, "rate_limited"]);
  assert.ok(Number(blocked.headers["retry-after"]) >= 1);
  assert.equal((await attempt("2.2.2.2")).status, 401); // another address is unaffected
  m.advance(60_001);
  assert.equal((await attempt("1.1.1.1")).status, 401);
});

test("logout ends the session; /auth/me without a valid token is 401", async () => {
  const w = await world();
  const out = await w.app(request("POST", "/auth/logout", { token: w.cashierToken }));
  assert.deepEqual([out.status, json(out)], [200, { signedOut: true }]);
  assert.equal((await w.app(request("GET", "/auth/me", { token: w.cashierToken }))).status, 401);
  assert.deepEqual(json(await w.app(request("POST", "/auth/logout", { token: w.cashierToken }))), { error: { code: "unauthenticated", message: "Sign in first" } });
  for (const r of [request("GET", "/auth/me"), request("GET", "/auth/me", { token: "garbage" }), request("GET", "/auth/me", { headers: { authorization: "Basic abc" } })]) {
    const res = await w.app(r);
    assert.deepEqual([res.status, res.headers["www-authenticate"]], [401, "Bearer"]);
  }
});

test("change password: needs the old one, rejects weak ones, and ends every session", async () => {
  const w = await world();
  const wrong = await w.app(request("POST", "/auth/change-password", { token: w.cashierToken, body: { oldPassword: "Wrong-Old-Pass-1", newPassword: "Brand-New-Pass-1" } }));
  assert.equal(wrong.status, 401);
  const weak = await w.app(request("POST", "/auth/change-password", { token: w.cashierToken, body: { oldPassword: CASHIER.password, newPassword: "short" } }));
  assert.deepEqual([weak.status, err(weak).code], [422, "weak_password"]);
  const ok = await w.app(request("POST", "/auth/change-password", { token: w.cashierToken, body: { oldPassword: CASHIER.password, newPassword: "Brand-New-Pass-1" } }));
  assert.equal(ok.status, 200);
  assert.equal((await w.app(request("GET", "/auth/me", { token: w.cashierToken }))).status, 401);
  assert.equal((await w.app(request("POST", "/auth/login", { body: { username: "amaka", password: "Brand-New-Pass-1" } }))).status, 200);
});

// ------------------------------------------------------------ admin
test("admin: only an owner can manage accounts; the list never shows hashes", async () => {
  const w = await world();
  const list = await w.app(request("GET", "/admin/accounts", { token: w.ownerToken }));
  assert.equal(list.status, 200);
  assert.equal((json(list)["accounts"] as unknown[]).length, 3);
  assert.ok(!list.body.includes("scrypt") && !list.body.includes("password"));
  for (const token of [w.cashierToken, w.workerToken]) {
    assert.equal((await w.app(request("GET", "/admin/accounts", { token }))).status, 403);
    assert.equal((await w.app(request("POST", "/admin/accounts", { token, body: { username: "newb", displayName: "N", role: "worker", password: "Some-Password-1" } }))).status, 403);
    assert.equal((await w.app(request("POST", `/admin/accounts/${w.cashierId}/disable`, { token, body: { reason: "x" } }))).status, 403);
  }
  assert.equal((await w.app(request("GET", "/admin/accounts"))).status, 401);
});

test("admin: creating accounts maps errors to the right status", async () => {
  const w = await world();
  const make = (body: unknown) => w.app(request("POST", "/admin/accounts", { token: w.ownerToken, body }));
  const ok = await make({ username: "ada", displayName: "Ada", role: "sales", password: "Some-Password-1" });
  assert.deepEqual([ok.status, json(ok)["role"]], [201, "sales"]);
  assert.equal((await make({ username: "ada", displayName: "Ada", role: "sales", password: "Some-Password-1" })).status, 409);
  assert.equal((await make({ username: "bob", displayName: "Bob", role: "sales", password: "short" })).status, 422);
  assert.equal((await make({ username: "bob", displayName: "Bob", role: "king", password: "Some-Password-1" })).status, 400);
  assert.equal((await make({ username: "bob" })).status, 400);
});

test("admin: disable, enable, change role, reset password, end sessions - and the last owner is protected", async () => {
  const w = await world();
  const post = (path: string, body?: unknown) => w.app(request("POST", `/admin/accounts/${path}`, { token: w.ownerToken, ...(body !== undefined ? { body } : {}) }));
  assert.equal((await post(`${w.cashierId}/role`, { role: "manager" })).status, 200);
  assert.equal(json(await w.app(request("GET", "/auth/me", { token: w.cashierToken })))["user"] !== undefined, true);
  assert.equal(((json(await w.app(request("GET", "/auth/me", { token: w.cashierToken })))["user"]) as { role: string }).role, "manager");
  const revoked = await post(`${w.cashierId}/revoke-sessions`, { reason: "lost phone" });
  assert.deepEqual([revoked.status, json(revoked)["revoked"]], [200, 1]);
  assert.equal((await w.app(request("GET", "/auth/me", { token: w.cashierToken }))).status, 401);
  assert.equal((await post(`${w.cashierId}/reset-password`, { password: "Reset-Password-1" })).status, 200);
  assert.equal((await w.app(request("POST", "/auth/login", { body: { username: "amaka", password: "Reset-Password-1" } }))).status, 200);
  assert.equal((await post(`${w.workerId}/disable`, { reason: "left the company" })).status, 200);
  assert.equal((await post(`${w.workerId}/enable`)).status, 200);
  assert.equal((await post(`${w.workerId}/disable`, {})).status, 400); // a reason is required
  assert.equal((await post("no-such-id/enable")).status, 404);
  const ownerId = (w.m.auth.listAccounts({ id: (await w.m.auth.signIn({ username: "founder", password: OWNER.password })).actor.id }).find((a) => a.username === "founder"))!.id;
  const last = await post(`${ownerId}/disable`, { reason: "oops" });
  assert.deepEqual([last.status, err(last).code], [409, "last_owner"]);
});

// ------------------------------------------------------------ sync
test("sync: a cashier's event is accepted once; replaying it is a duplicate", async () => {
  const w = await world();
  const first = await w.app(request("POST", "/sync/events", { token: w.cashierToken, body: orderEvent(1) }));
  const again = await w.app(request("POST", "/sync/events", { token: w.cashierToken, body: orderEvent(1) }));
  assert.deepEqual([first.status, json(first)], [200, { status: "accepted", serverRevision: 1 }]);
  assert.deepEqual([again.status, json(again)], [200, { status: "duplicate", serverRevision: 1 }]);
  assert.equal(count(w.m, "SELECT COUNT(*) c FROM invoices"), 1);
});

test("sync: no token is 401 (retryable); a worker is refused in the body; garbage is 400", async () => {
  const w = await world();
  const none = await w.app(request("POST", "/sync/events", { body: orderEvent(1) }));
  assert.deepEqual([none.status, json(none)["code"], json(none)["retryable"]], [401, "unauthenticated", true]);
  const forbidden = await w.app(request("POST", "/sync/events", { token: w.workerToken, body: orderEvent(1) }));
  assert.deepEqual([forbidden.status, json(forbidden)["code"], json(forbidden)["retryable"]], [200, "forbidden", false]);
  const garbage = await w.app(request("POST", "/sync/events", { token: w.cashierToken, rawBody: "{not json" }));
  assert.deepEqual([garbage.status, json(garbage)["code"]], [400, "invalid_event"]);
  assert.equal(count(w.m, "SELECT COUNT(*) c FROM invoices"), 0);
});

// ------------------------------------------------------------ safety
test("logs record the request line only - never a password, token or body", async () => {
  const w = await world();
  w.m.logs.length = 0;
  await w.app(request("POST", "/auth/login", { body: { username: "amaka", password: "Wrong-Password-9" } }));
  await w.app(request("POST", "/sync/events", { token: w.cashierToken, body: orderEvent(1) }));
  const text = w.m.logs.join("\n");
  assert.match(text, /POST \/auth\/login 401/);
  assert.match(text, /POST \/sync\/events 200/);
  for (const secret of [w.cashierToken, w.ownerToken, "Wrong-Password-9", CASHIER.password, "I-1"]) assert.ok(!text.includes(secret));
});

test("an internal failure is a generic 500 that leaks nothing; on the sync route it is retryable", async () => {
  const m = makeContext();
  await m.auth.bootstrapOwner({ username: OWNER.username, displayName: "Founder", password: OWNER.password });
  const broken = { ...m.auth, authenticate: () => { throw new Error("db exploded: secret-detail"); } } as unknown as typeof m.auth;
  const app = createApp({ ...m.ctx, auth: broken });
  const me = await app(request("GET", "/auth/me", { token: "x".repeat(43) }));
  assert.deepEqual([me.status, err(me).code], [500, "server_error"]);
  assert.ok(!me.body.includes("secret-detail"));
  const sync = await app(request("POST", "/sync/events", { token: "x".repeat(43), body: orderEvent(1) }));
  assert.deepEqual([sync.status, json(sync)["retryable"]], [500, true]);
});
