import type { DomainError, ISODate, Money, PaymentMethod } from "./types.js";

/* ---------- Actors ---------- */

export type AuditRole =
  | "owner"
  | "ceo"
  | "manager"
  | "cashier"
  | "accounts"
  | "sales"
  | "worker"
  | "read-only viewer";

export type StaffAuditRole = Exclude<AuditRole, "owner" | "read-only viewer">;

export interface OwnerActor {
  id: string;
  displayName: string;
  role: "owner";
}

export interface ViewerActor {
  id: string;
  displayName: string;
  role: "read-only viewer";
}

export interface StaffActor {
  id: string;
  displayName: string;
  role: StaffAuditRole;
}

export type AuditActor = OwnerActor | StaffActor;

/* ---------- Primitives ---------- */

export type Sha256 = `sha256:${string}`;

/** Variances can be negative, so they cannot use Money (non-negative). */
export type SignedMoney = number & { readonly __brand: "SignedMoneyMinorUnits" };

/**
 * "pos" is a legacy V2 value. New payments must use pos1 or pos2, and the
 * importer must map or reject "pos". Reconciliation never sees it.
 */
export type ReconciledMethod = Exclude<PaymentMethod, "pos">;

export type AuditEntityType =
  | "product"
  | "invoice"
  | "purchase"
  | "payment"
  | "stock-adjustment"
  | "business-day"
  | "v2-import"
  | "order-fulfilment"
  | "customer-survey"
  | "dispute"
  | "refund-request"
  | "payment-reversal";

export type AuditJson =
  | null
  | boolean
  | number
  | string
  | AuditJson[]
  | { [key: string]: AuditJson };

export type AuditSnapshot = Readonly<Record<string, AuditJson>>;

export interface CorrectionLink {
  originalEntityType: AuditEntityType;
  originalEntityId: string;
  originalBusinessDate: ISODate;
}

/* ---------- Events ---------- */

/**
 * Every audited action is a mutation, so actor is owner-only.
 * Every event is visible to the viewer; gaps are detectable via `sequence`.
 */
interface AuditEventBase {
  id: string;
  sequence: number; // starts at 1, no gaps
  previousEventHash: Sha256 | null; // null only for sequence 1
  eventHash: Sha256;
  actor: AuditActor;
  entityType: AuditEntityType;
  entityId: string;
  after: AuditSnapshot;
  occurredAt: string;
  businessDate: ISODate; // day the event was entered, not the original day
  correlationId: string;
}

export type AuditEvent =
  | (AuditEventBase & {
      action: "create" | "payment-recorded" | "import";
      before: null;
      reason: string | null;
    })
  | (AuditEventBase & {
      action: "stock-adjustment";
      before: null;
      reason: string;
    })
  | (AuditEventBase & {
      action: "revise";
      before: AuditSnapshot;
      reason: string | null;
    })
  | (AuditEventBase & {
      action: "void";
      before: AuditSnapshot;
      reason: string;
    })
  | (AuditEventBase & {
      action: "payment-reversed";
      before: AuditSnapshot;
      reason: string;
      correction: CorrectionLink;
    })
  | (AuditEventBase & {
      action: "correction-posted";
      before: null;
      reason: string;
      correction: CorrectionLink;
    })
  | (AuditEventBase & {
      action: "business-day-closed";
      entityType: "business-day";
      before: AuditSnapshot;
      reason: string | null;
    })
  | (AuditEventBase & {
      action: "business-day-reopened";
      entityType: "business-day";
      before: AuditSnapshot;
      reason: string;
    })
  | (AuditEventBase & {
      action:
        | "fulfilment-updated"
        | "survey-recorded"
        | "dispute-opened"
        | "refund-requested"
        | "refund-approved"
        | "refund-rejected"
        | "refund-reversed";
      before: AuditSnapshot | null;
      reason: string | null;
    });

export type AuditAction = AuditEvent["action"];

/* ---------- Business-day close ---------- */

export interface PaymentMethodReconciliation {
  expected: Money;
  counted: Money | null;
  variance: SignedMoney | null; // counted - expected; null when not counted
}

export type DailyMethodTotals = Record<ReconciledMethod, PaymentMethodReconciliation>;

export interface BusinessDayCloseSnapshot {
  businessDate: ISODate;
  totalsByMethod: DailyMethodTotals;
  expectedTotal: Money;
  countedTotal: Money | null; // sum of counted methods; null if none counted
  varianceTotal: SignedMoney | null; // sum of method variances; null if none
  recordCount: number;
  recordHash: Sha256;
  hashAlgorithm: "SHA-256";
  canonicalizationVersion: 1;
  capturedAt: string;
}

export interface OpenBusinessDay {
  businessDate: ISODate;
  status: "open";
  snapshot: null;
  closedAt: null;
  closedBy: null;
  varianceReason: null;
  needsRecloseSince: null;
}

export interface ClosedBusinessDay {
  businessDate: ISODate;
  status: "closed";
  snapshot: BusinessDayCloseSnapshot;
  closedAt: string;
  closedBy: OwnerActor;
  varianceReason: string | null; // required if any method variance is non-zero
  needsRecloseSince: null;
}

export interface NeedsRecloseBusinessDay {
  businessDate: ISODate;
  status: "needs-reclose";
  snapshot: BusinessDayCloseSnapshot; // the previous, now-stale snapshot
  closedAt: string;
  closedBy: OwnerActor;
  varianceReason: string | null;
  needsRecloseSince: ISODate; // the earlier day whose reopening invalidated this one
}

export type BusinessDayClose =
  | OpenBusinessDay
  | ClosedBusinessDay
  | NeedsRecloseBusinessDay;

/* ---------- Runtime validation ---------- */

const hasText = (value: string | null | undefined): value is string =>
  typeof value === "string" && value.trim().length > 0;

/** JSON cannot represent NaN or Infinity; canonical hashing must reject them. */
export function isCanonicalJson(value: AuditJson): boolean {
  if (value === null || typeof value === "boolean" || typeof value === "string") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isCanonicalJson);
  return Object.values(value).every(isCanonicalJson);
}

const REASON_REQUIRED: ReadonlySet<AuditAction> = new Set<AuditAction>([
  "stock-adjustment",
  "void",
  "payment-reversed",
  "refund-reversed",
  "correction-posted",
  "business-day-reopened"
]);

export function validateAuditEventContent(event: AuditEvent): DomainError[] {
  const errors: DomainError[] = [];
  if (!Number.isSafeInteger(event.sequence) || event.sequence < 1) {
    errors.push({ code: "INVALID_SEQUENCE", field: "sequence", message: "Sequence must be a positive integer." });
  }
  if (REASON_REQUIRED.has(event.action) && !hasText(event.reason)) {
    errors.push({ code: "REASON_REQUIRED", field: "reason", message: `${event.action} requires a non-empty reason.` });
  } else if (event.reason !== null && !hasText(event.reason)) {
    errors.push({ code: "EMPTY_REASON", field: "reason", message: "Reason must be null or non-empty text." });
  }
  if (!isCanonicalJson(event.after as AuditJson)) {
    errors.push({ code: "NON_CANONICAL_JSON", field: "after", message: "Snapshot contains a non-finite number." });
  }
  if (event.before !== null && !isCanonicalJson(event.before as AuditJson)) {
    errors.push({ code: "NON_CANONICAL_JSON", field: "before", message: "Snapshot contains a non-finite number." });
  }
  return errors;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type UnhashedAuditEvent = DistributiveOmit<AuditEvent, "eventHash">;

/**
 * Verifies sequence continuity and the hash chain. The hasher is injected
 * because the canonical serialization spec is not finalized yet.
 */
export function verifyAuditChain(
  events: readonly AuditEvent[],
  hashEvent: (event: UnhashedAuditEvent) => Sha256
): DomainError[] {
  const errors: DomainError[] = [];
  let previous: AuditEvent | null = null;
  for (const [index, event] of events.entries()) {
    if (event.sequence !== index + 1) {
      errors.push({ code: "SEQUENCE_GAP", field: `events.${index}.sequence`, message: `Expected sequence ${index + 1}.` });
    }
    const expectedPrevious = previous ? previous.eventHash : null;
    if (event.previousEventHash !== expectedPrevious) {
      errors.push({ code: "CHAIN_BROKEN", field: `events.${index}.previousEventHash`, message: "Previous hash does not match." });
    }
    const { eventHash, ...rest } = event;
    if (hashEvent(rest as UnhashedAuditEvent) !== eventHash) {
      errors.push({ code: "EVENT_TAMPERED", field: `events.${index}.eventHash`, message: "Event content does not match its hash." });
    }
    previous = event;
  }
  return errors;
}

export function validateCloseSnapshot(
  day: ClosedBusinessDay | NeedsRecloseBusinessDay
): DomainError[] {
  const errors: DomainError[] = [];
  const snapshot = day.snapshot;
  const rows = Object.values(snapshot.totalsByMethod);
  const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

  if (snapshot.businessDate !== day.businessDate) {
    errors.push({ code: "DATE_MISMATCH", field: "snapshot.businessDate", message: "Snapshot date does not match the day." });
  }
  if (sum(rows.map(row => row.expected)) !== snapshot.expectedTotal) {
    errors.push({ code: "TOTAL_MISMATCH", field: "snapshot.expectedTotal", message: "Expected total does not equal the sum of methods." });
  }

  const counted = rows.filter(row => row.counted !== null);
  const countedTotal = counted.length ? sum(counted.map(row => row.counted as number)) : null;
  if (countedTotal !== snapshot.countedTotal) {
    errors.push({ code: "TOTAL_MISMATCH", field: "snapshot.countedTotal", message: "Counted total does not equal the sum of counted methods." });
  }

  for (const row of rows) {
    const expectedVariance = row.counted === null ? null : row.counted - row.expected;
    if (row.variance !== expectedVariance) {
      errors.push({ code: "VARIANCE_MISMATCH", field: "snapshot.totalsByMethod", message: "Method variance must equal counted minus expected, or null when not counted." });
    }
  }

  const variances = rows.map(row => row.variance).filter((v): v is SignedMoney => v !== null);
  const varianceTotal = variances.length ? sum(variances) : null;
  if (varianceTotal !== snapshot.varianceTotal) {
    errors.push({ code: "TOTAL_MISMATCH", field: "snapshot.varianceTotal", message: "Variance total does not equal the sum of method variances." });
  }

  // Check each method, not just the total: offsetting variances can sum to zero.
  if (variances.some(v => v !== 0) && !hasText(day.varianceReason)) {
    errors.push({ code: "VARIANCE_REASON_REQUIRED", field: "varianceReason", message: "A non-zero variance on any method requires a reason." });
  }
  return errors;
}
