PRAGMA foreign_keys = ON;
BEGIN TRANSACTION;

ALTER TABLE sync_outbox
ADD COLUMN next_attempt_at TEXT;

ALTER TABLE sync_outbox
ADD COLUMN lease_expires_at TEXT;

CREATE INDEX IF NOT EXISTS idx_sync_outbox_delivery_queue
ON sync_outbox(device_id, sequence_number, status, next_attempt_at);

COMMIT;
