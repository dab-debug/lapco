PRAGMA foreign_keys = ON;
BEGIN TRANSACTION;

-- 007: a rejected order returns to the cashier, who either refunds or collects
-- the difference. The order then goes through the customer survey, which is the
-- end of its lifecycle. Rejected fulfilment stays terminal (003 unchanged).

-- =========================================================
-- 1. REFUND REQUESTS: dispute OR rejected order
-- Copy, drop, recreate (no rename) so this is safe inside the app's migration
-- transaction. payment_reversals is a child of refund_requests with ON DELETE
-- RESTRICT, so it is copied out and recreated first; no data is lost.
-- =========================================================
CREATE TABLE _refund_requests_backup AS SELECT * FROM refund_requests;
CREATE TABLE _payment_reversals_backup AS SELECT * FROM payment_reversals;

DROP TABLE payment_reversals;
DROP TABLE refund_requests;

CREATE TABLE refund_requests (
    id TEXT PRIMARY KEY,
    dispute_id TEXT REFERENCES disputes(id) ON DELETE RESTRICT,
    fulfilment_id TEXT REFERENCES order_fulfilment(id) ON DELETE RESTRICT,
    invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE RESTRICT,
    requested_amount INTEGER NOT NULL CHECK (requested_amount > 0),
    approved_amount INTEGER CHECK (approved_amount IS NULL OR approved_amount > 0),
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'approved', 'rejected', 'completed')),
    reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
    requested_by TEXT NOT NULL,
    requested_at TEXT NOT NULL,
    approved_by TEXT,
    approver_role TEXT CHECK (approver_role IS NULL OR approver_role IN ('manager', 'ceo')),
    approved_at TEXT,
    rejection_reason TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK ((dispute_id IS NOT NULL) <> (fulfilment_id IS NOT NULL)),
    CHECK (approved_amount IS NULL OR approved_amount <= requested_amount),
    CHECK (status != 'approved' OR (
        approved_amount IS NOT NULL AND approved_by IS NOT NULL
        AND approver_role IN ('manager', 'ceo') AND approved_at IS NOT NULL)),
    CHECK (status != 'rejected' OR (
        approved_by IS NOT NULL AND approver_role IN ('manager', 'ceo')
        AND approved_at IS NOT NULL
        AND length(trim(COALESCE(rejection_reason, ''))) > 0))
);

INSERT INTO refund_requests (
    id, dispute_id, invoice_id, requested_amount, approved_amount, status, reason,
    requested_by, requested_at, approved_by, approver_role, approved_at,
    rejection_reason, created_at, updated_at
)
SELECT
    id, dispute_id, invoice_id, requested_amount, approved_amount, status, reason,
    requested_by, requested_at, approved_by, approver_role, approved_at,
    rejection_reason, created_at, updated_at
FROM _refund_requests_backup;

CREATE INDEX idx_refund_requests_status ON refund_requests(status, requested_at);
CREATE INDEX idx_refund_requests_invoice ON refund_requests(invoice_id, status);
CREATE INDEX idx_refund_requests_fulfilment ON refund_requests(fulfilment_id);

CREATE TABLE payment_reversals (
    id TEXT PRIMARY KEY,

    payment_id TEXT NOT NULL
        REFERENCES payments(id) ON DELETE RESTRICT,

    refund_request_id TEXT NOT NULL
        REFERENCES refund_requests(id) ON DELETE RESTRICT,

    amount INTEGER NOT NULL CHECK (amount > 0),
    reason TEXT NOT NULL
        CHECK (length(trim(reason)) > 0),

    reversed_by TEXT NOT NULL,
    payment_reference TEXT,
    reversed_at TEXT NOT NULL,
    created_at TEXT NOT NULL
);

INSERT INTO payment_reversals (
    id, payment_id, refund_request_id, amount, reason, reversed_by,
    payment_reference, reversed_at, created_at
)
SELECT
    id, payment_id, refund_request_id, amount, reason, reversed_by,
    payment_reference, reversed_at, created_at
FROM _payment_reversals_backup;

CREATE INDEX idx_reversals_payment ON payment_reversals(payment_id);
CREATE INDEX idx_reversals_request ON payment_reversals(refund_request_id);

DROP TABLE _payment_reversals_backup;
DROP TABLE _refund_requests_backup;

-- Triggers are created AFTER the data is copied back, so existing rows are not re-validated.
-- Source must match the invoice: a dispute's invoice, or a REJECTED order's invoice.
CREATE TRIGGER refund_request_matches_source
BEFORE INSERT ON refund_requests
WHEN (NEW.dispute_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM disputes WHERE id = NEW.dispute_id AND invoice_id = NEW.invoice_id))
  OR (NEW.fulfilment_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM order_fulfilment
        WHERE id = NEW.fulfilment_id AND invoice_id = NEW.invoice_id AND status = 'rejected'))
BEGIN
    SELECT RAISE(ABORT, 'Refund must match a dispute invoice or a rejected order invoice');
END;

CREATE TRIGGER refund_request_matches_source_update
BEFORE UPDATE OF dispute_id, fulfilment_id, invoice_id ON refund_requests
WHEN (NEW.dispute_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM disputes WHERE id = NEW.dispute_id AND invoice_id = NEW.invoice_id))
  OR (NEW.fulfilment_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM order_fulfilment
        WHERE id = NEW.fulfilment_id AND invoice_id = NEW.invoice_id AND status = 'rejected'))
BEGIN
    SELECT RAISE(ABORT, 'Refund must match a dispute invoice or a rejected order invoice');
END;

CREATE TRIGGER refund_approval_requires_available_funds
BEFORE UPDATE OF status ON refund_requests
WHEN NEW.status = 'approved' AND OLD.status = 'pending'
BEGIN
    SELECT CASE
        WHEN NEW.approved_amount IS NULL
          OR NEW.approved_amount <= 0
          OR NEW.approved_amount > NEW.requested_amount
          OR NEW.approved_by IS NULL
          OR NEW.approver_role NOT IN ('manager', 'ceo')
          OR NEW.approved_at IS NULL
        THEN RAISE(ABORT, 'Invalid refund approval')
    END;

    SELECT CASE
        WHEN NEW.approved_amount > (
            COALESCE((SELECT SUM(p.amount) FROM payments p
                      WHERE p.invoice_id = NEW.invoice_id), 0)
            - COALESCE((SELECT SUM(r.amount) FROM payment_reversals r
                        JOIN payments p ON p.id = r.payment_id
                        WHERE p.invoice_id = NEW.invoice_id), 0)
            - COALESCE((SELECT SUM(rr.approved_amount - COALESCE((
                            SELECT SUM(pr.amount) FROM payment_reversals pr
                            WHERE pr.refund_request_id = rr.id), 0))
                        FROM refund_requests rr
                        WHERE rr.invoice_id = NEW.invoice_id AND rr.status = 'approved'), 0)
        )
        THEN RAISE(ABORT, 'Refund approval exceeds available refundable balance')
    END;
END;

CREATE TRIGGER refund_completion_requires_full_reversal
BEFORE UPDATE OF status ON refund_requests
WHEN NEW.status = 'completed' AND OLD.status = 'approved'
BEGIN
    SELECT CASE
        WHEN COALESCE((SELECT SUM(amount) FROM payment_reversals
                       WHERE refund_request_id = NEW.id), 0) != NEW.approved_amount
        THEN RAISE(ABORT, 'Refund cannot complete before full approved reversal')
    END;
END;

CREATE TRIGGER refund_request_identity_immutable
BEFORE UPDATE ON refund_requests
WHEN NEW.id IS NOT OLD.id
  OR NEW.dispute_id IS NOT OLD.dispute_id
  OR NEW.fulfilment_id IS NOT OLD.fulfilment_id
  OR NEW.invoice_id IS NOT OLD.invoice_id
  OR NEW.requested_amount IS NOT OLD.requested_amount
  OR NEW.reason IS NOT OLD.reason
  OR NEW.requested_by IS NOT OLD.requested_by
  OR NEW.requested_at IS NOT OLD.requested_at
  OR NEW.created_at IS NOT OLD.created_at
BEGIN
    SELECT RAISE(ABORT, 'Refund request identity and original request are immutable');
END;

CREATE TRIGGER refund_request_status_transition
BEFORE UPDATE OF status ON refund_requests
WHEN NOT (
    NEW.status = OLD.status
    OR (OLD.status = 'pending' AND NEW.status IN ('approved', 'rejected'))
    OR (OLD.status = 'approved' AND NEW.status = 'completed')
)
BEGIN
    SELECT RAISE(ABORT, 'Invalid refund status transition');
END;

CREATE TRIGGER refund_decision_immutable
BEFORE UPDATE ON refund_requests
WHEN OLD.status IN ('approved', 'rejected', 'completed')
 AND (
    NEW.approved_amount IS NOT OLD.approved_amount
    OR NEW.approved_by IS NOT OLD.approved_by
    OR NEW.approver_role IS NOT OLD.approver_role
    OR NEW.approved_at IS NOT OLD.approved_at
    OR NEW.rejection_reason IS NOT OLD.rejection_reason
 )
BEGIN
    SELECT RAISE(ABORT, 'Refund decision is immutable');
END;

-- Reversal validation (same rules as migration 003).
CREATE TRIGGER reversal_requires_approved_request
BEFORE INSERT ON payment_reversals
BEGIN
    SELECT CASE
        WHEN NOT EXISTS (
            SELECT 1
            FROM refund_requests rr
            JOIN payments p ON p.invoice_id = rr.invoice_id
            WHERE rr.id = NEW.refund_request_id
              AND p.id = NEW.payment_id
              AND rr.status = 'approved'
        )
        THEN RAISE(ABORT, 'Reversal requires matching approved refund')
    END;

    SELECT CASE
        WHEN NEW.amount + COALESCE((
            SELECT SUM(amount)
            FROM payment_reversals
            WHERE payment_id = NEW.payment_id
        ), 0) > (
            SELECT amount
            FROM payments
            WHERE id = NEW.payment_id
        )
        THEN RAISE(ABORT, 'Reversal exceeds original payment')
    END;

    SELECT CASE
        WHEN NEW.amount + COALESCE((
            SELECT SUM(amount)
            FROM payment_reversals
            WHERE refund_request_id = NEW.refund_request_id
        ), 0) > (
            SELECT approved_amount
            FROM refund_requests
            WHERE id = NEW.refund_request_id
        )
        THEN RAISE(ABORT, 'Reversal exceeds approved refund amount')
    END;
END;

CREATE TRIGGER reversal_prevents_update
BEFORE UPDATE ON payment_reversals
BEGIN
    SELECT RAISE(ABORT, 'Payment reversals are immutable');
END;

CREATE TRIGGER reversal_prevents_delete
BEFORE DELETE ON payment_reversals
BEGIN
    SELECT RAISE(ABORT, 'Payment reversals are immutable');
END;

-- =========================================================
-- 2. CASHIER RESOLUTION OF A REJECTED ORDER
-- Exactly one resolution per rejected order: refund, or add the difference
-- (a new posted invoice). Original invoice and payments are never edited.
-- =========================================================
CREATE TABLE rejected_order_resolutions (
    id TEXT PRIMARY KEY,
    fulfilment_id TEXT NOT NULL UNIQUE
        REFERENCES order_fulfilment(id) ON DELETE RESTRICT,
    invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE RESTRICT,
    resolution_type TEXT NOT NULL CHECK (resolution_type IN ('refund', 'add_difference')),
    refund_request_id TEXT REFERENCES refund_requests(id) ON DELETE RESTRICT,
    difference_invoice_id TEXT REFERENCES invoices(id) ON DELETE RESTRICT,
    note TEXT NOT NULL CHECK (length(trim(note)) > 0),
    resolved_by TEXT NOT NULL,
    resolver_role TEXT NOT NULL CHECK (resolver_role = 'cashier'),
    resolved_at TEXT NOT NULL,
    CHECK (
        (resolution_type = 'refund'
            AND refund_request_id IS NOT NULL AND difference_invoice_id IS NULL)
        OR
        (resolution_type = 'add_difference'
            AND difference_invoice_id IS NOT NULL AND refund_request_id IS NULL)
    )
);

CREATE TRIGGER resolution_requires_rejected_order
BEFORE INSERT ON rejected_order_resolutions
WHEN NOT EXISTS (
    SELECT 1 FROM order_fulfilment
    WHERE id = NEW.fulfilment_id AND invoice_id = NEW.invoice_id AND status = 'rejected'
)
BEGIN
    SELECT RAISE(ABORT, 'Resolution requires a rejected order for the same invoice');
END;

CREATE TRIGGER resolution_refund_must_be_approved
BEFORE INSERT ON rejected_order_resolutions
WHEN NEW.resolution_type = 'refund'
 AND NOT EXISTS (
    SELECT 1 FROM refund_requests
    WHERE id = NEW.refund_request_id
      AND fulfilment_id = NEW.fulfilment_id
      AND status IN ('approved', 'completed')
)
BEGIN
    SELECT RAISE(ABORT, 'Refund resolution requires an approved refund for this order');
END;

CREATE TRIGGER resolution_difference_must_be_posted
BEFORE INSERT ON rejected_order_resolutions
WHEN NEW.resolution_type = 'add_difference'
 AND (
    NEW.difference_invoice_id = NEW.invoice_id
    OR NOT EXISTS (
        SELECT 1 FROM invoices WHERE id = NEW.difference_invoice_id AND status = 'posted')
 )
BEGIN
    SELECT RAISE(ABORT, 'Difference must be a different, posted invoice');
END;

CREATE TRIGGER resolution_prevents_update
BEFORE UPDATE ON rejected_order_resolutions
BEGIN SELECT RAISE(ABORT, 'Rejected order resolutions are immutable'); END;

CREATE TRIGGER resolution_prevents_delete
BEFORE DELETE ON rejected_order_resolutions
BEGIN SELECT RAISE(ABORT, 'Rejected order resolutions are immutable'); END;

-- =========================================================
-- 3. SURVEY: after supply, OR after a rejected order is resolved by the cashier
-- =========================================================
DROP TRIGGER IF EXISTS survey_requires_supplied_order;

CREATE TRIGGER survey_requires_completed_order
BEFORE INSERT ON customer_surveys
WHEN NOT EXISTS (
    SELECT 1 FROM order_fulfilment f
    WHERE f.id = NEW.fulfilment_id
      AND f.invoice_id = NEW.invoice_id
      AND (
        f.status = 'supplied'
        OR (f.status = 'rejected'
            AND EXISTS (SELECT 1 FROM rejected_order_resolutions r
                        WHERE r.fulfilment_id = f.id))
      )
)
BEGIN
    SELECT RAISE(ABORT, 'Survey requires a supplied order, or a rejected order resolved by the cashier');
END;

COMMIT;
