// Lapco V3 server-side sync (spec section 2, A, C). Written BEFORE sync.ts.
// Real SQLite + migrations 001-005. Events use your contracts.ts SyncEvent.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { freshDb, makeDeps } from "./test-support.js";
import type { SyncEvent, OutboxOperation, LocalOutbox } from "./contracts.js";
import { drainOutbox } from "./sync-engine.js";
import {
  processSyncEvent, acknowledgementOf, SyncRejectedError,
  type SyncResult, type HandlerMap,
} from "./sync.js";
import { getOrderLifecycle, type Db, type Deps, type Actor } from "./workflow.js";

const T = "2026-12-04T10:00:00.000Z";
const cashier: Actor = { id: "cash1", role: "cashier" };
const manager: Actor = { id: "mgr1", role: "manager" };
const worker: Actor = { id: "w1", role: "worker" };
const customer: Actor = { id: "cust1", role: "customer" };

let db: Db;
let deps: Deps;
const seqs = new Map<string, number>();
let k = 0;

beforeEach(() => {
  db = freshDb();
  deps = makeDeps();
  seqs.clear();
  k = 0;
  db.run("INSERT INTO products(id,name,opening_quantity,selling_price,created_at,updated_at) VALUES('p1','Titus',100,100000,?,?)", [T, T]);
});

/** Next in-order event for a device. */
function ev(over: Partial<SyncEvent> & { deviceId?: string } = {}): SyncEvent {
  const deviceId = over.deviceId ?? "dev-c";
  const sequenceNumber = over.sequenceNumber ?? (seqs.get(deviceId) ?? 0) + 1;
  seqs.set(deviceId, Math.max(seqs.get(deviceId) ?? 0, sequenceNumber));
  k += 1;
  return {
    id: `e-${k}`, deviceId, sequenceNumber, idempotencyKey: `key-${k}`,
    entityType: "order", entityId: `ord-${k}`, operation: "create",
    payload: orderPayload(), createdAt: T, expectedRevision: 0, ...over,
  };
}
const orderPayload = (qty = 1) => ({
  invoiceNumber: `R-${k}`, customerName: "Ada", saleType: "paid",
  lines: [{ productId: "p1", quantity: qty }], payment: { method: "cash", amount: 100000 * qty },
});
const send = (actor: Actor | null, e: SyncEvent, h?: HandlerMap): SyncResult =>
  h ? processSyncEvent(db, deps, actor, e, h) : processSyncEvent(db, deps, actor, e);
const count = (sql: string, p: unknown[] = []) => db.get<{ c: number }>(sql, p)!.c;
const rejected = (r: SyncResult) => (r.status === "rejected" ? r : assert.fail(`expected rejection, got ${r.status}`));

// ------------------------------------------------------------- shape
const REQUIRED = ["id", "deviceId", "sequenceNumber", "idempotencyKey", "entityType", "entityId", "operation", "payload", "createdAt", "expectedRevision"] as const;
for (const field of REQUIRED) {
  test(`shape: an event missing ${field} is rejected and stores nothing`, () => {
    const bad = { ...ev() } as Record<string, unknown>;
    delete bad[field];
    assert.equal(rejected(send(cashier, bad as unknown as SyncEvent)).code, "invalid_event");
    assert.equal(count("SELECT COUNT(*) c FROM sync_events_processed"), 0);
  });
}
test("shape: unknown operation and bad numbers are rejected", () => {
  assert.equal(rejected(send(cashier, ev({ operation: "delete" as never }))).code, "invalid_event");
  assert.equal(rejected(send(cashier, ev({ sequenceNumber: 0 }))).code, "invalid_event");
  assert.equal(rejected(send(cashier, ev({ expectedRevision: -1 }))).code, "invalid_event");
});

// --------------------------------------------------------- auth
test("auth: no signed-in actor is rejected (retryable after sign-in) and stores nothing", () => {
  const r = rejected(send(null, ev()));
  assert.deepEqual([r.code, r.retryable], ["unauthenticated", true]);
  assert.equal(count("SELECT COUNT(*) c FROM invoices"), 0);
});

test("auth: permissions are enforced on the server - a worker cannot create an order", () => {
  const r = rejected(send(worker, ev()));
  assert.deepEqual([r.code, r.retryable], ["forbidden", false]);
  assert.equal(count("SELECT COUNT(*) c FROM invoices"), 0);
  assert.equal(count("SELECT COUNT(*) c FROM sync_events_processed"), 0);
});

test("auth: a rejected event does not use up its sequence number, so the corrected retry works", () => {
  const e = ev();
  assert.equal(rejected(send(worker, e)).code, "forbidden");
  assert.equal(send(cashier, e).status, "accepted");
  assert.equal(count("SELECT COUNT(*) c FROM invoices"), 1);
});

test("payload: the legacy 'pos' payment method is rejected with a clear message, nothing stored", () => {
  const e = ev({ payload: { ...orderPayload(), payment: { method: "pos", amount: 100000 } } });
  const r = rejected(send(cashier, e));
  assert.equal(r.code, "invalid_payload");
  assert.match(r.message, /pos1 or pos2/);
  assert.equal(count("SELECT COUNT(*) c FROM invoices"), 0);
});

// ------------------------------------------------- accepted + shape
test("accepted: creates the order through the workflow with the client's ids", () => {
  const e = ev({ entityId: "ord-A" });
  assert.deepEqual(send(cashier, e), { status: "accepted", serverRevision: 1 });
  const life = getOrderLifecycle(db, "ord-A");
  assert.equal(life.invoice?.id, "ord-A");
  assert.equal(life.fulfilment?.id, "ful-ord-A");
  assert.equal(life.fulfilment?.status, "queued");
});

// ------------------------------------------------- idempotency
test("idempotency: a replayed event returns duplicate with the same revision and writes nothing", () => {
  const e = ev({ entityId: "ord-A" });
  const a = send(cashier, e);
  const b = send(cashier, e);
  assert.deepEqual(b, { status: "duplicate", serverRevision: 1 });
  assert.equal(a.status, "accepted");
  assert.equal(count("SELECT COUNT(*) c FROM invoices"), 1);
  assert.equal(count("SELECT COUNT(*) c FROM payments"), 1);
  assert.equal(count("SELECT COUNT(*) c FROM sync_events_processed"), 1);
});

test("idempotency: resending a whole offline queue creates no duplicate orders", () => {
  const queue = [ev(), ev(), ev()];
  queue.forEach((e) => send(cashier, e));
  const again = queue.map((e) => send(cashier, e));
  assert.deepEqual(again.map((r) => r.status), ["duplicate", "duplicate", "duplicate"]);
  assert.equal(count("SELECT COUNT(*) c FROM invoices"), 3);
});

test("idempotency: the same key reused for a different event is rejected", () => {
  const a = ev();
  send(cashier, a);
  const b = ev({ idempotencyKey: a.idempotencyKey });
  assert.equal(rejected(send(cashier, b)).code, "idempotency_key_reuse");
  assert.equal(count("SELECT COUNT(*) c FROM invoices"), 1);
});

// ------------------------------------------------- sequence
test("sequence: a gap is rejected as retryable and nothing is stored", () => {
  send(cashier, ev({ sequenceNumber: 1 }));
  const r = rejected(send(cashier, ev({ sequenceNumber: 3 })));
  assert.deepEqual([r.code, r.retryable], ["sequence_gap", true]);
  assert.equal(count("SELECT COUNT(*) c FROM invoices"), 1);
  assert.equal(send(cashier, ev({ sequenceNumber: 2 })).status, "accepted");
});

test("sequence: an old sequence number with a NEW key is a replay and is rejected", () => {
  send(cashier, ev({ sequenceNumber: 1 }));
  send(cashier, ev({ sequenceNumber: 2 }));
  assert.equal(rejected(send(cashier, ev({ sequenceNumber: 2 }))).code, "sequence_replay");
});

test("sequence: each device has its own sequence", () => {
  assert.equal(send(cashier, ev({ deviceId: "dev-A" })).status, "accepted");
  assert.equal(send(cashier, ev({ deviceId: "dev-B" })).status, "accepted");
});

// ------------------------------------------------- revisions
test("revision: create must expect revision 0 and cannot overwrite an existing entity", () => {
  assert.equal(rejected(send(cashier, ev({ sequenceNumber: 1, expectedRevision: 1 }))).code, "revision_conflict");
  send(cashier, ev({ sequenceNumber: 1, entityId: "ord-X" }));
  const r = rejected(send(cashier, ev({ sequenceNumber: 2, entityId: "ord-X" })));
  assert.equal(r.code, "revision_conflict");
  assert.equal(count("SELECT COUNT(*) c FROM invoices"), 1);
});

test("revision: a stale update is detected, not silently applied; the first change stands", () => {
  send(cashier, ev({ entityId: "ord-X" }));
  const assign = (worker: string, exp: number) => ev({
    deviceId: "dev-m", entityType: "fulfilment", entityId: "ful-ord-X", operation: "update",
    expectedRevision: exp, payload: { action: "assign", workerId: worker },
  });
  assert.deepEqual(send(manager, assign("w1", 1)), { status: "accepted", serverRevision: 2 });
  const stale = rejected(send({ id: "mgr2", role: "manager" }, { ...assign("w2", 1), deviceId: "dev-m2", sequenceNumber: 1 }));
  assert.equal(stale.code, "revision_conflict");
  assert.equal(db.get<{ assigned_worker_id: string }>("SELECT assigned_worker_id FROM order_fulfilment WHERE id='ful-ord-X'")!.assigned_worker_id, "w1");
});

test("revision: a voided entity accepts no further changes (generic engine, custom handlers)", () => {
  const noop: HandlerMap = { "widget.create": () => {}, "widget.update": () => {}, "widget.void": () => {} };
  const w = (operation: "create" | "update" | "void", expectedRevision: number) =>
    ev({ entityType: "widget", entityId: "w-1", operation, expectedRevision, payload: {} });
  assert.equal(send(cashier, w("create", 0), noop).status, "accepted");
  assert.deepEqual(send(cashier, w("void", 1), noop), { status: "accepted", serverRevision: 2 });
  assert.equal(rejected(send(cashier, w("update", 2), noop)).code, "entity_voided");
});

test("operations without a handler are rejected, not ignored", () => {
  assert.equal(rejected(send(cashier, ev({ entityType: "order", entityId: "ord-X", operation: "void", expectedRevision: 1 }))).code, "unsupported_operation");
});

// ------------------------------------------------- atomicity + audit
test("atomicity: a failing handler leaves no order, no revision row and no processed row", () => {
  const e = ev({ payload: orderPayload(101) }); // more than the 100 in stock
  assert.equal(rejected(send(cashier, e)).code, "db_rejected");
  assert.equal(count("SELECT COUNT(*) c FROM invoices"), 0);
  assert.equal(count("SELECT COUNT(*) c FROM sync_entity_revisions"), 0);
  assert.equal(count("SELECT COUNT(*) c FROM sync_events_processed"), 0);
});

test("audit: accepted events use the audit contract's names with the real actor; the hash chain is unbroken", () => {
  send(cashier, ev({ entityId: "ord-A" }));
  const before = count("SELECT COUNT(*) c FROM audit_events");
  send(worker, ev()); // rejected: the audit trail records mutations only
  assert.equal(count("SELECT COUNT(*) c FROM audit_events"), before);
  const rows = db.all<{ sequence_number: number; previous_hash: string | null; event_hash: string; actor_id: string; actor_role: string; entity_type: string; action: string }>(
    "SELECT * FROM audit_events ORDER BY sequence_number");
  rows.forEach((r, i) => {
    assert.equal(r.sequence_number, i + 1);
    assert.equal(r.previous_hash, i === 0 ? null : rows[i - 1]!.event_hash);
  });
  assert.ok(rows.some((r) => r.action === "create" && r.entity_type === "invoice" && r.actor_id === "cash1" && r.actor_role === "cashier"));
});

// ------------------------------------------------- transport bridge
test("bridge: accepted and duplicate become your SyncTransport success; rejections throw with the code", () => {
  assert.deepEqual(acknowledgementOf({ status: "accepted", serverRevision: 4 }), { accepted: true, serverRevision: 4 });
  assert.deepEqual(acknowledgementOf({ status: "duplicate", serverRevision: 4 }), { accepted: true, serverRevision: 4 });
  assert.throws(
    () => acknowledgementOf({ status: "rejected", code: "forbidden", message: "no", retryable: false }),
    (e: unknown) => e instanceof SyncRejectedError && e.code === "forbidden" && e.retryable === false && /forbidden/.test(e.message),
  );
});

// ------------------------------------------------- full offline journey
test("journey: order -> fulfilment -> survey -> dispute -> refund, every step as an offline sync event", () => {
  const log: Array<[Actor, SyncEvent]> = [];
  const push = (a: Actor, e: SyncEvent) => { log.push([a, e]); return send(a, e); };
  const upd = (deviceId: string, entityType: string, entityId: string, expectedRevision: number, payload: object) =>
    ev({ deviceId, entityType, entityId, operation: "update", expectedRevision, payload });

  assert.equal(push(cashier, ev({ entityId: "ord-1" })).status, "accepted");
  assert.equal(push(manager, upd("dev-m", "fulfilment", "ful-ord-1", 1, { action: "assign", workerId: "w1" })).status, "accepted");
  assert.equal(push(worker, upd("dev-w", "fulfilment", "ful-ord-1", 2, { action: "accept" })).status, "accepted");
  assert.equal(push(worker, upd("dev-w", "fulfilment", "ful-ord-1", 3, { action: "supply" })).status, "accepted");
  assert.equal(push(customer, upd("dev-u", "survey", "survey-ful-ord-1", 1, { status: "dissatisfied", comment: "fish was bad" })).status, "accepted");
  assert.equal(push(cashier, ev({ entityType: "refund", entityId: "rf-1", payload: { disputeId: "dispute-survey-ful-ord-1", amount: 40000, reason: "bad fish" } })).status, "accepted");
  assert.equal(push(manager, upd("dev-m", "refund", "rf-1", 1, { action: "approve" })).status, "accepted");
  assert.equal(push(cashier, upd("dev-c", "refund", "rf-1", 2, { action: "reverse", paymentReference: "TRF-1" })).status, "accepted");

  const life = getOrderLifecycle(db, "ord-1");
  assert.equal(life.fulfilment?.status, "supplied");
  assert.equal(life.survey?.status, "dissatisfied");
  assert.equal(life.dispute?.id, "dispute-survey-ful-ord-1");
  assert.deepEqual(life.refunds.map((r) => r.status), ["completed"]);
  assert.equal(life.reversals[0]?.amount, 40000);

  // reconnecting and replaying the whole log changes nothing
  const before = [count("SELECT COUNT(*) c FROM invoices"), count("SELECT COUNT(*) c FROM payment_reversals"), count("SELECT COUNT(*) c FROM audit_events")];
  const replay = log.map(([a, e]) => send(a, e).status);
  assert.ok(replay.every((s) => s === "duplicate"));
  assert.deepEqual([count("SELECT COUNT(*) c FROM invoices"), count("SELECT COUNT(*) c FROM payment_reversals"), count("SELECT COUNT(*) c FROM audit_events")], before);
});

// ------------------------------------------------- with YOUR client engine
/** Mimics SqliteOutbox: one head event at a time; a failed head blocks everything behind it. */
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
  Array.from({ length: n }, (_, i) => ({ ...ev({ entityId: `ord-q${i + 1}` }), status: "pending" as const, attempts: 0 }));

test("client engine: a lost response is retried safely - the order exists exactly once and ends synced", async () => {
  const { outbox, state } = headOutbox(queueOf(3));
  let dropResponse = true; // the server processes event 2, but the response never reaches the phone
  const transport = {
    async send(event: SyncEvent) {
      const result = processSyncEvent(db, deps, cashier, event);
      if (dropResponse && event.entityId === "ord-q2") { dropResponse = false; throw new Error("Network request failed"); }
      return acknowledgementOf(result);
    },
  };
  assert.deepEqual(await drainOutbox(outbox, transport), { synced: 1, failed: 0, retrying: 1 });
  assert.equal(count("SELECT COUNT(*) c FROM invoices"), 2); // event 2 already applied on the server
  assert.deepEqual(await drainOutbox(outbox, transport), { synced: 2, failed: 0, retrying: 0 });
  assert.equal(count("SELECT COUNT(*) c FROM invoices"), 3);
  assert.deepEqual([...state.values()], ["synced", "synced", "synced"]);
});

test("client engine: a permanent rejection blocks the queue and later events never reach the server", async () => {
  const { outbox, state } = headOutbox(queueOf(3));
  const transport = {
    async send(event: SyncEvent) { return acknowledgementOf(processSyncEvent(db, deps, worker, event)); }, // workers cannot sell
  };
  assert.deepEqual(await drainOutbox(outbox, transport), { synced: 0, failed: 1, retrying: 0 });
  assert.deepEqual([...state.values()], ["failed", "pending", "pending"]);
  assert.equal(count("SELECT COUNT(*) c FROM invoices"), 0);
});

test("client engine: signing in after an unauthenticated attempt lets the same queue continue", async () => {
  const { outbox, state } = headOutbox(queueOf(2));
  let actor: Actor | null = null;
  const transport = { async send(event: SyncEvent) { return acknowledgementOf(processSyncEvent(db, deps, actor, event)); } };
  assert.deepEqual(await drainOutbox(outbox, transport), { synced: 0, failed: 0, retrying: 1 });
  actor = cashier;
  assert.deepEqual(await drainOutbox(outbox, transport), { synced: 2, failed: 0, retrying: 0 });
  assert.deepEqual([...state.values()], ["synced", "synced"]);
  assert.equal(count("SELECT COUNT(*) c FROM invoices"), 2);
});
