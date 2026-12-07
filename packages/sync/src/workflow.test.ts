// Lapco V3: order -> fulfilment -> survey -> dispute -> refund workflow.
// Run with your TS test runner (Node 22.18+ for node:sqlite). Uses migrations 001-005 via test-support.ts.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { freshDb, makeDeps } from "./test-support.js";
import {
  createOrder, assignWorker, decideFulfilment, markSupplied,
  resolveRejectedWithRefund, resolveRejectedWithDifference,
  recordSurveyResponse, startInvestigation, resolveDispute,
  requestRefund, decideRefund, recordReversal,
  refundableBalance, getOrderLifecycle,
  type Db, type Deps, type Actor,
} from "./workflow.js";

let db: Db;
let deps: Deps;
const T = "2026-12-04T10:00:00.000Z";
const cashier: Actor = { id: "cash1", role: "cashier" };
const manager: Actor = { id: "mgr1", role: "manager" };
const ceo: Actor = { id: "ceo1", role: "ceo" };
const worker: Actor = { id: "w1", role: "worker" };
const otherWorker: Actor = { id: "w2", role: "worker" };
const customer: Actor = { id: "cust1", role: "customer" };

beforeEach(() => {
  db = freshDb();
  deps = makeDeps();
  db.run("INSERT INTO products(id,name,opening_quantity,selling_price,created_at,updated_at) VALUES('p1','Titus',100,100000,?,?)", [T, T]);
});

const paidOrder = (num = "R1", qty = 1) =>
  createOrder(db, deps, cashier, {
    invoiceNumber: num, customerName: "Ada", saleType: "paid",
    lines: [{ productId: "p1", quantity: qty }],
    payment: { method: "cash", amount: 100000 * qty },
  });

// Order -> accepted -> supplied -> survey row
function supplied(num = "R1") {
  const o = paidOrder(num);
  assignWorker(db, deps, manager, { fulfilmentId: o.fulfilmentId!, workerId: "w1" });
  decideFulfilment(db, deps, worker, { fulfilmentId: o.fulfilmentId!, decision: "accept" });
  const s = markSupplied(db, deps, worker, { fulfilmentId: o.fulfilmentId! });
  return { ...o, surveyId: s.surveyId };
}
const dissatisfied = (num = "R1") => {
  const o = supplied(num);
  const r = recordSurveyResponse(db, deps, customer, { surveyId: o.surveyId, status: "dissatisfied", comment: "fish was bad" });
  return { ...o, disputeId: r.disputeId! };
};
const rejected = () => {
  const o = paidOrder();
  assignWorker(db, deps, manager, { fulfilmentId: o.fulfilmentId!, workerId: "w1" });
  decideFulfilment(db, deps, worker, { fulfilmentId: o.fulfilmentId!, decision: "reject", reason: "short supply" });
  return o;
};
const count = (sql: string, p: unknown[] = []) => (db.get<{ c: number }>(sql, p))!.c;

// ---------------------------------------------------------------- order
test("order: price comes from the product, not the caller; fulfilment is queued", () => {
  const o = paidOrder();
  const line = db.get<{ unit_price: number }>("SELECT unit_price FROM invoice_lines WHERE invoice_id=?", [o.invoiceId])!;
  assert.equal(line.unit_price, 100000);
  assert.equal(db.get<{ status: string }>("SELECT status FROM order_fulfilment WHERE id=?", [o.fulfilmentId])!.status, "queued");
});

test("order: unauthorized roles cannot create orders", () => {
  assert.throws(() => createOrder(db, deps, worker, { invoiceNumber: "R9", saleType: "credit", lines: [{ productId: "p1", quantity: 1 }] }), /forbidden/);
  assert.throws(() => createOrder(db, deps, customer, { invoiceNumber: "R9", saleType: "credit", lines: [{ productId: "p1", quantity: 1 }] }), /forbidden/);
});

test("order: a cashier cannot discount, a manager can", () => {
  const base = { invoiceNumber: "R2", saleType: "credit" as const, lines: [{ productId: "p1", quantity: 1 }], discount: 5000 };
  assert.throws(() => createOrder(db, deps, cashier, base), /forbidden/);
  const o = createOrder(db, deps, manager, base);
  assert.equal(db.get<{ total: number }>("SELECT total FROM invoices WHERE id=?", [o.invoiceId])!.total, 95000);
});

test("order: a paid order needs the exact payment; credit needs none", () => {
  assert.throws(() => createOrder(db, deps, cashier, { invoiceNumber: "R3", saleType: "paid", lines: [{ productId: "p1", quantity: 1 }] }), /payment/);
  assert.throws(() => createOrder(db, deps, cashier, { invoiceNumber: "R3", saleType: "paid", lines: [{ productId: "p1", quantity: 1 }], payment: { method: "cash", amount: 1 } }), /payment/);
  const c = createOrder(db, deps, cashier, { invoiceNumber: "R4", saleType: "credit", lines: [{ productId: "p1", quantity: 1 }] });
  assert.equal(count("SELECT COUNT(*) c FROM payments WHERE invoice_id=?", [c.invoiceId]), 0);
});

test("order: stock is enforced and a failed order leaves nothing behind", () => {
  assert.throws(() => paidOrder("R5", 101), /stock/i);
  assert.equal(count("SELECT COUNT(*) c FROM invoices"), 0);
  assert.equal(count("SELECT COUNT(*) c FROM payments"), 0);
  assert.equal(count("SELECT COUNT(*) c FROM order_fulfilment"), 0);
});

// ---------------------------------------------------------- fulfilment
test("fulfilment: an unassigned worker cannot decide; the assigned worker can", () => {
  const o = paidOrder();
  assignWorker(db, deps, manager, { fulfilmentId: o.fulfilmentId!, workerId: "w1" });
  assert.throws(() => decideFulfilment(db, deps, otherWorker, { fulfilmentId: o.fulfilmentId!, decision: "accept" }), /forbidden/);
  decideFulfilment(db, deps, worker, { fulfilmentId: o.fulfilmentId!, decision: "accept" });
  assert.equal(db.get<{ status: string; decision_role: string }>("SELECT status,decision_role FROM order_fulfilment WHERE id=?", [o.fulfilmentId])!.decision_role, "worker");
});

test("fulfilment: a worker cannot assign work; a customer cannot decide", () => {
  const o = paidOrder();
  assert.throws(() => assignWorker(db, deps, worker, { fulfilmentId: o.fulfilmentId!, workerId: "w1" }), /forbidden/);
  assert.throws(() => decideFulfilment(db, deps, customer, { fulfilmentId: o.fulfilmentId!, decision: "accept" }), /forbidden/);
});

test("fulfilment: rejection needs a reason and is final", () => {
  const o = paidOrder();
  assert.throws(() => decideFulfilment(db, deps, manager, { fulfilmentId: o.fulfilmentId!, decision: "reject" }), /reason/);
  decideFulfilment(db, deps, manager, { fulfilmentId: o.fulfilmentId!, decision: "reject", reason: "short supply" });
  assert.throws(() => decideFulfilment(db, deps, manager, { fulfilmentId: o.fulfilmentId!, decision: "accept" }));
  assert.throws(() => markSupplied(db, deps, manager, { fulfilmentId: o.fulfilmentId! }));
});

test("fulfilment: supplying creates a survey that is awaiting response, not satisfied", () => {
  const o = supplied();
  const s = db.get<{ status: string; response_source: string | null }>("SELECT status,response_source FROM customer_surveys WHERE id=?", [o.surveyId])!;
  assert.equal(s.status, "awaiting_response");
  assert.equal(s.response_source, null);
});

test("fulfilment: an order cannot be supplied before it is accepted", () => {
  const o = paidOrder();
  assert.throws(() => markSupplied(db, deps, manager, { fulfilmentId: o.fulfilmentId! }));
});

// -------------------------------------------------------------- survey
test("survey: customer answer names the customer; staff answer names the staff member", () => {
  const a = supplied();
  recordSurveyResponse(db, deps, customer, { surveyId: a.surveyId, status: "satisfied" });
  const s1 = db.get<{ response_source: string; respondent_id: string | null; recorded_by: string | null }>("SELECT * FROM customer_surveys WHERE id=?", [a.surveyId])!;
  assert.deepEqual([s1.response_source, s1.respondent_id, s1.recorded_by], ["customer", "cust1", null]);

  const b = (() => { const o = paidOrder("R7"); assignWorker(db, deps, manager, { fulfilmentId: o.fulfilmentId!, workerId: "w1" }); decideFulfilment(db, deps, worker, { fulfilmentId: o.fulfilmentId!, decision: "accept" }); return markSupplied(db, deps, worker, { fulfilmentId: o.fulfilmentId! }); })();
  recordSurveyResponse(db, deps, cashier, { surveyId: b.surveyId, status: "satisfied" });
  const s2 = db.get<{ response_source: string; respondent_id: string | null; recorded_by: string | null }>("SELECT * FROM customer_surveys WHERE id=?", [b.surveyId])!;
  assert.deepEqual([s2.response_source, s2.respondent_id, s2.recorded_by], ["staff", null, "cash1"]);
});

test("survey: workers cannot answer, and an answer cannot be changed", () => {
  const o = supplied();
  assert.throws(() => recordSurveyResponse(db, deps, worker, { surveyId: o.surveyId, status: "satisfied" }), /forbidden/);
  recordSurveyResponse(db, deps, customer, { surveyId: o.surveyId, status: "satisfied" });
  assert.throws(() => recordSurveyResponse(db, deps, customer, { surveyId: o.surveyId, status: "dissatisfied", comment: "changed my mind" }));
});

test("survey: satisfied opens no dispute; dissatisfied opens one linked to the order, survey and complaint", () => {
  const ok = supplied();
  assert.equal(recordSurveyResponse(db, deps, customer, { surveyId: ok.surveyId, status: "satisfied" }).disputeId, undefined);
  assert.equal(count("SELECT COUNT(*) c FROM disputes"), 0);

  const d = dissatisfied("R8");
  const row = db.get<{ invoice_id: string; survey_id: string; complaint: string; status: string }>("SELECT * FROM disputes WHERE id=?", [d.disputeId])!;
  assert.deepEqual([row.invoice_id, row.survey_id, row.complaint, row.status], [d.invoiceId, d.surveyId, "fish was bad", "open"]);
});

// ----------------------------------------------------- rejected orders
test("rejected: no survey exists until the cashier resolves the order", () => {
  rejected();
  assert.equal(count("SELECT COUNT(*) c FROM customer_surveys"), 0);
});

test("rejected: refund path - request, manager approval, reversal, resolution, then survey", () => {
  const o = rejected();
  const rf = requestRefund(db, deps, cashier, { fulfilmentId: o.fulfilmentId!, amount: 100000, reason: "short supply" });
  assert.throws(() => resolveRejectedWithRefund(db, deps, cashier, { fulfilmentId: o.fulfilmentId!, refundId: rf.refundId, note: "n" }), /approved/i);
  decideFulfilmentRefund(rf.refundId);
  recordReversal(db, deps, cashier, { refundId: rf.refundId, paymentReference: "POS-REF-1" });
  const r = resolveRejectedWithRefund(db, deps, cashier, { fulfilmentId: o.fulfilmentId!, refundId: rf.refundId, note: "refunded in full" });
  assert.equal(db.get<{ status: string }>("SELECT status FROM customer_surveys WHERE id=?", [r.surveyId])!.status, "awaiting_response");
  // original payment untouched, reversal recorded separately
  assert.equal(db.get<{ amount: number }>("SELECT amount FROM payments WHERE invoice_id=?", [o.invoiceId])!.amount, 100000);
  assert.equal(count("SELECT COUNT(*) c FROM payment_reversals"), 1);
  assert.equal(refundableBalance(db, o.invoiceId), 0);
});
function decideFulfilmentRefund(refundId: string) {
  decideRefund(db, deps, manager, { refundId, approve: true });
}

test("rejected: add-difference path creates a separate posted invoice with no fulfilment of its own", () => {
  const o = rejected();
  const r = resolveRejectedWithDifference(db, deps, cashier, {
    fulfilmentId: o.fulfilmentId!, invoiceNumber: "R1-DIFF", note: "customer paid the difference",
    lines: [{ productId: "p1", quantity: 1 }], payment: { method: "transfer", amount: 100000 },
  });
  assert.notEqual(r.differenceInvoiceId, o.invoiceId);
  assert.equal(count("SELECT COUNT(*) c FROM order_fulfilment WHERE invoice_id=?", [r.differenceInvoiceId]), 0);
  assert.equal(db.get<{ total: number }>("SELECT total FROM invoices WHERE id=?", [o.invoiceId])!.total, 100000);
  assert.equal(count("SELECT COUNT(*) c FROM customer_surveys WHERE fulfilment_id=?", [o.fulfilmentId]), 1);
});

test("rejected: only a cashier can resolve; a rejected order can never be re-queued", () => {
  const o = rejected();
  assert.throws(() => resolveRejectedWithDifference(db, deps, manager, { fulfilmentId: o.fulfilmentId!, invoiceNumber: "X", note: "n", lines: [{ productId: "p1", quantity: 1 }] }), /forbidden/);
  assert.throws(() => decideFulfilment(db, deps, manager, { fulfilmentId: o.fulfilmentId!, decision: "accept" }));
});

test("rejected: a refund request is only allowed for a rejected order", () => {
  const o = paidOrder();
  assert.throws(() => requestRefund(db, deps, cashier, { fulfilmentId: o.fulfilmentId!, amount: 1000, reason: "x" }));
});

// ------------------------------------------------------ dispute/refund
test("dispute: only a cashier investigates and resolves; closed disputes cannot reopen", () => {
  const d = dissatisfied();
  assert.throws(() => startInvestigation(db, deps, worker, { disputeId: d.disputeId }), /forbidden/);
  startInvestigation(db, deps, cashier, { disputeId: d.disputeId });
  assert.equal(db.get<{ assigned_cashier_id: string }>("SELECT assigned_cashier_id FROM disputes WHERE id=?", [d.disputeId])!.assigned_cashier_id, "cash1");
  resolveDispute(db, deps, cashier, { disputeId: d.disputeId, resolutionType: "replacement", note: "sent replacement" });
  assert.throws(() => startInvestigation(db, deps, cashier, { disputeId: d.disputeId }));
});

test("refund: partial refund end to end, with remaining refundable balance", () => {
  const d = dissatisfied();
  const rf = requestRefund(db, deps, cashier, { disputeId: d.disputeId, amount: 40000, reason: "bad fish" });
  assert.throws(() => decideRefund(db, deps, cashier, { refundId: rf.refundId, approve: true }), /forbidden/);
  decideRefund(db, deps, manager, { refundId: rf.refundId, approve: true });
  assert.equal(refundableBalance(db, d.invoiceId), 60000); // approved amount is reserved
  recordReversal(db, deps, cashier, { refundId: rf.refundId, paymentReference: "TRF-9" });
  assert.equal(refundableBalance(db, d.invoiceId), 60000);
  assert.equal(db.get<{ status: string }>("SELECT status FROM refund_requests WHERE id=?", [rf.refundId])!.status, "completed");
  resolveDispute(db, deps, cashier, { disputeId: d.disputeId, resolutionType: "partial_refund", refundId: rf.refundId, note: "40k back" });
  const rev = db.get<{ reversed_by: string; payment_reference: string; reason: string }>("SELECT * FROM payment_reversals")!;
  assert.deepEqual([rev.reversed_by, rev.payment_reference, rev.reason], ["cash1", "TRF-9", "bad fish"]);
});

test("refund: cannot exceed the remaining refundable balance", () => {
  const d = dissatisfied();
  const a = requestRefund(db, deps, cashier, { disputeId: d.disputeId, amount: 70000, reason: "a" });
  decideRefund(db, deps, manager, { refundId: a.refundId, approve: true });
  assert.throws(() => requestRefund(db, deps, cashier, { disputeId: d.disputeId, amount: 40000, reason: "b" }), /refundable/i);
  assert.throws(() => decideRefund(db, deps, ceo, { refundId: a.refundId, approve: true, approvedAmount: 70000 }), "already decided");
});

test("refund: a manager may approve less than requested, never more", () => {
  const d = dissatisfied();
  const rf = requestRefund(db, deps, cashier, { disputeId: d.disputeId, amount: 50000, reason: "r" });
  assert.throws(() => decideRefund(db, deps, manager, { refundId: rf.refundId, approve: true, approvedAmount: 60000 }));
  decideRefund(db, deps, manager, { refundId: rf.refundId, approve: true, approvedAmount: 30000 });
  assert.equal(db.get<{ approved_amount: number }>("SELECT approved_amount FROM refund_requests WHERE id=?", [rf.refundId])!.approved_amount, 30000);
});

test("refund: a rejected request stays in history and cannot be approved later", () => {
  const d = dissatisfied();
  const rf = requestRefund(db, deps, cashier, { disputeId: d.disputeId, amount: 50000, reason: "r" });
  assert.throws(() => decideRefund(db, deps, manager, { refundId: rf.refundId, approve: false }), /reason/);
  decideRefund(db, deps, manager, { refundId: rf.refundId, approve: false, rejectionReason: "no evidence" });
  assert.equal(db.get<{ status: string }>("SELECT status FROM refund_requests WHERE id=?", [rf.refundId])!.status, "rejected");
  assert.throws(() => decideRefund(db, deps, manager, { refundId: rf.refundId, approve: true }));
  assert.equal(refundableBalance(db, d.invoiceId), 100000);
  resolveDispute(db, deps, cashier, { disputeId: d.disputeId, resolutionType: "no_refund", note: "evidence insufficient" });
});

test("refund: a reversal needs an approved request and a payment reference", () => {
  const d = dissatisfied();
  const rf = requestRefund(db, deps, cashier, { disputeId: d.disputeId, amount: 50000, reason: "r" });
  assert.throws(() => recordReversal(db, deps, cashier, { refundId: rf.refundId, paymentReference: "X" }), /approved/i);
  decideRefund(db, deps, manager, { refundId: rf.refundId, approve: true });
  assert.throws(() => recordReversal(db, deps, cashier, { refundId: rf.refundId, paymentReference: "  " }), /reference/i);
  assert.throws(() => recordReversal(db, deps, worker, { refundId: rf.refundId, paymentReference: "X" }), /forbidden/);
  assert.equal(count("SELECT COUNT(*) c FROM payment_reversals"), 0);
});

test("refund: a full refund must match what was paid; a partial must be less", () => {
  const d = dissatisfied();
  const rf = requestRefund(db, deps, cashier, { disputeId: d.disputeId, amount: 40000, reason: "r" });
  decideRefund(db, deps, manager, { refundId: rf.refundId, approve: true });
  recordReversal(db, deps, cashier, { refundId: rf.refundId, paymentReference: "R" });
  assert.throws(() => resolveDispute(db, deps, cashier, { disputeId: d.disputeId, resolutionType: "full_refund", refundId: rf.refundId, note: "n" }), /full/i);
  assert.throws(() => resolveDispute(db, deps, cashier, { disputeId: d.disputeId, resolutionType: "partial_refund", note: "n" }), /refund/i);
});

// ------------------------------------------------- lifecycle + audit
test("lifecycle: one call shows order, fulfilment, survey, dispute, refunds and reversals together", () => {
  const d = dissatisfied();
  const rf = requestRefund(db, deps, cashier, { disputeId: d.disputeId, amount: 40000, reason: "r" });
  decideRefund(db, deps, manager, { refundId: rf.refundId, approve: true });
  recordReversal(db, deps, cashier, { refundId: rf.refundId, paymentReference: "R" });
  const life = getOrderLifecycle(db, d.invoiceId);
  assert.equal(life.invoice?.id, d.invoiceId);
  assert.equal(life.fulfilment?.status, "supplied");
  assert.equal(life.survey?.status, "dissatisfied");
  assert.equal(life.dispute?.id, d.disputeId);
  assert.equal(life.refunds.length, 1);
  assert.equal(life.reversals.length, 1);
});

test("audit: every change records actor, role and reason, in an unbroken hash chain", () => {
  const d = dissatisfied();
  const rf = requestRefund(db, deps, cashier, { disputeId: d.disputeId, amount: 40000, reason: "bad fish" });
  decideRefund(db, deps, manager, { refundId: rf.refundId, approve: false, rejectionReason: "no evidence" });
  const rows = db.all<{ sequence_number: number; previous_hash: string | null; event_hash: string; actor_id: string; actor_role: string; entity_type: string; action: string; reason: string | null }>(
    "SELECT * FROM audit_events ORDER BY sequence_number");
  assert.ok(rows.length >= 8);
  rows.forEach((r, i) => {
    assert.equal(r.sequence_number, i + 1);
    assert.equal(r.previous_hash, i === 0 ? null : rows[i - 1]!.event_hash);
  });
  const rej = rows.find((r) => r.action === "refund-rejected")!;
  assert.deepEqual([rej.actor_id, rej.actor_role, rej.reason], ["mgr1", "manager", "no evidence"]);
  assert.ok(rows.some((r) => r.action === "create" && r.entity_type === "invoice" && r.actor_id === "cash1"));
  assert.ok(rows.some((r) => r.action === "survey-recorded" && r.actor_role === "customer"));
});

test("audit: a rolled-back operation leaves no audit entry", () => {
  const before = count("SELECT COUNT(*) c FROM audit_events");
  assert.throws(() => paidOrder("R5", 101));
  assert.equal(count("SELECT COUNT(*) c FROM audit_events"), before);
});

test("order: only the five current payment methods are accepted; legacy 'pos' is refused", () => {
  const withMethod = (method: string) => createOrder(db, deps, cashier, {
    invoiceNumber: `M-${method}`, saleType: "paid", lines: [{ productId: "p1", quantity: 1 }],
    payment: { method: method as never, amount: 100000 },
  });
  assert.throws(() => withMethod("pos"), /invalid_payment/);
  for (const m of ["cash", "pos1", "pos2", "bank", "transfer"]) assert.ok(withMethod(m).invoiceId);
});
