// Lapco V3: server-side sync. Receives one SyncEvent from a device, decides
// accepted / duplicate / rejected, and applies it through the workflow layer.
//
// Guarantees (spec section 2):
//  - identity comes from the signed-in actor, never from the event
//  - the same idempotency key is applied once; a replay gets the original revision
//  - events from one device are applied strictly in sequence
//  - a stale expectedRevision is a conflict, never a silent overwrite
//  - an event applies completely or not at all (one transaction)
//
// A rejected event is not stored and does not use up its sequence number, so a
// corrected retry of the same event can still succeed. Rejections are not audit
// events: the audit contract records mutations only.
import { SyncRejectedError } from "./contracts.js";
import type { SyncEvent, SyncOperation, SyncResult } from "./contracts.js";
 import {
  PAYMENT_METHODS,
  WorkflowError,
  createOrder,
  assignWorker,
  decideFulfilment,
  markSupplied,
  recordSurveyResponse,
  startInvestigation,
  resolveDispute,
  requestRefund,
  decideRefund,
  recordReversal,
  type Actor,
  type Db,
  type Deps,
  type OrderLineInput,
  type PaymentInput,
  type ResolutionType,
} from "./workflow.js";
export { SyncRejectedError };
export type { SyncResult };

export interface HandlerContext {
  db: Db;
  deps: Deps;
  actor: Actor;
  event: SyncEvent;
}
/** Applies one event. Throw to reject; everything it wrote is then rolled back. */
export type SyncHandler = (ctx: HandlerContext) => void;
/** Keyed `${entityType}.${operation}`, for example "order.create". */
export type HandlerMap = Readonly<Record<string, SyncHandler>>;

// ---------------------------------------------------------------- results
class Rejection extends Error {
  code: string;
  retryable: boolean;
  constructor(code: string, message: string, retryable: boolean) {
    super(message);
    this.name = "Rejection";
    this.code = code;
    this.retryable = retryable;
  }
}

const rejected = (code: string, message: string, retryable: boolean): SyncResult =>
  ({ status: "rejected", code, message, retryable });

/** Bridge to the client's SyncTransport: success returns, rejection throws. */
export function acknowledgementOf(result: SyncResult): { accepted: true; serverRevision: number } {
  if (result.status === "rejected") {
    throw new SyncRejectedError(result.code, result.message, result.retryable);
  }
  return { accepted: true, serverRevision: result.serverRevision };
}

// ------------------------------------------------------------- validation
const OPERATIONS: readonly SyncOperation[] = ["create", "update", "void"];
const text = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

function validate(e: unknown): string | null {
  if (typeof e !== "object" || e === null) return "event must be an object";
  const r = e as Record<string, unknown>;
  for (const k of ["id", "deviceId", "idempotencyKey", "entityType", "entityId", "createdAt"]) {
    if (!text(r[k])) return `${k} is required`;
  }
  if (!("payload" in r) || r["payload"] === undefined) return "payload is required";
  if (!Number.isSafeInteger(r["sequenceNumber"]) || (r["sequenceNumber"] as number) < 1) return "sequenceNumber must be a positive integer";
  if (!Number.isSafeInteger(r["expectedRevision"]) || (r["expectedRevision"] as number) < 0) return "expectedRevision must be a non-negative integer";
  if (!OPERATIONS.includes(r["operation"] as SyncOperation)) return "operation must be create, update or void";
  return null;
}

// ----------------------------------------------------------- main entry
interface ProcessedRow {
  device_id: string; sequence_number: number; entity_type: string;
  entity_id: string; operation: string; revision_after: number;
}
interface RevisionRow { revision: number; voided: number }

export function processSyncEvent(
  db: Db, deps: Deps, actor: Actor | null, event: SyncEvent,
  handlers: HandlerMap = defaultHandlers,
): SyncResult {
  const problem = validate(event);
  if (problem !== null) return rejected("invalid_event", problem, false);
  if (actor === null) return rejected("unauthenticated", "Sign in before syncing", true);

  try {
    return db.transaction(() => apply(db, deps, actor, event, handlers));
  } catch (e) {
    if (e instanceof Rejection) return rejected(e.code, e.message, e.retryable);
    if (e instanceof WorkflowError) return rejected(e.code, e.detail, false);
    return rejected("handler_error", e instanceof Error ? e.message : String(e), false);
  }
}

function apply(db: Db, deps: Deps, actor: Actor, event: SyncEvent, handlers: HandlerMap): SyncResult {
  // 1. Idempotency: the same key means the same event, already applied.
  const seen = db.get<ProcessedRow>("SELECT * FROM sync_events_processed WHERE idempotency_key = ?", [event.idempotencyKey]);
  if (seen) {
    const same =
      seen.device_id === event.deviceId && seen.sequence_number === event.sequenceNumber &&
      seen.entity_type === event.entityType && seen.entity_id === event.entityId &&
      seen.operation === event.operation;
    if (!same) throw new Rejection("idempotency_key_reuse", "this idempotency key belongs to a different event", false);
    return { status: "duplicate", serverRevision: seen.revision_after };
  }

  // 2. Strict per-device sequence.
  const last = db.get<{ s: number }>("SELECT COALESCE(MAX(sequence_number), 0) AS s FROM sync_events_processed WHERE device_id = ?", [event.deviceId])!.s;
  if (event.sequenceNumber <= last) throw new Rejection("sequence_replay", `sequence ${event.sequenceNumber} was already used by this device`, false);
  if (event.sequenceNumber > last + 1) throw new Rejection("sequence_gap", `expected sequence ${last + 1}, got ${event.sequenceNumber}`, true);

  // 3. Known operation?
  const handler = handlers[`${event.entityType}.${event.operation}`];
  if (!handler) throw new Rejection("unsupported_operation", `${event.entityType}.${event.operation} is not supported`, false);

  // 4. Revision check. An entity the server created itself (no revision row yet) is at revision 1.
  const row = db.get<RevisionRow>("SELECT revision, voided FROM sync_entity_revisions WHERE entity_type = ? AND entity_id = ?", [event.entityType, event.entityId]);
  let current: number;
  if (event.operation === "create") {
    if (row || event.expectedRevision !== 0) throw new Rejection("revision_conflict", `${event.entityType} ${event.entityId} already exists or expectedRevision is not 0`, false);
    current = 0;
  } else {
    if (row?.voided === 1) throw new Rejection("entity_voided", `${event.entityType} ${event.entityId} is voided`, false);
    current = row?.revision ?? 1;
    if (event.expectedRevision !== current) throw new Rejection("revision_conflict", `expected revision ${event.expectedRevision} but the server is at ${current}`, false);
  }

  // 5. Apply through the workflow layer (roles, rules and audit live there).
  handler({ db, deps, actor, event });

  // 6. Record the event and move the revision forward.
  const revision = current + 1;
  const now = deps.now();
  db.run(
    `INSERT INTO sync_events_processed (id, device_id, sequence_number, idempotency_key, entity_type, entity_id,
       operation, actor_id, outcome, code, revision_after, received_at)
     VALUES (?,?,?,?,?,?,?,?,'accepted',NULL,?,?)`,
    [event.id, event.deviceId, event.sequenceNumber, event.idempotencyKey, event.entityType, event.entityId,
      event.operation, actor.id, revision, now],
  );
  db.run(
    `INSERT INTO sync_entity_revisions (entity_type, entity_id, revision, voided, updated_at) VALUES (?,?,?,?,?)
     ON CONFLICT(entity_type, entity_id) DO UPDATE SET revision = excluded.revision, voided = excluded.voided, updated_at = excluded.updated_at`,
    [event.entityType, event.entityId, revision, event.operation === "void" ? 1 : 0, now],
  );
  return { status: "accepted", serverRevision: revision };
}

// ------------------------------------------------------ payload parsing
type Obj = Record<string, unknown>;
const bad = (m: string): never => { throw new WorkflowError("invalid_payload", m); };
const obj = (v: unknown, what: string): Obj =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : bad(`${what} must be an object`);
const str = (o: Obj, k: string): string => (text(o[k]) ? (o[k] as string) : bad(`${k} is required`));
const optStr = (o: Obj, k: string): string | undefined => {
  const v = o[k];
  if (v === undefined || v === null) return undefined;
  return typeof v === "string" ? v : bad(`${k} must be text`);
};
const num = (o: Obj, k: string): number =>
  typeof o[k] === "number" && Number.isFinite(o[k]) ? (o[k] as number) : bad(`${k} must be a number`);
const optNum = (o: Obj, k: string): number | undefined => (o[k] === undefined || o[k] === null ? undefined : num(o, k));
const lines = (o: Obj): OrderLineInput[] => {
  const raw = o["lines"];
  if (!Array.isArray(raw)) return bad("lines must be a list");
  return raw.map((l) => {
    const line = obj(l, "line");
    return { productId: str(line, "productId"), quantity: num(line, "quantity") };
  });
};
const isPaymentMethod = (
  value: string
): value is PaymentInput["method"] =>
  (PAYMENT_METHODS as readonly string[]).includes(value);

const payment = (o: Obj): PaymentInput | undefined => {
  if (o["payment"] === undefined || o["payment"] === null) return undefined;

  const p = obj(o["payment"], "payment");
  const method = str(p, "method");

  if (!isPaymentMethod(method)) {
    return bad(
      `payment method must be one of ${PAYMENT_METHODS.join(", ")} ('pos' is a legacy V2 value; use pos1 or pos2)`
    );
  }

  const paidBy = optStr(p, "paidBy");

  return {
    method,
    amount: num(p, "amount"),
    ...(paidBy !== undefined ? { paidBy } : {})
  };
};
// ------------------------------------------------------------- handlers
/**!const isPaymentMethod = (value: string): value is PaymentInput["method"] =>
  (PAYMENT_METHODS as readonly string[]).includes(value);

const payment = (o: Obj): PaymentInput | undefined => {
  if (o["payment"] === undefined || o["payment"] === null) return undefined;

  const p = obj(o["payment"], "payment");
  const method = str(p, "method");

  if (!isPaymentMethod(method)) {
    return bad(
      `payment method must be one of ${PAYMENT_METHODS.join(", ")} ('pos' is a legacy V2 value; use pos1 or pos2)`
    );
  }

  const paidBy = optStr(p, "paidBy");

  return {
    method,
    amount: num(p, "amount"),
    ...(paidBy !== undefined ? { paidBy } : {})
  };
};
 * Entity ids are chosen by the device so an offline client can refer to records
 * before the server has seen them:
 *   order id = invoice id        fulfilment id = `ful-${orderId}`
 *   survey id = `survey-${fulfilmentId}`    dispute id = `dispute-${surveyId}`
 *   refund id = the refund create event's entityId
 */
export const defaultHandlers: HandlerMap = {
  "order.create": ({ db, deps, actor, event }) => {
    const p = obj(event.payload, "payload");
    const saleType = p["saleType"] === "paid" || p["saleType"] === "credit" ? p["saleType"] : bad("saleType must be paid or credit");
    const customerName = optStr(p, "customerName");
    const invoiceDate = optStr(p, "invoiceDate");
    const discount = optNum(p, "discount");
    const pay = payment(p);
    createOrder(db, deps, actor, {
      id: event.entityId,
      fulfilmentId: `ful-${event.entityId}`,
      invoiceNumber: str(p, "invoiceNumber"),
      saleType,
      lines: lines(p),
      ...(customerName !== undefined ? { customerName } : {}),
      ...(invoiceDate !== undefined ? { invoiceDate } : {}),
      ...(discount !== undefined ? { discount } : {}),
      ...(pay !== undefined ? { payment: pay } : {}),
    });
  },

  "fulfilment.update": ({ db, deps, actor, event }) => {
    const p = obj(event.payload, "payload");
    const fulfilmentId = event.entityId;
    const action = str(p, "action");
    if (action === "assign") assignWorker(db, deps, actor, { fulfilmentId, workerId: str(p, "workerId") });
    else if (action === "accept") {
      const note = optStr(p, "note");
      decideFulfilment(db, deps, actor, { fulfilmentId, decision: "accept", ...(note !== undefined ? { note } : {}) });
    } else if (action === "reject") decideFulfilment(db, deps, actor, { fulfilmentId, decision: "reject", reason: str(p, "reason") });
    else if (action === "supply") markSupplied(db, deps, actor, { fulfilmentId });
    else bad(`unknown fulfilment action '${action}'`);
  },

  "survey.update": ({ db, deps, actor, event }) => {
    const p = obj(event.payload, "payload");
    const status = p["status"] === "satisfied" || p["status"] === "dissatisfied" ? p["status"] : bad("status must be satisfied or dissatisfied");
    const comment = optStr(p, "comment");
    recordSurveyResponse(db, deps, actor, { surveyId: event.entityId, status, ...(comment !== undefined ? { comment } : {}) });
  },

  "dispute.update": ({ db, deps, actor, event }) => {
    const p = obj(event.payload, "payload");
    const disputeId = event.entityId;
    const action = str(p, "action");
    if (action === "investigate") startInvestigation(db, deps, actor, { disputeId });
    else if (action === "resolve") {
      const refundId = optStr(p, "refundId");
      resolveDispute(db, deps, actor, {
        disputeId, resolutionType: str(p, "resolutionType") as ResolutionType, note: str(p, "note"),
        ...(refundId !== undefined ? { refundId } : {}),
      });
    } else bad(`unknown dispute action '${action}'`);
  },

  "refund.create": ({ db, deps, actor, event }) => {
    const p = obj(event.payload, "payload");
    const disputeId = optStr(p, "disputeId");
    const fulfilmentId = optStr(p, "fulfilmentId");
    requestRefund(db, deps, actor, {
      id: event.entityId, amount: num(p, "amount"), reason: str(p, "reason"),
      ...(disputeId !== undefined ? { disputeId } : {}),
      ...(fulfilmentId !== undefined ? { fulfilmentId } : {}),
    });
  },

  "refund.update": ({ db, deps, actor, event }) => {
    const p = obj(event.payload, "payload");
    const refundId = event.entityId;
    const action = str(p, "action");
    if (action === "approve") {
      const approvedAmount = optNum(p, "approvedAmount");
      decideRefund(db, deps, actor, { refundId, approve: true, ...(approvedAmount !== undefined ? { approvedAmount } : {}) });
    } else if (action === "reject") decideRefund(db, deps, actor, { refundId, approve: false, rejectionReason: str(p, "rejectionReason") });
    else if (action === "reverse") recordReversal(db, deps, actor, { refundId, paymentReference: str(p, "paymentReference") });
    else bad(`unknown refund action '${action}'`);
  },
};
