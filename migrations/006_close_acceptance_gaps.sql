PRAGMA foreign_keys = ON;
BEGIN TRANSACTION;

-- 006: close gaps found by the acceptance tests against the V3 spec.
-- Payment methods are NOT changed: new payments use cash/pos1/pos2/bank/transfer
-- ("pos" is a legacy V2 value the importer must map or reject).

-- =========================================================
-- 1. INVOICE HISTORY IS FROZEN (spec F)
-- A posted invoice may only change status (posted -> voided).
-- Lines are never edited or deleted.
-- =========================================================
CREATE TRIGGER IF NOT EXISTS invoice_content_immutable
BEFORE UPDATE ON invoices
WHEN NEW.id IS NOT OLD.id
  OR NEW.invoice_number IS NOT OLD.invoice_number
  OR NEW.invoice_date IS NOT OLD.invoice_date
  OR NEW.customer_name IS NOT OLD.customer_name
  OR NEW.gross IS NOT OLD.gross
  OR NEW.discount IS NOT OLD.discount
  OR NEW.total IS NOT OLD.total
  OR NEW.created_at IS NOT OLD.created_at
  OR (OLD.status = 'voided' AND NEW.status IS NOT OLD.status)
BEGIN
    SELECT RAISE(ABORT, 'Invoice content is immutable; void and re-issue instead');
END;

CREATE TRIGGER IF NOT EXISTS invoice_line_prevents_update
BEFORE UPDATE ON invoice_lines
BEGIN
    SELECT RAISE(ABORT, 'Invoice lines are immutable');
END;

CREATE TRIGGER IF NOT EXISTS invoice_line_prevents_delete
BEFORE DELETE ON invoice_lines
BEGIN
    SELECT RAISE(ABORT, 'Invoice lines are immutable');
END;

-- =========================================================
-- 2. UNAVAILABLE GOODS CANNOT BE SOLD (spec F)
-- =========================================================
CREATE TRIGGER IF NOT EXISTS sale_requires_stock
BEFORE INSERT ON invoice_lines
WHEN NEW.quantity > COALESCE((
    SELECT stock_quantity FROM product_stock WHERE product_id = NEW.product_id
), 0)
BEGIN
    SELECT RAISE(ABORT, 'Insufficient stock for sale');
END;

-- =========================================================
-- 3. SALE TYPE: paid or credit (spec E)
-- =========================================================
ALTER TABLE invoices ADD COLUMN sale_type TEXT NOT NULL DEFAULT 'paid'
    CHECK (sale_type IN ('paid', 'credit'));

-- =========================================================
-- 4. SURVEYS ONLY AFTER SUPPLY (spec E) - strict
-- =========================================================
CREATE TRIGGER IF NOT EXISTS survey_requires_supplied_order
BEFORE INSERT ON customer_surveys
WHEN NOT EXISTS (
    SELECT 1 FROM order_fulfilment
    WHERE id = NEW.fulfilment_id
      AND invoice_id = NEW.invoice_id
      AND status = 'supplied'
)
BEGIN
    SELECT RAISE(ABORT, 'Survey requires a supplied order for the same invoice');
END;

-- (Rejected fulfilment stays terminal by design: fulfilment_status_transition
--  from 003 is unchanged. A correction is a new invoice.)

-- =========================================================
-- 5. PRICE HISTORY (spec F)
-- =========================================================
CREATE TABLE IF NOT EXISTS price_changes (
    id TEXT PRIMARY KEY,
    product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
    product_revision INTEGER NOT NULL CHECK (product_revision >= 2),
    old_price INTEGER NOT NULL CHECK (old_price >= 0),
    new_price INTEGER NOT NULL CHECK (new_price >= 0),
    changed_by TEXT NOT NULL,
    reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
    authorization_source TEXT NOT NULL CHECK (length(trim(authorization_source)) > 0),
    changed_at TEXT NOT NULL,
    CHECK (new_price <> old_price),
    UNIQUE (product_id, product_revision)
);

CREATE TRIGGER IF NOT EXISTS price_changes_prevent_update
BEFORE UPDATE ON price_changes
BEGIN SELECT RAISE(ABORT, 'Price history is immutable'); END;

CREATE TRIGGER IF NOT EXISTS price_changes_prevent_delete
BEFORE DELETE ON price_changes
BEGIN SELECT RAISE(ABORT, 'Price history is immutable'); END;

-- A selling price may only change together with a matching history row.
CREATE TRIGGER IF NOT EXISTS product_price_requires_history
BEFORE UPDATE OF selling_price ON products
WHEN NEW.selling_price <> OLD.selling_price
 AND NOT EXISTS (
    SELECT 1 FROM price_changes
    WHERE product_id = NEW.id
      AND product_revision = NEW.revision
      AND old_price = OLD.selling_price
      AND new_price = NEW.selling_price
 )
BEGIN
    SELECT RAISE(ABORT, 'Price change requires a recorded price_changes entry');
END;

CREATE VIEW IF NOT EXISTS price_movements AS
SELECT *,
    CASE WHEN new_price > old_price THEN 'increased'
         WHEN new_price < old_price THEN 'decreased'
         ELSE 'stable' END AS movement
FROM price_changes;

-- =========================================================
-- 6. SERVER-SIDE SYNC RECORDS (spec section 2)
-- =========================================================
CREATE TABLE IF NOT EXISTS sync_events_processed (
    id TEXT PRIMARY KEY,
    device_id TEXT NOT NULL,
    sequence_number INTEGER NOT NULL CHECK (sequence_number > 0),
    idempotency_key TEXT NOT NULL UNIQUE,
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    operation TEXT NOT NULL CHECK (operation IN ('create', 'update', 'void')),
    actor_id TEXT NOT NULL,
    outcome TEXT NOT NULL CHECK (outcome IN ('accepted', 'rejected')),
    code TEXT,
    revision_after INTEGER,
    received_at TEXT NOT NULL,
    UNIQUE (device_id, sequence_number)
);

CREATE TABLE IF NOT EXISTS sync_entity_revisions (
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision >= 1),
    voided INTEGER NOT NULL DEFAULT 0 CHECK (voided IN (0, 1)),
    updated_at TEXT NOT NULL,
    PRIMARY KEY (entity_type, entity_id)
);

CREATE TRIGGER IF NOT EXISTS sync_processed_prevent_update
BEFORE UPDATE ON sync_events_processed
BEGIN SELECT RAISE(ABORT, 'Processed sync events are immutable'); END;

CREATE TRIGGER IF NOT EXISTS sync_processed_prevent_delete
BEFORE DELETE ON sync_events_processed
BEGIN SELECT RAISE(ABORT, 'Processed sync events are immutable'); END;

-- =========================================================
-- 7. AUDIT ROLES: allow 'customer' (survey answers) on top of migration 005
-- Copy, drop, recreate (no rename), so it is safe inside the app's migration transaction.
-- =========================================================
CREATE TABLE _audit_events_backup AS SELECT * FROM audit_events;

DROP TABLE audit_events;

CREATE TABLE audit_events (
    id TEXT PRIMARY KEY,
    sequence_number INTEGER NOT NULL UNIQUE
        CHECK (sequence_number > 0),
    previous_hash TEXT,
    event_hash TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    actor_role TEXT NOT NULL
        CHECK (actor_role IN (
            'owner', 'ceo', 'manager', 'cashier', 'accounts', 'sales', 'worker',
            'customer'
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

INSERT INTO audit_events (
    id, sequence_number, previous_hash, event_hash, actor_id, actor_role,
    entity_type, entity_id, action, reason, before_snapshot, after_snapshot,
    correlation_id, business_date, created_at
)
SELECT
    id, sequence_number, previous_hash, event_hash, actor_id, actor_role,
    entity_type, entity_id, action, reason, before_snapshot, after_snapshot,
    correlation_id, business_date, created_at
FROM _audit_events_backup;

DROP TABLE _audit_events_backup;

CREATE INDEX idx_audit_entity
    ON audit_events(entity_type, entity_id, sequence_number);

CREATE TRIGGER audit_sequence_and_chain
BEFORE INSERT ON audit_events
WHEN
    NEW.sequence_number != (
        SELECT COALESCE(MAX(sequence_number), 0) + 1 FROM audit_events
    )
    OR (NEW.sequence_number = 1 AND NEW.previous_hash IS NOT NULL)
    OR (
        NEW.sequence_number > 1
        AND NEW.previous_hash IS NOT (
            SELECT event_hash FROM audit_events
            ORDER BY sequence_number DESC LIMIT 1
        )
    )
BEGIN
    SELECT RAISE(ABORT, 'Invalid audit sequence or previous hash');
END;

CREATE TRIGGER audit_prevents_update
BEFORE UPDATE ON audit_events
BEGIN SELECT RAISE(ABORT, 'Audit events are immutable'); END;

CREATE TRIGGER audit_prevents_delete
BEFORE DELETE ON audit_events
BEGIN SELECT RAISE(ABORT, 'Audit events are immutable'); END;

COMMIT;
