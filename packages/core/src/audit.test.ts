import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { parseISODate } from "@biz/validation";
import {
  isCanonicalJson,
  validateAuditEventContent,
  validateCloseSnapshot,
  verifyAuditChain
} from "./audit.js";
import type {
  AuditEvent,
  ClosedBusinessDay,
  DailyMethodTotals,
  OwnerActor,
  PaymentMethodReconciliation,
  Sha256,
  SignedMoney,
  UnhashedAuditEvent,
  ViewerActor,
  StaffActor
} from "./audit.js";
import type { DomainError, Money } from "./types.js";

/* ---------- Shared fixtures ---------- */

const date = parseISODate("2026-01-02");
const owner: OwnerActor = { id: "u1", displayName: "Owner", role: "owner" };
const viewer: ViewerActor = { id: "u2", displayName: "Viewer", role: "read-only viewer" };
const codes = (errors: DomainError[]) => errors.map(error => error.code);

function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) throw new Error(`No item at index ${index}`);
  return item;
}

/** Test-only stub. Production hashing needs a finalized canonical serialization. */
const hasher = (event: UnhashedAuditEvent): Sha256 =>
  `sha256:${createHash("sha256").update(JSON.stringify(event)).digest("hex")}`;

function unhashedCreate(sequence: number, previous: Sha256 | null): UnhashedAuditEvent {
  return {
    id: `e${sequence}`,
    sequence,
    previousEventHash: previous,
    actor: owner,
    entityType: "invoice",
    entityId: `inv${sequence}`,
    after: { total: sequence * 100 },
    occurredAt: "2026-01-02T10:00:00.000Z",
    businessDate: date,
    correlationId: `c${sequence}`,
    action: "create",
    before: null,
    reason: null
  };
}

function makeChain(count: number): AuditEvent[] {
  const events: AuditEvent[] = [];
  let previous: Sha256 | null = null;
  for (let sequence = 1; sequence <= count; sequence++) {
    const unhashed = unhashedCreate(sequence, previous);
    const eventHash = hasher(unhashed);
    events.push({ ...unhashed, eventHash } as AuditEvent);
    previous = eventHash;
  }
  return events;
}

function voidEvent(reason: string): AuditEvent {
  return {
    id: "v1", sequence: 1, previousEventHash: null, eventHash: "sha256:x",
    actor: owner, entityType: "invoice", entityId: "inv1",
    after: { status: "voided" }, occurredAt: "2026-01-02T10:00:00.000Z",
    businessDate: date, correlationId: "c1",
    action: "void", before: { status: "posted" }, reason
  };
}

function createEvent(after: AuditEvent["after"], sequence = 1): AuditEvent {
  return {
    id: "c1", sequence, previousEventHash: null, eventHash: "sha256:x",
    actor: owner, entityType: "invoice", entityId: "inv1",
    after, occurredAt: "2026-01-02T10:00:00.000Z",
    businessDate: date, correlationId: "c1",
    action: "create", before: null, reason: null
  };
}

/* ---------- Hash chain ---------- */

test("an untouched chain verifies", () => {
  assert.deepEqual(verifyAuditChain(makeChain(3), hasher), []);
});

test("editing an old event is detected", () => {
  const events = makeChain(3);
  const tampered = events.map((event, index) =>
    index === 1 ? { ...event, after: { total: 999999 } } : event
  );
  assert.ok(codes(verifyAuditChain(tampered, hasher)).includes("EVENT_TAMPERED"));
});

test("deleting a middle event is detected as a gap and a broken chain", () => {
  const events = makeChain(3);
  const withGap = [at(events, 0), at(events, 2)];
  const found = codes(verifyAuditChain(withGap, hasher));
  assert.ok(found.includes("SEQUENCE_GAP"));
  assert.ok(found.includes("CHAIN_BROKEN"));
});

test("the first event must not point at a previous hash", () => {
  const unhashed = unhashedCreate(1, "sha256:fake" as Sha256);
  const forged = { ...unhashed, eventHash: hasher(unhashed) } as AuditEvent;
  assert.deepEqual(codes(verifyAuditChain([forged], hasher)), ["CHAIN_BROKEN"]);
});

/* ---------- Event content rules ---------- */

test("void requires a non-empty reason", () => {
  assert.ok(codes(validateAuditEventContent(voidEvent(""))).includes("REASON_REQUIRED"));
  assert.ok(codes(validateAuditEventContent(voidEvent("   "))).includes("REASON_REQUIRED"));
  assert.deepEqual(validateAuditEventContent(voidEvent("Customer returned goods")), []);
});

test("an optional reason may be null but not blank", () => {
  assert.deepEqual(validateAuditEventContent(createEvent({ total: 100 })), []);
  const blank = { ...createEvent({ total: 100 }), reason: "  " } as AuditEvent;
  assert.ok(codes(validateAuditEventContent(blank)).includes("EMPTY_REASON"));
});

test("snapshots with non-finite numbers are rejected", () => {
  assert.ok(codes(validateAuditEventContent(createEvent({ total: Number.NaN }))).includes("NON_CANONICAL_JSON"));
  assert.ok(
    codes(validateAuditEventContent(createEvent({ lines: [{ qty: Number.POSITIVE_INFINITY }] }))).includes("NON_CANONICAL_JSON")
  );
});

test("sequence must be a positive integer", () => {
  assert.ok(codes(validateAuditEventContent(createEvent({ total: 1 }, 0))).includes("INVALID_SEQUENCE"));
  assert.ok(codes(validateAuditEventContent(createEvent({ total: 1 }, 1.5))).includes("INVALID_SEQUENCE"));
});

test("isCanonicalJson accepts normal data and rejects NaN or Infinity", () => {
  assert.equal(isCanonicalJson({ a: [1, 2, { b: "x", c: null, d: true }] }), true);
  assert.equal(isCanonicalJson(Number.NaN), false);
  assert.equal(isCanonicalJson({ a: [{ b: Number.NEGATIVE_INFINITY }] }), false);
});

/* ---------- Close snapshot reconciliation ---------- */

function row(expected: number, counted: number | null): PaymentMethodReconciliation {
  return {
    expected: expected as Money,
    counted: counted === null ? null : (counted as Money),
    variance: counted === null ? null : ((counted - expected) as SignedMoney)
  };
}

function totals(overrides: Partial<DailyMethodTotals> = {}): DailyMethodTotals {
  return {
    cash: row(100000, 100000),
    pos1: row(50000, 50000),
    pos2: row(0, null),
    bank: row(0, null),
    transfer: row(0, null),
    ...overrides
  };
}

function buildDay(totalsByMethod: DailyMethodTotals, varianceReason: string | null = null): ClosedBusinessDay {
  const rows = Object.values(totalsByMethod);
  const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
  const counted = rows.filter(r => r.counted !== null);
  const variances = rows.map(r => r.variance).filter((v): v is SignedMoney => v !== null);
  return {
    businessDate: date,
    status: "closed",
    snapshot: {
      businessDate: date,
      totalsByMethod,
      expectedTotal: sum(rows.map(r => r.expected)) as Money,
      countedTotal: counted.length ? (sum(counted.map(r => r.counted as number)) as Money) : null,
      varianceTotal: variances.length ? (sum(variances) as SignedMoney) : null,
      recordCount: 3,
      recordHash: "sha256:abc",
      hashAlgorithm: "SHA-256",
      canonicalizationVersion: 1,
      capturedAt: "2026-01-02T20:00:00.000Z"
    },
    closedAt: "2026-01-02T20:00:00.000Z",
    closedBy: owner,
    varianceReason,
    needsRecloseSince: null
  };
}

test("a balanced day validates", () => {
  assert.deepEqual(validateCloseSnapshot(buildDay(totals())), []);
});

test("a day where nothing was counted validates with null totals", () => {
  const uncounted = totals({ cash: row(100000, null), pos1: row(50000, null) });
  const day = buildDay(uncounted);
  assert.equal(day.snapshot.countedTotal, null);
  assert.equal(day.snapshot.varianceTotal, null);
  assert.deepEqual(validateCloseSnapshot(day), []);
});

test("offsetting variances that sum to zero still require a reason", () => {
  const offsetting = totals({ cash: row(100000, 105000), pos1: row(50000, 45000) });
  const withoutReason = buildDay(offsetting);
  assert.equal(withoutReason.snapshot.varianceTotal, 0);
  assert.ok(codes(validateCloseSnapshot(withoutReason)).includes("VARIANCE_REASON_REQUIRED"));
  assert.deepEqual(validateCloseSnapshot(buildDay(offsetting, "Cash and POS entries swapped")), []);
});

test("a shortage requires a reason; a blank reason does not count", () => {
  const short = totals({ cash: row(100000, 90000) });
  assert.ok(codes(validateCloseSnapshot(buildDay(short))).includes("VARIANCE_REASON_REQUIRED"));
  assert.ok(codes(validateCloseSnapshot(buildDay(short, "  "))).includes("VARIANCE_REASON_REQUIRED"));
  assert.deepEqual(validateCloseSnapshot(buildDay(short, "Change given in error")), []);
});

test("a wrong expected total is rejected", () => {
  const day = buildDay(totals());
  const broken: ClosedBusinessDay = { ...day, snapshot: { ...day.snapshot, expectedTotal: 1 as Money } };
  assert.ok(codes(validateCloseSnapshot(broken)).includes("TOTAL_MISMATCH"));
});

test("a method variance that is not counted minus expected is rejected", () => {
  const forged = totals({ cash: { expected: 100000 as Money, counted: 90000 as Money, variance: 0 as SignedMoney } });
  assert.ok(codes(validateCloseSnapshot(buildDay(forged, "x"))).includes("VARIANCE_MISMATCH"));
});

test("a snapshot dated differently from its day is rejected", () => {
  const day = buildDay(totals());
  const broken: ClosedBusinessDay = {
    ...day,
    snapshot: { ...day.snapshot, businessDate: parseISODate("2026-01-03") }
  };
  assert.ok(codes(validateCloseSnapshot(broken)).includes("DATE_MISMATCH"));
});

/* ---------- Compile-time rules (checked by tsc, not at runtime) ---------- */

const common = {
  id: "x", sequence: 1, previousEventHash: null, eventHash: "sha256:x" as Sha256,
  actor: owner, entityType: "invoice" as const, entityId: "i", after: {},
  occurredAt: "t", businessDate: date, correlationId: "c"
};

test("types: correction rules, staff audit actors and owner-only controls are enforced", () => {
  const manager: StaffActor = {
    id: "u3",
    displayName: "Manager",
    role: "manager"
  };

  const managerEvent: AuditEvent = {
    ...common,
    actor: manager,
    entityType: "refund-request",
    action: "refund-approved",
    before: { status: "pending" },
    reason: null
  };

  // @ts-expect-error correction-posted requires a correction link
  const missingLink: AuditEvent = { ...common, action: "correction-posted", before: null, reason: "fix" };
  // @ts-expect-error stock-adjustment requires a reason
  const noReason: AuditEvent = { ...common, action: "stock-adjustment", before: null, reason: null };
  // @ts-expect-error a read-only viewer cannot be the actor of an audited mutation
  const viewerActor: AuditEvent = { ...common, actor: viewer, action: "create", before: null, reason: null };

  void [managerEvent, missingLink, noReason, viewerActor];
});
