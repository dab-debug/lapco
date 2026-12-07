PRAGMA foreign_keys = ON;

BEGIN TRANSACTION;

-- =========================================================
-- 1. ORDER FULFILMENT
-- An invoice is the original sale. Fulfilment tracks its
-- operational progress without modifying the invoice.
-- =========================================================

CREATE TABLE IF NOT EXISTS order_fulfilment (
    id TEXT PRIMARY KEY,
    invoice_id TEXT NOT NULL UNIQUE
        REFERENCES invoices(id) ON DELETE RESTRICT,

    status TEXT NOT NULL DEFAULT 'queued'
        CHECK (status IN (
            'queued',
            'accepted',
            'rejected',
            'preparing',
            'supplied'
        )),

    assigned_worker_id TEXT,
    decided_by TEXT,
    decision_role TEXT
        CHECK (decision_role IS NULL OR decision_role IN ('manager', 'worker')),
    decision_note TEXT,
    rejected_reason TEXT,

    supplied_by TEXT,
    queued_at TEXT NOT NULL,
    decided_at TEXT,
    supplied_at TEXT,

    CHECK (
        status NOT IN ('accepted', 'rejected')
        OR (decided_by IS NOT NULL AND decided_at IS NOT NULL)
    ),

    CHECK (
        status != 'rejected'
        OR length(trim(COALESCE(rejected_reason, ''))) > 0
    ),

    CHECK (
        status != 'supplied'
        OR (supplied_by IS NOT NULL AND supplied_at IS NOT NULL)
    )
);

CREATE INDEX IF NOT EXISTS idx_fulfilment_status
    ON order_fulfilment(status, queued_at);

CREATE INDEX IF NOT EXISTS idx_fulfilment_worker
    ON order_fulfilment(assigned_worker_id, status);


-- =========================================================
-- 2. CUSTOMER SATISFACTION
-- No response must remain awaiting_response.
-- Staff-entered answers must identify the staff member.
-- =========================================================

CREATE TABLE IF NOT EXISTS customer_surveys (
    id TEXT PRIMARY KEY,
    invoice_id TEXT NOT NULL UNIQUE
        REFERENCES invoices(id) ON DELETE RESTRICT,
    fulfilment_id TEXT NOT NULL UNIQUE
        REFERENCES order_fulfilment(id) ON DELETE RESTRICT,

    status TEXT NOT NULL DEFAULT 'awaiting_response'
        CHECK (status IN (
            'awaiting_response',
            'satisfied',
            'dissatisfied'
        )),

    response_source TEXT
        CHECK (response_source IS NULL OR response_source IN ('customer', 'staff')),

    respondent_id TEXT,
    recorded_by TEXT,
    comment TEXT,
    submitted_at TEXT,
    created_at TEXT NOT NULL,

    CHECK (
        (
            status = 'awaiting_response'
            AND response_source IS NULL
            AND respondent_id IS NULL
            AND recorded_by IS NULL
            AND submitted_at IS NULL
        )
        OR
        (
            status IN ('satisfied', 'dissatisfied')
            AND response_source = 'customer'
            AND respondent_id IS NOT NULL
            AND recorded_by IS NULL
            AND submitted_at IS NOT NULL
        )
        OR
        (
            status IN ('satisfied', 'dissatisfied')
            AND response_source = 'staff'
            AND respondent_id IS NULL
            AND recorded_by IS NOT NULL
            AND submitted_at IS NOT NULL
        )
    )
);

CREATE INDEX IF NOT EXISTS idx_surveys_status
    ON customer_surveys(status, created_at);


-- =========================================================
-- 3. CUSTOMER DISPUTES
-- Disputes remain linked to the original survey and invoice.
-- =========================================================

CREATE TABLE IF NOT EXISTS disputes (
    id TEXT PRIMARY KEY,
    survey_id TEXT NOT NULL UNIQUE
        REFERENCES customer_surveys(id) ON DELETE RESTRICT,
    invoice_id TEXT NOT NULL
        REFERENCES invoices(id) ON DELETE RESTRICT,

    complaint TEXT NOT NULL
        CHECK (length(trim(complaint)) > 0),

    status TEXT NOT NULL DEFAULT 'open'
        CHECK (status IN (
            'open',
            'investigating',
            'resolved',
            'rejected'
        )),

    assigned_cashier_id TEXT,

    resolution_type TEXT
        CHECK (resolution_type IS NULL OR resolution_type IN (
            'replacement',
            'correction',
            'partial_refund',
            'full_refund',
            'no_refund'
        )),

    resolution_note TEXT,
    resolved_by TEXT,
    resolved_at TEXT,

    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,

    CHECK (
        status NOT IN ('resolved', 'rejected')
        OR (
            resolved_by IS NOT NULL
            AND resolved_at IS NOT NULL
            AND resolution_type IS NOT NULL
        )
    )
);

CREATE INDEX IF NOT EXISTS idx_disputes_status
    ON disputes(status, created_at);

CREATE INDEX IF NOT EXISTS idx_disputes_cashier
    ON disputes(assigned_cashier_id, status);


-- =========================================================
-- 4. REFUND REQUESTS
-- Cashier requests. Manager or CEO approves/rejects.
-- Approved amounts reserve refundable funds until reversed.
-- =========================================================

CREATE TABLE IF NOT EXISTS refund_requests (
    id TEXT PRIMARY KEY,
    dispute_id TEXT NOT NULL
        REFERENCES disputes(id) ON DELETE RESTRICT,
    invoice_id TEXT NOT NULL
        REFERENCES invoices(id) ON DELETE RESTRICT,

    requested_amount INTEGER NOT NULL
        CHECK (requested_amount > 0),

    approved_amount INTEGER
        CHECK (approved_amount IS NULL OR approved_amount > 0),

    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN (
            'pending',
            'approved',
            'rejected',
            'completed'
        )),

    reason TEXT NOT NULL
        CHECK (length(trim(reason)) > 0),

    requested_by TEXT NOT NULL,
    requested_at TEXT NOT NULL,

    approved_by TEXT,
    approver_role TEXT
        CHECK (approver_role IS NULL OR approver_role IN ('manager', 'ceo')),
    approved_at TEXT,
    rejection_reason TEXT,

    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,

    CHECK (
        approved_amount IS NULL
        OR approved_amount <= requested_amount
    ),

    CHECK (
        status != 'approved'
        OR (
            approved_amount IS NOT NULL
            AND approved_by IS NOT NULL
            AND approver_role IN ('manager', 'ceo')
            AND approved_at IS NOT NULL
        )
    ),

    CHECK (
        status != 'rejected'
        OR (
            approved_by IS NOT NULL
            AND approver_role IN ('manager', 'ceo')
            AND approved_at IS NOT NULL
            AND length(trim(COALESCE(rejection_reason, ''))) > 0
        )
    )
);

CREATE INDEX IF NOT EXISTS idx_refund_requests_status
    ON refund_requests(status, requested_at);

CREATE INDEX IF NOT EXISTS idx_refund_requests_invoice
    ON refund_requests(invoice_id, status);


-- =========================================================
-- 5. PAYMENT REVERSALS
-- Original payments are never edited or deleted.
-- Every refund is a separate immutable reversal.
-- =========================================================

CREATE TABLE IF NOT EXISTS payment_reversals (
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

CREATE INDEX IF NOT EXISTS idx_reversals_payment
    ON payment_reversals(payment_id);

CREATE INDEX IF NOT EXISTS idx_reversals_request
    ON payment_reversals(refund_request_id);


-- =========================================================
-- 6. REFUND REQUEST INVOICE CONSISTENCY
-- =========================================================

CREATE TRIGGER IF NOT EXISTS refund_request_matches_dispute
BEFORE INSERT ON refund_requests
WHEN NOT EXISTS (
    SELECT 1
    FROM disputes
    WHERE id = NEW.dispute_id
      AND invoice_id = NEW.invoice_id
)
BEGIN
    SELECT RAISE(ABORT, 'Refund invoice does not match dispute');
END;


-- =========================================================
-- 7. APPROVAL MUST NOT EXCEED AVAILABLE PAID MONEY
-- Existing approved but not yet reversed amounts are reserved.
-- =========================================================

CREATE TRIGGER IF NOT EXISTS refund_approval_requires_available_funds
BEFORE UPDATE OF status ON refund_requests
WHEN NEW.status = 'approved'
 AND OLD.status = 'pending'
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
            COALESCE((
                SELECT SUM(p.amount)
                FROM payments p
                WHERE p.invoice_id = NEW.invoice_id
            ), 0)

            - COALESCE((
                SELECT SUM(r.amount)
                FROM payment_reversals r
                JOIN payments p ON p.id = r.payment_id
                WHERE p.invoice_id = NEW.invoice_id
            ), 0)

            - COALESCE((
                SELECT SUM(
                    rr.approved_amount - COALESCE((
                        SELECT SUM(pr.amount)
                        FROM payment_reversals pr
                        WHERE pr.refund_request_id = rr.id
                    ), 0)
                )
                FROM refund_requests rr
                WHERE rr.invoice_id = NEW.invoice_id
                  AND rr.status = 'approved'
            ), 0)
        )
        THEN RAISE(ABORT, 'Refund approval exceeds available refundable balance')
    END;
END;


-- =========================================================
-- 8. REVERSAL VALIDATION
-- A reversal requires an approved refund request.
-- It cannot exceed the original payment or approved request.
-- =========================================================

CREATE TRIGGER IF NOT EXISTS reversal_requires_approved_request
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


-- A reversal is a permanent financial record.
CREATE TRIGGER IF NOT EXISTS reversal_prevents_update
BEFORE UPDATE ON payment_reversals
BEGIN
    SELECT RAISE(ABORT, 'Payment reversals are immutable');
END;

CREATE TRIGGER IF NOT EXISTS reversal_prevents_delete
BEFORE DELETE ON payment_reversals
BEGIN
    SELECT RAISE(ABORT, 'Payment reversals are immutable');
END;


-- A request can only be marked completed after its approved
-- amount has actually been reversed.
CREATE TRIGGER IF NOT EXISTS refund_completion_requires_full_reversal
BEFORE UPDATE OF status ON refund_requests
WHEN NEW.status = 'completed'
 AND OLD.status = 'approved'
BEGIN
    SELECT CASE
        WHEN COALESCE((
            SELECT SUM(amount)
            FROM payment_reversals
            WHERE refund_request_id = NEW.id
        ), 0) != NEW.approved_amount
        THEN RAISE(ABORT, 'Refund cannot complete before full approved reversal')
    END;
END;


-- =========================================================
-- 9. ORIGINAL PAYMENTS REMAIN IMMUTABLE
-- New payments must account for previous reversals.
-- =========================================================

DROP TRIGGER IF EXISTS payment_prevents_overpayment;

CREATE TRIGGER payment_prevents_overpayment
BEFORE INSERT ON payments
WHEN (
    SELECT COALESCE(SUM(amount), 0)
    FROM payments
    WHERE invoice_id = NEW.invoice_id
)
- (
    SELECT COALESCE(SUM(r.amount), 0)
    FROM payment_reversals r
    JOIN payments p ON p.id = r.payment_id
    WHERE p.invoice_id = NEW.invoice_id
)
+ NEW.amount > (
    SELECT total
    FROM invoices
    WHERE id = NEW.invoice_id
      AND status = 'posted'
)
BEGIN
    SELECT RAISE(ABORT, 'Payment exceeds outstanding invoice balance');
END;


-- =========================================================
-- 10. NET INVOICE BALANCE
-- Paid = original payments minus recorded reversals.
-- =========================================================

DROP VIEW IF EXISTS invoice_balances;

CREATE VIEW invoice_balances AS
SELECT
    i.id AS invoice_id,
    i.invoice_number,
    i.total,

    COALESCE((
        SELECT SUM(p.amount)
        FROM payments p
        WHERE p.invoice_id = i.id
    ), 0)
    -
    COALESCE((
        SELECT SUM(r.amount)
        FROM payment_reversals r
        JOIN payments p ON p.id = r.payment_id
        WHERE p.invoice_id = i.id
    ), 0) AS paid,

    i.total
    -
    COALESCE((
        SELECT SUM(p.amount)
        FROM payments p
        WHERE p.invoice_id = i.id
    ), 0)
    +
    COALESCE((
        SELECT SUM(r.amount)
        FROM payment_reversals r
        JOIN payments p ON p.id = r.payment_id
        WHERE p.invoice_id = i.id
    ), 0) AS balance

FROM invoices i;


-- =========================================================
-- 11. RELATIONSHIP AND RECORD-INTEGRITY SAFEGUARDS
-- =========================================================

-- A dispute must always refer to the invoice belonging to its survey.
CREATE TRIGGER IF NOT EXISTS dispute_matches_survey_insert
BEFORE INSERT ON disputes
WHEN NOT EXISTS (
    SELECT 1 FROM customer_surveys s
    WHERE s.id = NEW.survey_id
      AND s.invoice_id = NEW.invoice_id
)
BEGIN
    SELECT RAISE(ABORT, 'Dispute invoice does not match survey');
END;

CREATE TRIGGER IF NOT EXISTS dispute_matches_survey_update
BEFORE UPDATE OF survey_id, invoice_id ON disputes
WHEN NOT EXISTS (
    SELECT 1 FROM customer_surveys s
    WHERE s.id = NEW.survey_id
      AND s.invoice_id = NEW.invoice_id
)
BEGIN
    SELECT RAISE(ABORT, 'Dispute invoice does not match survey');
END;

-- A refund must always refer to the invoice belonging to its dispute.
CREATE TRIGGER IF NOT EXISTS refund_request_matches_dispute_update
BEFORE UPDATE OF dispute_id, invoice_id ON refund_requests
WHEN NOT EXISTS (
    SELECT 1 FROM disputes d
    WHERE d.id = NEW.dispute_id
      AND d.invoice_id = NEW.invoice_id
)
BEGIN
    SELECT RAISE(ABORT, 'Refund invoice does not match dispute');
END;

-- Preserve the original survey and fulfilment identity.
CREATE TRIGGER IF NOT EXISTS survey_identity_immutable
BEFORE UPDATE ON customer_surveys
WHEN NEW.id IS NOT OLD.id
  OR NEW.invoice_id IS NOT OLD.invoice_id
  OR NEW.fulfilment_id IS NOT OLD.fulfilment_id
  OR NEW.created_at IS NOT OLD.created_at
BEGIN
    SELECT RAISE(ABORT, 'Survey identity and order link are immutable');
END;

-- Once a survey has a response, its answer and respondent record
-- cannot be silently changed.
CREATE TRIGGER IF NOT EXISTS survey_response_immutable
BEFORE UPDATE ON customer_surveys
WHEN OLD.status != 'awaiting_response'
 AND (
    NEW.status IS NOT OLD.status
    OR NEW.response_source IS NOT OLD.response_source
    OR NEW.respondent_id IS NOT OLD.respondent_id
    OR NEW.recorded_by IS NOT OLD.recorded_by
    OR NEW.comment IS NOT OLD.comment
    OR NEW.submitted_at IS NOT OLD.submitted_at
 )
BEGIN
    SELECT RAISE(ABORT, 'Submitted survey response is immutable');
END;

-- Preserve dispute identity and its original complaint.
CREATE TRIGGER IF NOT EXISTS dispute_identity_immutable
BEFORE UPDATE ON disputes
WHEN NEW.id IS NOT OLD.id
  OR NEW.survey_id IS NOT OLD.survey_id
  OR NEW.invoice_id IS NOT OLD.invoice_id
  OR NEW.complaint IS NOT OLD.complaint
  OR NEW.created_at IS NOT OLD.created_at
BEGIN
    SELECT RAISE(ABORT, 'Dispute identity and complaint are immutable');
END;

-- Only allow sensible dispute progression. Closed disputes cannot reopen.
CREATE TRIGGER IF NOT EXISTS dispute_status_transition
BEFORE UPDATE OF status ON disputes
WHEN NOT (
    NEW.status = OLD.status
    OR (OLD.status = 'open'
        AND NEW.status IN ('investigating', 'resolved', 'rejected'))
    OR (OLD.status = 'investigating'
        AND NEW.status IN ('resolved', 'rejected'))
)
BEGIN
    SELECT RAISE(ABORT, 'Invalid dispute status transition');
END;

CREATE TRIGGER IF NOT EXISTS closed_dispute_resolution_immutable
BEFORE UPDATE ON disputes
WHEN OLD.status IN ('resolved', 'rejected')
 AND (
    NEW.status IS NOT OLD.status
    OR NEW.resolution_type IS NOT OLD.resolution_type
    OR NEW.resolution_note IS NOT OLD.resolution_note
    OR NEW.resolved_by IS NOT OLD.resolved_by
    OR NEW.resolved_at IS NOT OLD.resolved_at
 )
BEGIN
    SELECT RAISE(ABORT, 'Closed dispute resolution is immutable');
END;

-- Refund identity, request amount and original request cannot be rewritten.
CREATE TRIGGER IF NOT EXISTS refund_request_identity_immutable
BEFORE UPDATE ON refund_requests
WHEN NEW.id IS NOT OLD.id
  OR NEW.dispute_id IS NOT OLD.dispute_id
  OR NEW.invoice_id IS NOT OLD.invoice_id
  OR NEW.requested_amount IS NOT OLD.requested_amount
  OR NEW.reason IS NOT OLD.reason
  OR NEW.requested_by IS NOT OLD.requested_by
  OR NEW.requested_at IS NOT OLD.requested_at
  OR NEW.created_at IS NOT OLD.created_at
BEGIN
    SELECT RAISE(ABORT, 'Refund request identity and original request are immutable');
END;

-- Pending requests may be approved or rejected. Approved requests
-- may only become completed. Rejected/completed requests are terminal.
CREATE TRIGGER IF NOT EXISTS refund_request_status_transition
BEFORE UPDATE OF status ON refund_requests
WHEN NOT (
    NEW.status = OLD.status
    OR (OLD.status = 'pending'
        AND NEW.status IN ('approved', 'rejected'))
    OR (OLD.status = 'approved'
        AND NEW.status = 'completed')
)
BEGIN
    SELECT RAISE(ABORT, 'Invalid refund status transition');
END;

-- Once decided, approval/rejection identity and amounts cannot change.
CREATE TRIGGER IF NOT EXISTS refund_decision_immutable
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


CREATE TRIGGER dispute_requires_dissatisfied_survey
BEFORE INSERT ON disputes
WHEN NOT EXISTS (
  SELECT 1 FROM customer_surveys
  WHERE id = NEW.survey_id
    AND invoice_id = NEW.invoice_id
    AND status = 'dissatisfied'
)
BEGIN
  SELECT RAISE(ABORT, 'A dispute requires a dissatisfied survey for the same invoice');
END;

CREATE TRIGGER dispute_update_requires_dissatisfied_survey
BEFORE UPDATE OF survey_id, invoice_id ON disputes
WHEN NOT EXISTS (
  SELECT 1 FROM customer_surveys
  WHERE id = NEW.survey_id
    AND invoice_id = NEW.invoice_id
    AND status = 'dissatisfied'
)
BEGIN
  SELECT RAISE(ABORT, 'A dispute must remain linked to a dissatisfied survey for the same invoice');
END;

CREATE TRIGGER fulfilment_status_transition
BEFORE UPDATE OF status ON order_fulfilment
WHEN NEW.status <> OLD.status
 AND NOT (
   (OLD.status = 'queued' AND NEW.status IN ('accepted', 'rejected'))
   OR (OLD.status = 'accepted' AND NEW.status IN ('preparing', 'supplied'))
   OR (OLD.status = 'preparing' AND NEW.status = 'supplied')
 )
BEGIN
  SELECT RAISE(ABORT, 'Invalid order fulfilment status transition');
END;

COMMIT;
