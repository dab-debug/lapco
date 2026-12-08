PRAGMA foreign_keys = ON;

BEGIN TRANSACTION;

CREATE TABLE IF NOT EXISTS business_profile (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    currency TEXT NOT NULL DEFAULT 'NGN',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS products (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    opening_quantity REAL NOT NULL DEFAULT 0
        CHECK (opening_quantity >= 0),
    selling_price INTEGER NOT NULL
        CHECK (selling_price >= 0),
    active INTEGER NOT NULL DEFAULT 1
        CHECK (active IN (0, 1)),
    revision INTEGER NOT NULL DEFAULT 1
        CHECK (revision >= 1),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS invoices (
    id TEXT PRIMARY KEY,
    invoice_number TEXT NOT NULL,
    invoice_date TEXT NOT NULL,
    customer_name TEXT NOT NULL DEFAULT '',
    gross INTEGER NOT NULL CHECK (gross >= 0),
    discount INTEGER NOT NULL DEFAULT 0
        CHECK (discount >= 0),
    total INTEGER NOT NULL CHECK (total >= 0),
    status TEXT NOT NULL DEFAULT 'posted'
        CHECK (status IN ('posted', 'voided')),
    revision INTEGER NOT NULL DEFAULT 1
        CHECK (revision >= 1),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK (discount <= gross),
    CHECK (total = gross - discount)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_active_receipt
ON invoices(invoice_number)
WHERE status = 'posted';

CREATE TABLE IF NOT EXISTS invoice_lines (
    id TEXT PRIMARY KEY,
    invoice_id TEXT NOT NULL
        REFERENCES invoices(id) ON DELETE RESTRICT,
    product_id TEXT NOT NULL
        REFERENCES products(id) ON DELETE RESTRICT,
    product_name_snapshot TEXT NOT NULL,
    quantity REAL NOT NULL CHECK (quantity > 0),
    unit_price INTEGER NOT NULL CHECK (unit_price >= 0)
);

CREATE INDEX IF NOT EXISTS idx_invoice_lines_invoice
    ON invoice_lines(invoice_id);

CREATE INDEX IF NOT EXISTS idx_invoice_lines_product
    ON invoice_lines(product_id);

CREATE TABLE IF NOT EXISTS purchases (
    id TEXT PRIMARY KEY,
    purchase_date TEXT NOT NULL,
    product_id TEXT NOT NULL
        REFERENCES products(id) ON DELETE RESTRICT,
    quantity REAL NOT NULL CHECK (quantity > 0),
    unit_cost INTEGER NOT NULL CHECK (unit_cost >= 0),
    supplier_name TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_purchases_product_date
    ON purchases(product_id, purchase_date);

CREATE TABLE IF NOT EXISTS stock_adjustments (
    id TEXT PRIMARY KEY,
    adjustment_date TEXT NOT NULL,
    product_id TEXT NOT NULL
        REFERENCES products(id) ON DELETE RESTRICT,
    quantity_delta REAL NOT NULL CHECK (quantity_delta <> 0),
    reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_adjustments_product_date
    ON stock_adjustments(product_id, adjustment_date);

CREATE TABLE IF NOT EXISTS payments (
    id TEXT PRIMARY KEY,
    invoice_id TEXT NOT NULL
        REFERENCES invoices(id) ON DELETE RESTRICT,
    payment_date TEXT NOT NULL,
    amount INTEGER NOT NULL CHECK (amount > 0),
    method TEXT NOT NULL
        CHECK (method IN ('cash', 'pos1', 'pos2', 'bank', 'transfer')),
    paid_by TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_payments_invoice_date
    ON payments(invoice_id, payment_date);

CREATE TABLE IF NOT EXISTS audit_events (
    id TEXT PRIMARY KEY,
    sequence_number INTEGER NOT NULL UNIQUE
        CHECK (sequence_number > 0),
    previous_hash TEXT,
    event_hash TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    actor_role TEXT NOT NULL
        CHECK (actor_role IN ('owner', 'read-only')),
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

CREATE INDEX IF NOT EXISTS idx_audit_entity
    ON audit_events(entity_type, entity_id, sequence_number);

CREATE TABLE IF NOT EXISTS business_day_closes (
    id TEXT PRIMARY KEY,
    business_date TEXT NOT NULL UNIQUE,
    cash_total INTEGER NOT NULL DEFAULT 0,
    pos1_total INTEGER NOT NULL DEFAULT 0,
    pos2_total INTEGER NOT NULL DEFAULT 0,
    bank_total INTEGER NOT NULL DEFAULT 0,
    transfer_total INTEGER NOT NULL DEFAULT 0,
    counted_cash INTEGER NOT NULL DEFAULT 0,
    counted_pos1 INTEGER NOT NULL DEFAULT 0,
    counted_pos2 INTEGER NOT NULL DEFAULT 0,
    counted_bank INTEGER NOT NULL DEFAULT 0,
    counted_transfer INTEGER NOT NULL DEFAULT 0,
    reason TEXT,
    closed_by TEXT NOT NULL,
    closed_at TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'closed'
        CHECK (status IN ('closed', 'reopened'))
);

CREATE TABLE IF NOT EXISTS sync_outbox (
    id TEXT PRIMARY KEY,
    device_id TEXT NOT NULL,
    sequence_number INTEGER NOT NULL CHECK (sequence_number > 0),
    idempotency_key TEXT NOT NULL UNIQUE,
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    operation TEXT NOT NULL
        CHECK (operation IN ('create', 'update', 'void')),
    payload TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expected_revision INTEGER NOT NULL CHECK (expected_revision >= 0),
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'syncing', 'synced', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    last_error TEXT,
    server_revision INTEGER,
    UNIQUE(device_id, sequence_number)
);

CREATE INDEX IF NOT EXISTS idx_sync_outbox_pending
    ON sync_outbox(device_id, status, sequence_number);

CREATE TABLE IF NOT EXISTS sync_device_state (
    device_id TEXT PRIMARY KEY,
    last_sequence_number INTEGER NOT NULL DEFAULT 0
        CHECK (last_sequence_number >= 0),
    updated_at TEXT NOT NULL
);

CREATE VIEW IF NOT EXISTS invoice_balances AS
SELECT
    i.id AS invoice_id,
    i.invoice_number,
    i.total,
    COALESCE(SUM(
        CASE WHEN i.status = 'posted' THEN p.amount ELSE 0 END
    ), 0) AS paid,
    i.total - COALESCE(SUM(
        CASE WHEN i.status = 'posted' THEN p.amount ELSE 0 END
    ), 0) AS balance
FROM invoices i
LEFT JOIN payments p ON p.invoice_id = i.id
GROUP BY i.id;

CREATE VIEW IF NOT EXISTS product_stock AS
SELECT
    p.id AS product_id,
    p.name,
    p.opening_quantity
    + COALESCE(pur.purchased, 0)
    - COALESCE(sold.sold, 0)
    + COALESCE(adj.adjusted, 0) AS stock_quantity
FROM products p
LEFT JOIN (
    SELECT product_id, SUM(quantity) AS purchased
    FROM purchases GROUP BY product_id
) pur ON pur.product_id = p.id
LEFT JOIN (
    SELECT il.product_id, SUM(il.quantity) AS sold
    FROM invoice_lines il
    JOIN invoices i ON i.id = il.invoice_id
    WHERE i.status = 'posted'
    GROUP BY il.product_id
) sold ON sold.product_id = p.id
LEFT JOIN (
    SELECT product_id, SUM(quantity_delta) AS adjusted
    FROM stock_adjustments GROUP BY product_id
) adj ON adj.product_id = p.id;

COMMIT;
