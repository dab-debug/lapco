// Lapco V3: order -> fulfilment -> customer survey -> dispute -> refund.
// Every public function is one atomic transaction: role check, business rule,
// write, audit entry. The database triggers (migrations 001-005) are the last
// line of defence; this layer adds roles, server-set prices and the audit chain.

export type Role =
  | "owner" | "ceo" | "manager" | "cashier" | "accounts" | "sales" | "worker"
  | "customer" | "agent" | "distributor" | "read-only";

export interface Actor { id: string; role: Role }

/** `transaction` must be re-entrant: a nested call joins (or savepoints inside) the outer one. */
export interface Db {
  run(sql: string, params?: unknown[]): void;
  get<T = Record<string, unknown>>(sql: string, params?: unknown[]): T | undefined;
  all<T = Record<string, unknown>>(sql: string, params?: unknown[]): T[];
  transaction<T>(fn: () => T): T;
}

export interface Deps {
  now(): string;
  newId(): string;
  hash(input: string): string;
}

export class WorkflowError extends Error {
  code: string;
  detail: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "WorkflowError";
    this.code = code;
    this.detail = message;
  }
}

const fail = (code: string, message: string): never => {
  throw new WorkflowError(code, message);
};

interface Ctx { db: Db; deps: Deps; actor: Actor; correlationId: string }

function tx<T>(db: Db, deps: Deps, actor: Actor, fn: (c: Ctx) => T): T {
  try {
    return db.transaction(() => fn({ db, deps, actor, correlationId: deps.newId() }));
  } catch (e) {
    if (e instanceof WorkflowError) throw e;
    throw new WorkflowError("db_rejected", e instanceof Error ? e.message : String(e));
  }
}

function requireRole(actor: Actor, allowed: readonly Role[]): void {
  if (!allowed.includes(actor.role)) {
    fail("forbidden", `role '${actor.role}' may not perform this action`);
  }
}

function must<T>(row: T | undefined, what: string): T {
  if (row === undefined) fail("not_found", `${what} not found`);
  return row as T;
}

const blank = (s: string | undefined): boolean => s === undefined || s.trim().length === 0;

export interface AuditArgs {
  entityType: string;
  entityId: string;
  action: string;
  reason?: string | null | undefined;
  before?: unknown;
  after?: unknown;
}

/**
 * Internal action names -> the AuditEntityType / AuditAction values in the audit contract.
 * The contract (not this file) is the source of truth for what the audit trail may contain.
 */
const CONTRACT_AUDIT: Readonly<Record<string, readonly [string, string]>> = {
  "order.created": ["invoice", "create"],
  "fulfilment.assigned": ["order-fulfilment", "fulfilment-updated"],
  "fulfilment.accepted": ["order-fulfilment", "fulfilment-updated"],
  "fulfilment.rejected": ["order-fulfilment", "fulfilment-updated"],
  "fulfilment.supplied": ["order-fulfilment", "fulfilment-updated"],
  "rejected_order.resolved_refund": ["order-fulfilment", "fulfilment-updated"],
  "rejected_order.resolved_difference": ["order-fulfilment", "fulfilment-updated"],
  "survey.requested": ["customer-survey", "create"],
  "survey.answered": ["customer-survey", "survey-recorded"],
  "dispute.opened": ["dispute", "dispute-opened"],
  "dispute.investigating": ["dispute", "revise"],
  "dispute.resolved": ["dispute", "revise"],
  "refund.requested": ["refund-request", "refund-requested"],
  "refund.approved": ["refund-request", "refund-approved"],
  "refund.rejected": ["refund-request", "refund-rejected"],
  "refund.completed": ["payment-reversal", "refund-reversed"],
};

function audit(c: Ctx, requested: AuditArgs): void {
  const mapped = CONTRACT_AUDIT[requested.action];
  const a: AuditArgs = mapped ? { ...requested, entityType: mapped[0], action: mapped[1] } : requested;
  const last = c.db.get<{ s: number; h: string }>(
    "SELECT sequence_number AS s, event_hash AS h FROM audit_events ORDER BY sequence_number DESC LIMIT 1",
  );
  const seq = (last?.s ?? 0) + 1;
  const prev = last?.h ?? null;
  const now = c.deps.now();
  const before = a.before === undefined ? null : JSON.stringify(a.before);
  const after = a.after === undefined ? null : JSON.stringify(a.after);
  const reason = a.reason ?? null;
  const eventHash = c.deps.hash(
    JSON.stringify([seq, prev, c.actor.id, c.actor.role, a.entityType, a.entityId, a.action, reason, before, after, c.correlationId, now]),
  );
  c.db.run(
    `INSERT INTO audit_events (id, sequence_number, previous_hash, event_hash, actor_id, actor_role,
       entity_type, entity_id, action, reason, before_snapshot, after_snapshot,
       correlation_id, business_date, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [c.deps.newId(), seq, prev, eventHash, c.actor.id, c.actor.role, a.entityType, a.entityId,
      a.action, reason, before, after, c.correlationId, now.slice(0, 10), now],
  );
}

/** Standalone audit entry (used by the sync layer to log rejected attempts). */
export function recordAudit(db: Db, deps: Deps, actor: Actor, args: AuditArgs): void {
  tx(db, deps, actor, (c) => audit(c, args));
}

// ------------------------------------------------------------------ rows
interface FulfilmentRow {
  id: string; invoice_id: string; status: string; assigned_worker_id: string | null;
}
interface RefundRow {
  id: string; dispute_id: string | null; fulfilment_id: string | null; invoice_id: string;
  requested_amount: number; approved_amount: number | null; status: string; reason: string;
  requested_by: string;
}
interface DisputeRow { id: string; invoice_id: string; status: string }

// ----------------------------------------------------------------- queries
export function refundableBalance(db: Db, invoiceId: string): number {
  const paid = db.get<{ v: number }>("SELECT COALESCE(SUM(amount),0) AS v FROM payments WHERE invoice_id=?", [invoiceId])!.v;
  const reversed = db.get<{ v: number }>(
    `SELECT COALESCE(SUM(r.amount),0) AS v FROM payment_reversals r
     JOIN payments p ON p.id = r.payment_id WHERE p.invoice_id=?`, [invoiceId])!.v;
  const reserved = db.get<{ v: number }>(
    `SELECT COALESCE(SUM(rr.approved_amount - COALESCE(
        (SELECT SUM(pr.amount) FROM payment_reversals pr WHERE pr.refund_request_id = rr.id), 0)), 0) AS v
     FROM refund_requests rr WHERE rr.invoice_id=? AND rr.status='approved'`, [invoiceId])!.v;
  return paid - reversed - reserved;
}

export function getOrderLifecycle(db: Db, invoiceId: string) {
  const q = <T>(sql: string) => db.all<T>(sql, [invoiceId]);
  return {
    invoice: db.get<{ id: string; invoice_number: string; total: number; sale_type: string; status: string }>(
      "SELECT * FROM invoices WHERE id=?", [invoiceId]),
    payments: q<{ id: string; amount: number; method: string }>("SELECT * FROM payments WHERE invoice_id=? ORDER BY created_at, id"),
    fulfilment: db.get<{ id: string; status: string }>("SELECT * FROM order_fulfilment WHERE invoice_id=?", [invoiceId]),
    resolution: db.get<{ id: string; resolution_type: string }>("SELECT * FROM rejected_order_resolutions WHERE invoice_id=?", [invoiceId]),
    survey: db.get<{ id: string; status: string }>("SELECT * FROM customer_surveys WHERE invoice_id=?", [invoiceId]),
    dispute: db.get<{ id: string; status: string }>("SELECT * FROM disputes WHERE invoice_id=?", [invoiceId]),
    refunds: q<{ id: string; status: string; requested_amount: number; approved_amount: number | null }>(
      "SELECT * FROM refund_requests WHERE invoice_id=? ORDER BY created_at, id"),
    reversals: q<{ id: string; amount: number; payment_reference: string | null }>(
      `SELECT r.* FROM payment_reversals r JOIN payments p ON p.id=r.payment_id
       WHERE p.invoice_id=? ORDER BY r.created_at, r.id`),
  };
}

// ----------------------------------------------------------------- orders
export interface OrderLineInput { productId: string; quantity: number }
/** New payments use these five. "pos" is a legacy V2 value: the importer must map or reject it. */
export const PAYMENT_METHODS = ["cash", "pos1", "pos2", "bank", "transfer"] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];
export interface PaymentInput { method: PaymentMethod; amount: number; paidBy?: string }
export interface CreateOrderInput {
  /** Client-chosen id so offline devices can reference the record before sync. */
  id?: string;
  fulfilmentId?: string;
  invoiceNumber: string;
  invoiceDate?: string;
  customerName?: string;
  saleType: "paid" | "credit";
  lines: OrderLineInput[];
  discount?: number;
  payment?: PaymentInput;
}

const SELLERS: readonly Role[] = ["cashier", "manager", "ceo", "owner"];
const DISCOUNTERS: readonly Role[] = ["manager", "ceo", "owner"];

function createInvoice(c: Ctx, input: CreateOrderInput, queueFulfilment: boolean) {
  requireRole(c.actor, SELLERS);
  const discount = input.discount ?? 0;
  if (discount > 0) requireRole(c.actor, DISCOUNTERS);
  if (discount < 0 || !Number.isInteger(discount)) fail("invalid_input", "discount must be a non-negative whole number");
  if (input.lines.length === 0) fail("invalid_input", "an order needs at least one line");
  if (blank(input.invoiceNumber)) fail("invalid_input", "invoice number is required");

  const now = c.deps.now();
  const priced = input.lines.map((l) => {
    if (!(l.quantity > 0)) fail("invalid_input", "quantity must be positive");
    const p = must(
      c.db.get<{ id: string; name: string; selling_price: number }>(
        "SELECT id, name, selling_price FROM products WHERE id=? AND active=1", [l.productId]),
      `product ${l.productId}`);
    return { productId: p.id, name: p.name, quantity: l.quantity, unitPrice: p.selling_price, lineTotal: Math.round(l.quantity * p.selling_price) };
  });
  const gross = priced.reduce((s, l) => s + l.lineTotal, 0);
  if (discount > gross) fail("invalid_input", "discount exceeds gross");
  const total = gross - discount;

  if (input.payment && !PAYMENT_METHODS.includes(input.payment.method)) {
    fail("invalid_payment", `payment method must be one of ${PAYMENT_METHODS.join(", ")} ('pos' is a legacy V2 value; use pos1 or pos2)`);
  }
  if (input.saleType === "paid") {
    if (!input.payment || input.payment.amount !== total) {
      fail("invalid_payment", `a paid order needs a payment equal to the total (${total})`);
    }
  } else if (input.payment) {
    fail("invalid_payment", "a credit order cannot carry a payment at creation");
  }

  const invoiceId = input.id ?? c.deps.newId();
  c.db.run(
    `INSERT INTO invoices (id, invoice_number, invoice_date, customer_name, gross, discount, total,
       status, revision, created_at, updated_at, sale_type)
     VALUES (?,?,?,?,?,?,?,'posted',1,?,?,?)`,
    [invoiceId, input.invoiceNumber, input.invoiceDate ?? now.slice(0, 10), input.customerName ?? "",
      gross, discount, total, now, now, input.saleType],
  );
  for (const l of priced) {
    c.db.run(
      `INSERT INTO invoice_lines (id, invoice_id, product_id, product_name_snapshot, quantity, unit_price)
       VALUES (?,?,?,?,?,?)`,
      [c.deps.newId(), invoiceId, l.productId, l.name, l.quantity, l.unitPrice],
    );
  }
  if (input.payment) {
    c.db.run(
      `INSERT INTO payments (id, invoice_id, payment_date, amount, method, paid_by, created_at)
       VALUES (?,?,?,?,?,?,?)`,
      [c.deps.newId(), invoiceId, now.slice(0, 10), input.payment.amount, input.payment.method, input.payment.paidBy ?? input.customerName ?? "", now],
    );
  }
  let fulfilmentId: string | null = null;
  if (queueFulfilment) {
    fulfilmentId = input.fulfilmentId ?? c.deps.newId();
    c.db.run("INSERT INTO order_fulfilment (id, invoice_id, queued_at) VALUES (?,?,?)", [fulfilmentId, invoiceId, now]);
  }
  audit(c, {
    entityType: "invoice", entityId: invoiceId, action: "order.created",
    after: { invoiceNumber: input.invoiceNumber, saleType: input.saleType, gross, discount, total, lines: priced.map((l) => ({ productId: l.productId, quantity: l.quantity, unitPrice: l.unitPrice })) },
  });
  return { invoiceId, fulfilmentId };
}

export function createOrder(db: Db, deps: Deps, actor: Actor, input: CreateOrderInput) {
  return tx(db, deps, actor, (c) => createInvoice(c, input, true));
}

// ------------------------------------------------------------ fulfilment
const MANAGERS: readonly Role[] = ["manager", "ceo", "owner"];

function fulfilmentOf(c: Ctx, id: string): FulfilmentRow {
  return must(c.db.get<FulfilmentRow>("SELECT id, invoice_id, status, assigned_worker_id FROM order_fulfilment WHERE id=?", [id]), "fulfilment");
}

export function assignWorker(db: Db, deps: Deps, actor: Actor, input: { fulfilmentId: string; workerId: string }) {
  return tx(db, deps, actor, (c) => {
    requireRole(actor, MANAGERS);
    const f = fulfilmentOf(c, input.fulfilmentId);
    if (f.status !== "queued" && f.status !== "accepted") fail("invalid_state", `cannot assign a ${f.status} order`);
    c.db.run("UPDATE order_fulfilment SET assigned_worker_id=? WHERE id=?", [input.workerId, f.id]);
    audit(c, { entityType: "fulfilment", entityId: f.id, action: "fulfilment.assigned", before: { workerId: f.assigned_worker_id }, after: { workerId: input.workerId } });
  });
}

export function decideFulfilment(
  db: Db, deps: Deps, actor: Actor,
  input: { fulfilmentId: string; decision: "accept" | "reject"; note?: string; reason?: string },
) {
  return tx(db, deps, actor, (c) => {
    requireRole(actor, ["worker", ...MANAGERS]);
    const f = fulfilmentOf(c, input.fulfilmentId);
    if (actor.role === "worker" && f.assigned_worker_id !== actor.id) fail("forbidden", "this order is not assigned to you");
    if (f.status !== "queued") fail("invalid_state", `order is already ${f.status}`);
    if (input.decision === "reject" && blank(input.reason)) fail("invalid_input", "a rejection reason is required");
    const status = input.decision === "accept" ? "accepted" : "rejected";
    c.db.run(
      `UPDATE order_fulfilment SET status=?, decided_by=?, decision_role=?, decision_note=?,
         rejected_reason=?, decided_at=? WHERE id=?`,
      [status, actor.id, actor.role === "worker" ? "worker" : "manager", input.note ?? null,
        input.decision === "reject" ? input.reason!.trim() : null, c.deps.now(), f.id],
    );
    audit(c, { entityType: "fulfilment", entityId: f.id, action: `fulfilment.${status}`, reason: input.reason ?? input.note ?? null, before: { status: f.status }, after: { status } });
  });
}

function newSurvey(c: Ctx, invoiceId: string, fulfilmentId: string): string {
  const id = `survey-${fulfilmentId}`; // one survey per order, so the id is predictable offline
  c.db.run("INSERT INTO customer_surveys (id, invoice_id, fulfilment_id, created_at) VALUES (?,?,?,?)", [id, invoiceId, fulfilmentId, c.deps.now()]);
  audit(c, { entityType: "survey", entityId: id, action: "survey.requested", after: { invoiceId, fulfilmentId, status: "awaiting_response" } });
  return id;
}

export function markSupplied(db: Db, deps: Deps, actor: Actor, input: { fulfilmentId: string }) {
  return tx(db, deps, actor, (c) => {
    requireRole(actor, ["worker", ...MANAGERS]);
    const f = fulfilmentOf(c, input.fulfilmentId);
    if (actor.role === "worker" && f.assigned_worker_id !== actor.id) fail("forbidden", "this order is not assigned to you");
    if (f.status !== "accepted" && f.status !== "preparing") fail("invalid_state", `cannot supply a ${f.status} order`);
    c.db.run("UPDATE order_fulfilment SET status='supplied', supplied_by=?, supplied_at=? WHERE id=?", [actor.id, c.deps.now(), f.id]);
    audit(c, { entityType: "fulfilment", entityId: f.id, action: "fulfilment.supplied", before: { status: f.status }, after: { status: "supplied" } });
    return { surveyId: newSurvey(c, f.invoice_id, f.id) };
  });
}

// -------------------------------------------------- rejected-order resolution
function rejectedFulfilment(c: Ctx, id: string): FulfilmentRow {
  const f = fulfilmentOf(c, id);
  if (f.status !== "rejected") fail("invalid_state", "only a rejected order can be resolved this way");
  if (c.db.get("SELECT 1 FROM rejected_order_resolutions WHERE fulfilment_id=?", [id])) fail("invalid_state", "this rejected order is already resolved");
  return f;
}

export function resolveRejectedWithRefund(
  db: Db, deps: Deps, actor: Actor, input: { fulfilmentId: string; refundId: string; note: string },
) {
  return tx(db, deps, actor, (c) => {
    requireRole(actor, ["cashier"]);
    const f = rejectedFulfilment(c, input.fulfilmentId);
    if (blank(input.note)) fail("invalid_input", "a resolution note is required");
    const rf = must(c.db.get<RefundRow>("SELECT * FROM refund_requests WHERE id=?", [input.refundId]), "refund");
    if (rf.fulfilment_id !== f.id) fail("invalid_input", "that refund belongs to a different order");
    if (rf.status !== "approved" && rf.status !== "completed") fail("invalid_state", "the refund must be approved first");
    const id = c.deps.newId();
    c.db.run(
      `INSERT INTO rejected_order_resolutions (id, fulfilment_id, invoice_id, resolution_type, refund_request_id,
         note, resolved_by, resolver_role, resolved_at) VALUES (?,?,?,?,?,?,?,'cashier',?)`,
      [id, f.id, f.invoice_id, "refund", rf.id, input.note.trim(), actor.id, c.deps.now()],
    );
    audit(c, { entityType: "fulfilment", entityId: f.id, action: "rejected_order.resolved_refund", reason: input.note, after: { refundId: rf.id } });
    return { resolutionId: id, surveyId: newSurvey(c, f.invoice_id, f.id) };
  });
}

export function resolveRejectedWithDifference(
  db: Db, deps: Deps, actor: Actor,
  input: { fulfilmentId: string; note: string; invoiceNumber: string; lines: OrderLineInput[]; payment?: PaymentInput; customerName?: string },
) {
  return tx(db, deps, actor, (c) => {
    requireRole(actor, ["cashier"]);
    const f = rejectedFulfilment(c, input.fulfilmentId);
    if (blank(input.note)) fail("invalid_input", "a resolution note is required");
    const diff = createInvoice(c, {
      invoiceNumber: input.invoiceNumber, customerName: input.customerName ?? "",
      saleType: input.payment ? "paid" : "credit", lines: input.lines,
      ...(input.payment ? { payment: input.payment } : {}),
    }, false);
    const id = c.deps.newId();
    c.db.run(
      `INSERT INTO rejected_order_resolutions (id, fulfilment_id, invoice_id, resolution_type, difference_invoice_id,
         note, resolved_by, resolver_role, resolved_at) VALUES (?,?,?,?,?,?,?,'cashier',?)`,
      [id, f.id, f.invoice_id, "add_difference", diff.invoiceId, input.note.trim(), actor.id, c.deps.now()],
    );
    audit(c, { entityType: "fulfilment", entityId: f.id, action: "rejected_order.resolved_difference", reason: input.note, after: { differenceInvoiceId: diff.invoiceId } });
    return { resolutionId: id, differenceInvoiceId: diff.invoiceId, surveyId: newSurvey(c, f.invoice_id, f.id) };
  });
}

// ------------------------------------------------------------------ survey
export function recordSurveyResponse(
  db: Db, deps: Deps, actor: Actor,
  input: { surveyId: string; status: "satisfied" | "dissatisfied"; comment?: string },
): { disputeId?: string } {
  return tx(db, deps, actor, (c) => {
    requireRole(actor, ["customer", "cashier", "manager", "ceo", "owner"]);
    const s = must(c.db.get<{ id: string; invoice_id: string; status: string }>("SELECT id, invoice_id, status FROM customer_surveys WHERE id=?", [input.surveyId]), "survey");
    if (s.status !== "awaiting_response") fail("invalid_state", "this survey has already been answered");
    const customerAnswer = actor.role === "customer";
    c.db.run(
      `UPDATE customer_surveys SET status=?, response_source=?, respondent_id=?, recorded_by=?, comment=?, submitted_at=?
       WHERE id=?`,
      [input.status, customerAnswer ? "customer" : "staff", customerAnswer ? actor.id : null,
        customerAnswer ? null : actor.id, input.comment ?? null, c.deps.now(), s.id],
    );
    audit(c, { entityType: "survey", entityId: s.id, action: "survey.answered", reason: input.comment ?? null, before: { status: s.status }, after: { status: input.status, source: customerAnswer ? "customer" : "staff" } });
    if (input.status !== "dissatisfied") return {};

    const disputeId = `dispute-${s.id}`; // one dispute per survey
    const now = c.deps.now();
    c.db.run(
      "INSERT INTO disputes (id, survey_id, invoice_id, complaint, created_at, updated_at) VALUES (?,?,?,?,?,?)",
      [disputeId, s.id, s.invoice_id, blank(input.comment) ? "Customer reported dissatisfaction (no details given)" : input.comment!.trim(), now, now],
    );
    audit(c, { entityType: "dispute", entityId: disputeId, action: "dispute.opened", after: { surveyId: s.id, invoiceId: s.invoice_id } });
    return { disputeId };
  });
}

// ----------------------------------------------------------------- dispute
function disputeOf(c: Ctx, id: string): DisputeRow {
  return must(c.db.get<DisputeRow>("SELECT id, invoice_id, status FROM disputes WHERE id=?", [id]), "dispute");
}

export function startInvestigation(db: Db, deps: Deps, actor: Actor, input: { disputeId: string }) {
  return tx(db, deps, actor, (c) => {
    requireRole(actor, ["cashier"]);
    const d = disputeOf(c, input.disputeId);
    if (d.status !== "open") fail("invalid_state", `a ${d.status} dispute cannot be investigated`);
    c.db.run("UPDATE disputes SET status='investigating', assigned_cashier_id=?, updated_at=? WHERE id=?", [actor.id, c.deps.now(), d.id]);
    audit(c, { entityType: "dispute", entityId: d.id, action: "dispute.investigating", before: { status: d.status }, after: { status: "investigating" } });
  });
}

export type ResolutionType = "replacement" | "correction" | "partial_refund" | "full_refund" | "no_refund";

export function resolveDispute(
  db: Db, deps: Deps, actor: Actor,
  input: { disputeId: string; resolutionType: ResolutionType; note: string; refundId?: string },
) {
  return tx(db, deps, actor, (c) => {
    requireRole(actor, ["cashier"]);
    const d = disputeOf(c, input.disputeId);
    if (d.status !== "open" && d.status !== "investigating") fail("invalid_state", `a ${d.status} dispute is closed`);
    if (blank(input.note)) fail("invalid_input", "a resolution note is required");

    if (input.resolutionType === "partial_refund" || input.resolutionType === "full_refund") {
      if (!input.refundId) fail("invalid_input", "a refund resolution needs the refund request");
      const rf = must(c.db.get<RefundRow>("SELECT * FROM refund_requests WHERE id=?", [input.refundId!]), "refund");
      if (rf.dispute_id !== d.id) fail("invalid_input", "that refund belongs to a different dispute");
      if (rf.status !== "approved" && rf.status !== "completed") fail("invalid_state", "the refund must be approved first");
      const paid = c.db.get<{ v: number }>("SELECT COALESCE(SUM(amount),0) AS v FROM payments WHERE invoice_id=?", [d.invoice_id])!.v;
      const approved = rf.approved_amount ?? 0;
      if (input.resolutionType === "full_refund" && approved !== paid) fail("invalid_state", `a full refund must equal the amount paid (${paid})`);
      if (input.resolutionType === "partial_refund" && approved >= paid) fail("invalid_state", "a partial refund must be less than the amount paid");
    }
    const now = c.deps.now();
    c.db.run(
      `UPDATE disputes SET status='resolved', resolution_type=?, resolution_note=?, resolved_by=?, resolved_at=?, updated_at=? WHERE id=?`,
      [input.resolutionType, input.note.trim(), actor.id, now, now, d.id],
    );
    audit(c, { entityType: "dispute", entityId: d.id, action: "dispute.resolved", reason: input.note, before: { status: d.status }, after: { status: "resolved", resolutionType: input.resolutionType, refundId: input.refundId ?? null } });
  });
}

// ------------------------------------------------------------------ refunds
export function requestRefund(
  db: Db, deps: Deps, actor: Actor,
  input: { id?: string; disputeId?: string; fulfilmentId?: string; amount: number; reason: string },
) {
  return tx(db, deps, actor, (c) => {
    requireRole(actor, ["cashier"]);
    if ((input.disputeId === undefined) === (input.fulfilmentId === undefined)) fail("invalid_input", "a refund needs exactly one source: a dispute or a rejected order");
    if (!Number.isInteger(input.amount) || input.amount <= 0) fail("invalid_input", "refund amount must be a positive whole number");
    if (blank(input.reason)) fail("invalid_input", "a refund reason is required");
    let invoiceId: string;
    if (input.disputeId !== undefined) {
      const d = disputeOf(c, input.disputeId);
      if (d.status === "resolved" || d.status === "rejected") fail("invalid_state", "that dispute is closed");
      invoiceId = d.invoice_id;
    } else {
      const f = fulfilmentOf(c, input.fulfilmentId!);
      if (f.status !== "rejected") fail("invalid_state", "refunds on orders are only for rejected orders");
      invoiceId = f.invoice_id;
    }
    const remaining = refundableBalance(c.db, invoiceId);
    if (input.amount > remaining) fail("exceeds_refundable", `requested ${input.amount} exceeds the remaining refundable balance (${remaining})`);
    const id = input.id ?? c.deps.newId();
    const now = c.deps.now();
    c.db.run(
      `INSERT INTO refund_requests (id, dispute_id, fulfilment_id, invoice_id, requested_amount, reason,
         requested_by, requested_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      [id, input.disputeId ?? null, input.fulfilmentId ?? null, invoiceId, input.amount, input.reason.trim(), actor.id, now, now, now],
    );
    audit(c, { entityType: "refund", entityId: id, action: "refund.requested", reason: input.reason, after: { invoiceId, amount: input.amount } });
    return { refundId: id, invoiceId };
  });
}

export function decideRefund(
  db: Db, deps: Deps, actor: Actor,
  input: { refundId: string; approve: boolean; approvedAmount?: number; rejectionReason?: string },
) {
  return tx(db, deps, actor, (c) => {
    requireRole(actor, MANAGERS);
    const rf = must(c.db.get<RefundRow>("SELECT * FROM refund_requests WHERE id=?", [input.refundId]), "refund");
    if (rf.requested_by === actor.id) fail("forbidden", "you cannot decide a refund you requested");
    if (rf.status !== "pending") fail("invalid_state", `refund is already ${rf.status}`);
    const now = c.deps.now();
    const approverRole = actor.role === "manager" ? "manager" : "ceo"; // owner acts as ceo
    if (input.approve) {
      const amount = input.approvedAmount ?? rf.requested_amount;
      if (!Number.isInteger(amount) || amount <= 0 || amount > rf.requested_amount) fail("invalid_input", "approved amount must be positive and not above the requested amount");
      c.db.run(
        `UPDATE refund_requests SET status='approved', approved_amount=?, approved_by=?, approver_role=?, approved_at=?, updated_at=? WHERE id=?`,
        [amount, actor.id, approverRole, now, now, rf.id],
      );
      audit(c, { entityType: "refund", entityId: rf.id, action: "refund.approved", before: { status: "pending" }, after: { status: "approved", approvedAmount: amount } });
    } else {
      if (blank(input.rejectionReason)) fail("invalid_input", "a rejection reason is required");
      c.db.run(
        `UPDATE refund_requests SET status='rejected', approved_by=?, approver_role=?, approved_at=?, rejection_reason=?, updated_at=? WHERE id=?`,
        [actor.id, approverRole, now, input.rejectionReason!.trim(), now, rf.id],
      );
      audit(c, { entityType: "refund", entityId: rf.id, action: "refund.rejected", reason: input.rejectionReason, before: { status: "pending" }, after: { status: "rejected" } });
    }
  });
}

export function recordReversal(db: Db, deps: Deps, actor: Actor, input: { refundId: string; paymentReference: string }) {
  return tx(db, deps, actor, (c) => {
    requireRole(actor, ["cashier", ...MANAGERS]);
    const rf = must(c.db.get<RefundRow>("SELECT * FROM refund_requests WHERE id=?", [input.refundId]), "refund");
    if (rf.status !== "approved") fail("invalid_state", `only an approved refund can be paid out (this one is ${rf.status})`);
    if (blank(input.paymentReference)) fail("invalid_input", "a payment reference is required");
    const done = c.db.get<{ v: number }>("SELECT COALESCE(SUM(amount),0) AS v FROM payment_reversals WHERE refund_request_id=?", [rf.id])!.v;
    let remaining = (rf.approved_amount ?? 0) - done;
    const payments = c.db.all<{ id: string; amount: number; reversed: number }>(
      `SELECT p.id, p.amount, COALESCE((SELECT SUM(r.amount) FROM payment_reversals r WHERE r.payment_id=p.id),0) AS reversed
       FROM payments p WHERE p.invoice_id=? ORDER BY p.payment_date, p.created_at, p.id`, [rf.invoice_id]);
    const ids: string[] = [];
    const now = c.deps.now();
    for (const p of payments) {
      if (remaining <= 0) break;
      const take = Math.min(remaining, p.amount - p.reversed);
      if (take <= 0) continue;
      const id = c.deps.newId();
      c.db.run(
        `INSERT INTO payment_reversals (id, payment_id, refund_request_id, amount, reason, reversed_by, payment_reference, reversed_at, created_at)
         VALUES (?,?,?,?,?,?,?,?,?)`,
        [id, p.id, rf.id, take, rf.reason, actor.id, input.paymentReference.trim(), now, now],
      );
      ids.push(id);
      remaining -= take;
    }
    if (remaining > 0) fail("exceeds_refundable", "the original payments cannot cover this refund");
    c.db.run("UPDATE refund_requests SET status='completed', updated_at=? WHERE id=?", [now, rf.id]);
    audit(c, { entityType: "refund", entityId: ids[0] ?? rf.id, action: "refund.completed", reason: rf.reason, before: { status: "approved" }, after: { status: "completed", refundId: rf.id, reversalIds: ids, paymentReference: input.paymentReference.trim() } });
    return { reversalIds: ids };
  });
}
