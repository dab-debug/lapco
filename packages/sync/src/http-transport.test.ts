// Phone <-> server sync over HTTP. Written BEFORE http-transport.ts and sync-http-handler.ts.
// The transport is tested against a scripted fake fetch, and end to end against the real
// server handler + SQLite + your real sync engine.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { freshDb, makeDeps } from "./test-support.js";
import { SyncRejectedError } from "./contracts.js";
import type { LocalOutbox, OutboxOperation, SyncEvent } from "./contracts.js";
import { drainOutbox } from "./sync-engine.js";
import { createHttpTransport, type FetchLike } from "./http-transport.js";
import { handleSyncRequest } from "./sync-http-handler.js";
import type { Actor, Db, Deps } from "./workflow.js";

const T = "2026-12-04T10:00:00.000Z";
const BASE = "https://api.lapco.test";
const cashier: Actor = { id: "cash1", role: "cashier" };
const worker: Actor = { id: "w1", role: "worker" };
const TOKENS: Record<string, Actor> = { "tok-cash": cashier, "tok-worker": worker };

let db: Db;
let deps: Deps;
beforeEach(() => {
  db = freshDb();
  deps = makeDeps();
  db.run("INSERT INTO products(id,name,opening_quantity,selling_price,created_at,updated_at) VALUES('p1','Titus',100,100000,?,?)", [T, T]);
});
const count = (sql: string) => db.get<{ c: number }>(sql)!.c;

const event = (n: number): SyncEvent => ({
  id: `e-${n}`, deviceId: "dev-1", sequenceNumber: n, idempotencyKey: `key-${n}`,
  entityType: "order", entityId: `ord-${n}`, operation: "create", createdAt: T, expectedRevision: 0,
  payload: { invoiceNumber: `T-${n}`, saleType: "paid", lines: [{ productId: "p1", quantity: 1 }], payment: { method: "cash", amount: 100000 } },
});

interface Call { url: string; method: string; headers: Record<string, string>; body: string }
/** A fake fetch that records calls and answers from a script. */
function scripted(reply: (call: Call) => { status: number; body: string } | Promise<{ status: number; body: string }>) {
  const calls: Call[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const call = { url, method: init.method, headers: init.headers, body: init.body };
    calls.push(call);
    const r = await reply(call);
    return { status: r.status, text: async () => r.body };
  };
  return { fetchImpl, calls };
}
const json = (status: number, body: unknown) => ({ status, body: JSON.stringify(body) });
const transportOver = (fetchImpl: FetchLike, token: string | null = "tok-cash", extra: { timeoutMs?: number } = {}) =>
  createHttpTransport({ baseUrl: BASE, getAuthToken: async () => token, fetchImpl, ...extra });
const isTransient = (e: unknown) => e instanceof Error && !(e instanceof SyncRejectedError);
const isRejection = (code: string, retryable: boolean) => (e: unknown) =>
  e instanceof SyncRejectedError && e.code === code && e.retryable === retryable;

// ------------------------------------------------------------ request
test("request: POST to the sync path with the bearer token and ONLY the agreed event fields", async () => {
  const { fetchImpl, calls } = scripted(() => json(200, { status: "accepted", serverRevision: 1 }));
  const ev = { ...event(1), status: "pending", attempts: 3, lastError: "x" } as unknown as SyncEvent; // local retry data must not leak
  await createHttpTransport({ baseUrl: `${BASE}/`, getAuthToken: async () => "tok-cash", fetchImpl }).send(ev);
  const call = calls[0]!;
  assert.equal(call.url, `${BASE}/sync/events`);
  assert.equal(call.method, "POST");
  assert.equal(call.headers["Authorization"], "Bearer tok-cash");
  assert.equal(call.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(call.body), event(1));
});

test("request: a custom path is used", async () => {
  const { fetchImpl, calls } = scripted(() => json(200, { status: "accepted", serverRevision: 1 }));
  await createHttpTransport({ baseUrl: BASE, path: "/v3/sync", getAuthToken: async () => "t", fetchImpl }).send(event(1));
  assert.equal(calls[0]!.url, `${BASE}/v3/sync`);
});

test("request: without a signed-in token nothing is sent, and the failure is retryable after sign-in", async () => {
  const { fetchImpl, calls } = scripted(() => json(200, { status: "accepted", serverRevision: 1 }));
  await assert.rejects(transportOver(fetchImpl, null).send(event(1)), isRejection("unauthenticated", true));
  await assert.rejects(transportOver(fetchImpl, "").send(event(1)), isRejection("unauthenticated", true));
  assert.equal(calls.length, 0);
});

test("request: failing to read the token is transient, not a permanent failure", async () => {
  const { fetchImpl } = scripted(() => json(200, {}));
  const t = createHttpTransport({ baseUrl: BASE, getAuthToken: async () => { throw new Error("keychain locked"); }, fetchImpl });
  await assert.rejects(t.send(event(1)), isTransient);
});

test("options: a missing base URL or a bad timeout is refused up front", () => {
  const { fetchImpl } = scripted(() => json(200, {}));
  assert.throws(() => createHttpTransport({ baseUrl: " ", getAuthToken: async () => "t", fetchImpl }), /baseUrl/);
  assert.throws(() => createHttpTransport({ baseUrl: BASE, getAuthToken: async () => "t", fetchImpl, timeoutMs: 0 }), /timeoutMs/);
});

// ----------------------------------------------------------- responses
test("response: accepted and duplicate both become success with the server revision", async () => {
  for (const status of ["accepted", "duplicate"] as const) {
    const { fetchImpl } = scripted(() => json(200, { status, serverRevision: 7 }));
    assert.deepEqual(await transportOver(fetchImpl).send(event(1)), { accepted: true, serverRevision: 7 });
  }
});

test("response: a rejection keeps its code and its retryable flag", async () => {
  for (const retryable of [true, false]) {
    const { fetchImpl } = scripted(() => json(200, { status: "rejected", code: "sequence_gap", message: "expected 4", retryable }));
    await assert.rejects(transportOver(fetchImpl).send(event(1)), isRejection("sequence_gap", retryable));
  }
});

test("response: a rejection is honoured even on a non-200 status", async () => {
  const { fetchImpl } = scripted(() => json(401, { status: "rejected", code: "unauthenticated", message: "Sign in", retryable: true }));
  await assert.rejects(transportOver(fetchImpl).send(event(1)), isRejection("unauthenticated", true));
});

test("response: server-side trouble (408, 425, 429, 5xx) is transient so the engine retries", async () => {
  for (const status of [408, 425, 429, 500, 502, 503, 504]) {
    const { fetchImpl } = scripted(() => ({ status, body: "<html>try later</html>" }));
    await assert.rejects(transportOver(fetchImpl).send(event(1)), isTransient, `status ${status}`);
  }
});

test("response: a bare 401 means sign in again (retryable); other bare 4xx are permanent and visible", async () => {
  await assert.rejects(transportOver(scripted(() => ({ status: 401, body: "" })).fetchImpl).send(event(1)), isRejection("unauthenticated", true));
  await assert.rejects(transportOver(scripted(() => ({ status: 400, body: "bad" })).fetchImpl).send(event(1)), isRejection("http_400", false));
  await assert.rejects(transportOver(scripted(() => ({ status: 404, body: "" })).fetchImpl).send(event(1)), isRejection("http_404", false));
});

test("response: a captive-portal page or garbage on a 200 is transient, never treated as success", async () => {
  for (const body of ["<html>Welcome to hotel wifi</html>", "", "null", "[]", '{"status":"ok"}', '{"status":"accepted"}', '{"status":"accepted","serverRevision":"7"}', '{"status":"accepted","serverRevision":-1}', '{"status":"rejected","code":"x"}']) {
    const { fetchImpl } = scripted(() => ({ status: 200, body }));
    await assert.rejects(transportOver(fetchImpl).send(event(1)), isTransient, `body ${body}`);
  }
});

// -------------------------------------------------------- network + safety
test("network: a failed request is transient", async () => {
  const fetchImpl: FetchLike = async () => { throw new Error("Network request failed"); };
  await assert.rejects(transportOver(fetchImpl).send(event(1)), isTransient);
});

test("network: a request that never answers times out (transient) instead of hanging the queue", async () => {
  const hang: FetchLike = (_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted"))));
  await assert.rejects(transportOver(hang, "tok-cash", { timeoutMs: 20 }).send(event(1)), (e: unknown) => isTransient(e) && /timed out/i.test((e as Error).message));
});

test("safety: the token never appears in an error message", async () => {
  const secret = "tok-SECRET-123";
  const leaky: FetchLike = async (_u, init) => { throw new Error(`failed with ${init.headers["Authorization"]}`); };
  await assert.rejects(transportOver(leaky, secret).send(event(1)), (e: unknown) => e instanceof Error && !e.message.includes(secret));
});

// --------------------------------------------------------- server endpoint
function endpoint(over: Partial<Parameters<typeof handleSyncRequest>[0]> = {}) {
  return { db, deps, authenticate: async (t: string) => TOKENS[t] ?? null, ...over };
}
const bearer = (t: string) => `Bearer ${t}`;

test("endpoint: no or malformed Authorization is 401 unauthenticated (retryable)", async () => {
  for (const authorization of [undefined, null, "", "Basic abc", "Bearer", "tok-cash"]) {
    const r = await handleSyncRequest(endpoint(), { authorization, body: event(1) });
    assert.equal(r.status, 401);
    assert.deepEqual([r.body.status, (r.body as { code: string }).code], ["rejected", "unauthenticated"]);
  }
  assert.equal(count("SELECT COUNT(*) c FROM invoices"), 0);
});

test("endpoint: an unknown token is 401", async () => {
  const r = await handleSyncRequest(endpoint(), { authorization: bearer("nope"), body: event(1) });
  assert.equal(r.status, 401);
});

test("endpoint: a good event is 200 accepted, and sending it again is 200 duplicate", async () => {
  const first = await handleSyncRequest(endpoint(), { authorization: bearer("tok-cash"), body: event(1) });
  const again = await handleSyncRequest(endpoint(), { authorization: bearer("tok-cash"), body: event(1) });
  assert.deepEqual([first.status, first.body], [200, { status: "accepted", serverRevision: 1 }]);
  assert.deepEqual([again.status, again.body], [200, { status: "duplicate", serverRevision: 1 }]);
  assert.equal(count("SELECT COUNT(*) c FROM invoices"), 1);
});

test("endpoint: a business rejection is 200 with the rejection in the body; a malformed event is 400", async () => {
  const forbidden = await handleSyncRequest(endpoint(), { authorization: bearer("tok-worker"), body: event(1) });
  assert.equal(forbidden.status, 200);
  assert.equal((forbidden.body as { code: string }).code, "forbidden");
  const garbage = await handleSyncRequest(endpoint(), { authorization: bearer("tok-cash"), body: "not an event" });
  assert.equal(garbage.status, 400);
  assert.equal((garbage.body as { code: string }).code, "invalid_event");
});

test("endpoint: an authentication outage is 500 and retryable, never a permanent failure", async () => {
  const r = await handleSyncRequest(endpoint({ authenticate: async () => { throw new Error("auth service down"); } }), { authorization: bearer("tok-cash"), body: event(1) });
  assert.equal(r.status, 500);
  assert.deepEqual([r.body.status, (r.body as { retryable: boolean }).retryable], ["rejected", true]);
});

// ------------------------------------------------- end to end with your engine
function fakeNetwork(opts: { token?: string; failFirst?: number; loseResponseFor?: string } = {}) {
  let failures = opts.failFirst ?? 0;
  let lose = opts.loseResponseFor;
  const fetchImpl: FetchLike = async (_url, init) => {
    if (failures > 0) { failures -= 1; throw new Error("Network request failed"); }
    const r = await handleSyncRequest(endpoint(), { authorization: init.headers["Authorization"], body: JSON.parse(init.body) });
    if (lose !== undefined && init.body.includes(`"${lose}"`)) { lose = undefined; throw new Error("Network request failed"); }
    return { status: r.status, text: async () => JSON.stringify(r.body) };
  };
  return createHttpTransport({ baseUrl: BASE, getAuthToken: async () => opts.token ?? "tok-cash", fetchImpl });
}
function headOutbox(queue: OutboxOperation[]) {
  const state = new Map<string, string>(queue.map((o) => [o.id, "pending"]));
  const attempts = new Map<string, number>(queue.map((o) => [o.id, 0]));
  const outbox: LocalOutbox = {
    async listPending() {
      const head = queue.find((o) => state.get(o.id) !== "synced");
      if (!head || state.get(head.id) !== "pending") return [];
      return [{ ...head, attempts: attempts.get(head.id) ?? 0 }];
    },
    async incrementAttempt(id) { state.set(id, "syncing"); attempts.set(id, (attempts.get(id) ?? 0) + 1); },
    async markSynced(id) { state.set(id, "synced"); },
    async markRetryable(id) { state.set(id, "pending"); },
    async markFailed(id) { state.set(id, "failed"); },
  };
  return { outbox, state };
}
const queueOf = (n: number): OutboxOperation[] =>
  Array.from({ length: n }, (_, i) => ({ ...event(i + 1), status: "pending" as const, attempts: 0 }));

test("end to end: offline first, then online - the queue arrives once and in order", async () => {
  const { outbox, state } = headOutbox(queueOf(3));
  const transport = fakeNetwork({ failFirst: 1 });
  assert.deepEqual(await drainOutbox(outbox, transport), { synced: 0, failed: 0, retrying: 1 });
  assert.equal(count("SELECT COUNT(*) c FROM invoices"), 0);
  assert.deepEqual(await drainOutbox(outbox, transport), { synced: 3, failed: 0, retrying: 0 });
  assert.equal(count("SELECT COUNT(*) c FROM invoices"), 3);
  assert.deepEqual([...state.values()], ["synced", "synced", "synced"]);
});

test("end to end: the server applied the event but the reply was lost - one order, queue still completes", async () => {
  const { outbox, state } = headOutbox(queueOf(3));
  const transport = fakeNetwork({ loseResponseFor: "e-2" });
  assert.deepEqual(await drainOutbox(outbox, transport), { synced: 1, failed: 0, retrying: 1 });
  assert.equal(count("SELECT COUNT(*) c FROM invoices"), 2);
  assert.deepEqual(await drainOutbox(outbox, transport), { synced: 2, failed: 0, retrying: 0 });
  assert.equal(count("SELECT COUNT(*) c FROM invoices"), 3);
  assert.deepEqual([...state.values()], ["synced", "synced", "synced"]);
});

test("end to end: a device signed in as a worker is refused permanently, and the queue waits for a person", async () => {
  const { outbox, state } = headOutbox(queueOf(2));
  assert.deepEqual(await drainOutbox(outbox, fakeNetwork({ token: "tok-worker" })), { synced: 0, failed: 1, retrying: 0 });
  assert.deepEqual([...state.values()], ["failed", "pending"]);
  assert.equal(count("SELECT COUNT(*) c FROM invoices"), 0);
});

test("end to end: an expired sign-in retries and then continues after signing in again", async () => {
  const { outbox, state } = headOutbox(queueOf(2));
  assert.deepEqual(await drainOutbox(outbox, fakeNetwork({ token: "expired" })), { synced: 0, failed: 0, retrying: 1 });
  assert.deepEqual(await drainOutbox(outbox, fakeNetwork({ token: "tok-cash" })), { synced: 2, failed: 0, retrying: 0 });
  assert.deepEqual([...state.values()], ["synced", "synced"]);
});
