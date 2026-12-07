BEGIN TRANSACTION;

-- Rebuild audit_events to support the legitimate mutation actor roles.
-- Existing audit records are copied without changing their contents.

DROP TRIGGER IF EXISTS audit_sequence_and_chain;
DROP TRIGGER IF EXISTS audit_prevents_update;
DROP TRIGGER IF EXISTS audit_prevents_delete;

CREATE TABLE audit_events_v5 (
    id TEXT PRIMARY KEY,
    sequence_number INTEGER NOT NULL UNIQUE
        CHECK (sequence_number > 0),
    previous_hash TEXT,
    event_hash TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    actor_role TEXT NOT NULL
        CHECK (actor_role IN (
            'owner',
            'ceo',
            'manager',
            'cashier',
            'accounts',
            'sales',
            'worker'
        )),
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    action TEXT NOT NULL,
    reason TEXT,
    before_snapshot TEXT,
    after_snapshot TEXT,
    correlation_id TEXT NOT NULL,
    business_date TEXT NOT NULL,
    created_at TEXT NOT NULL
);

INSERT INTO audit_events_v5 (
    id,
    sequence_number,
    previous_hash,
    event_hash,
    actor_id,
    actor_role,
    entity_type,
    entity_id,
    action,
    reason,
    before_snapshot,
    after_snapshot,
    correlation_id,
    business_date,
    created_at
)
SELECT
    id,
    sequence_number,
    previous_hash,
    event_hash,
    actor_id,
    actor_role,
    entity_type,
    entity_id,
    action,
    reason,
    before_snapshot,
    after_snapshot,
    correlation_id,
    business_date,
    created_at
FROM audit_events;

DROP TABLE audit_events;

ALTER TABLE audit_events_v5 RENAME TO audit_events;

CREATE INDEX idx_audit_entity
    ON audit_events(entity_type, entity_id, sequence_number);

-- Restore continuous sequence and previous-hash validation.
CREATE TRIGGER audit_sequence_and_chain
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

CREATE TRIGGER audit_prevents_update
BEFORE UPDATE ON audit_events
BEGIN
    SELECT RAISE(ABORT, 'Audit events are immutable');
END;

CREATE TRIGGER audit_prevents_delete
BEFORE DELETE ON audit_events
BEGIN
    SELECT RAISE(ABORT, 'Audit events are immutable');
END;

COMMIT;
