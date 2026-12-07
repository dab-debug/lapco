PRAGMA foreign_keys = ON;

BEGIN TRANSACTION;

-- PAYMENTS
-- Only posted invoices can receive payments.
CREATE TRIGGER IF NOT EXISTS payment_requires_posted_invoice
BEFORE INSERT ON payments
WHEN NOT EXISTS (
    SELECT 1
    FROM invoices
    WHERE id = NEW.invoice_id
      AND status = 'posted'
)
BEGIN
    SELECT RAISE(ABORT, 'Payment requires a posted invoice');
END;

-- Prevent an invoice from receiving more than its outstanding balance.
CREATE TRIGGER IF NOT EXISTS payment_prevents_overpayment
BEFORE INSERT ON payments
WHEN (
    SELECT COALESCE(SUM(amount), 0)
    FROM payments
    WHERE invoice_id = NEW.invoice_id
) + NEW.amount > (
    SELECT total
    FROM invoices
    WHERE id = NEW.invoice_id
      AND status = 'posted'
)
BEGIN
    SELECT RAISE(ABORT, 'Payment exceeds invoice balance');
END;

-- Payments are historical financial records.
-- Corrections must be represented by a separate audited workflow.
CREATE TRIGGER IF NOT EXISTS payment_prevents_update
BEFORE UPDATE ON payments
BEGIN
    SELECT RAISE(ABORT, 'Payments are immutable');
END;

CREATE TRIGGER IF NOT EXISTS payment_prevents_delete
BEFORE DELETE ON payments
BEGIN
    SELECT RAISE(ABORT, 'Payments are immutable');
END;


-- AUDIT HISTORY
-- Require a continuous global sequence and matching previous hash.
CREATE TRIGGER IF NOT EXISTS audit_sequence_and_chain
BEFORE INSERT ON audit_events
WHEN
    NEW.sequence_number != (
        SELECT COALESCE(MAX(sequence_number), 0) + 1
        FROM audit_events
    )
    OR
    (
        NEW.sequence_number = 1
        AND NEW.previous_hash IS NOT NULL
    )
    OR
    (
        NEW.sequence_number > 1
        AND NEW.previous_hash IS NOT (
            SELECT event_hash
            FROM audit_events
            ORDER BY sequence_number DESC
            LIMIT 1
        )
    )
BEGIN
    SELECT RAISE(ABORT, 'Invalid audit sequence or previous hash');
END;

CREATE TRIGGER IF NOT EXISTS audit_prevents_update
BEFORE UPDATE ON audit_events
BEGIN
    SELECT RAISE(ABORT, 'Audit events are immutable');
END;

CREATE TRIGGER IF NOT EXISTS audit_prevents_delete
BEFORE DELETE ON audit_events
BEGIN
    SELECT RAISE(ABORT, 'Audit events are immutable');
END;


-- SYNCHRONIZATION OUTBOX
-- Each device must enqueue consecutive event sequence numbers.
CREATE TRIGGER IF NOT EXISTS sync_requires_next_sequence
BEFORE INSERT ON sync_outbox
WHEN NEW.sequence_number != COALESCE(
    (
        SELECT last_sequence_number + 1
        FROM sync_device_state
        WHERE device_id = NEW.device_id
    ),
    1
)
BEGIN
    SELECT RAISE(ABORT, 'Invalid device event sequence');
END;

-- Advance the device sequence only after a valid event is inserted.
CREATE TRIGGER IF NOT EXISTS sync_advances_device_sequence
AFTER INSERT ON sync_outbox
BEGIN
    INSERT INTO sync_device_state (
        device_id,
        last_sequence_number,
        updated_at
    )
    VALUES (
        NEW.device_id,
        NEW.sequence_number,
        NEW.created_at
    )
    ON CONFLICT(device_id) DO UPDATE SET
        last_sequence_number = excluded.last_sequence_number,
        updated_at = excluded.updated_at;
END;

-- Event identity and business payload cannot change during retries.
-- Delivery metadata such as status, attempts and last_error may change.
CREATE TRIGGER IF NOT EXISTS sync_event_payload_is_immutable
BEFORE UPDATE OF
    id,
    device_id,
    sequence_number,
    idempotency_key,
    entity_type,
    entity_id,
    operation,
    payload,
    created_at,
    expected_revision
ON sync_outbox
BEGIN
    SELECT RAISE(ABORT, 'Sync event payload is immutable');
END;

COMMIT;
