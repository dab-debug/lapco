PRAGMA foreign_keys = ON;
BEGIN TRANSACTION;

-- 008: staff accounts and sign-in sessions. SERVER ONLY.
-- Do NOT list this file in scripts/generate-mobile-migrations.mjs: password hashes
-- must never be stored on a phone.

CREATE TABLE staff_accounts (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE
        CHECK (username = lower(username) AND length(username) BETWEEN 3 AND 32),
    display_name TEXT NOT NULL
        CHECK (length(trim(display_name)) > 0),
    role TEXT NOT NULL
        CHECK (role IN ('owner', 'ceo', 'manager', 'cashier', 'accounts', 'sales', 'worker')),
    password_hash TEXT NOT NULL
        CHECK (password_hash LIKE 'scrypt$%'),
    status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'disabled')),
    failed_attempts INTEGER NOT NULL DEFAULT 0
        CHECK (failed_attempts >= 0),
    locked_until TEXT,
    password_changed_at TEXT NOT NULL,
    created_by TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE auth_sessions (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL
        REFERENCES staff_accounts(id) ON DELETE RESTRICT,
    token_hash TEXT NOT NULL UNIQUE
        CHECK (length(token_hash) = 64),
    device_id TEXT,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    last_used_at TEXT,
    revoked_at TEXT,
    revoked_reason TEXT,
    CHECK (revoked_at IS NULL OR length(trim(COALESCE(revoked_reason, ''))) > 0)
);

CREATE INDEX idx_auth_sessions_account
    ON auth_sessions(account_id, revoked_at);

CREATE TABLE auth_events (
    id TEXT PRIMARY KEY,
    account_id TEXT,
    username_attempted TEXT,
    event TEXT NOT NULL
        CHECK (event IN (
            'owner_bootstrapped', 'account_created', 'account_disabled',
            'account_enabled', 'role_changed', 'sign_in_succeeded',
            'sign_in_failed', 'account_locked', 'signed_out',
            'sessions_revoked', 'password_changed', 'password_reset'
        )),
    actor_id TEXT,
    detail TEXT,
    created_at TEXT NOT NULL
);

CREATE INDEX idx_auth_events_account
    ON auth_events(account_id, created_at);

-- Accounts are disabled, never deleted; usernames never change.
CREATE TRIGGER staff_accounts_prevent_delete
BEFORE DELETE ON staff_accounts
BEGIN
    SELECT RAISE(ABORT, 'Staff accounts are never deleted; disable them instead');
END;

CREATE TRIGGER staff_accounts_username_immutable
BEFORE UPDATE OF username ON staff_accounts
WHEN NEW.username <> OLD.username
BEGIN
    SELECT RAISE(ABORT, 'Usernames cannot be changed');
END;

-- There must always be at least one active owner.
CREATE TRIGGER staff_accounts_keep_an_owner
BEFORE UPDATE OF status, role ON staff_accounts
WHEN OLD.role = 'owner'
 AND OLD.status = 'active'
 AND (NEW.status <> 'active' OR NEW.role <> 'owner')
 AND NOT EXISTS (
    SELECT 1 FROM staff_accounts
    WHERE role = 'owner' AND status = 'active' AND id <> OLD.id
 )
BEGIN
    SELECT RAISE(ABORT, 'Cannot remove the last active owner');
END;

-- A session's identity and expiry never change; it can only be used and revoked.
CREATE TRIGGER auth_sessions_prevent_delete
BEFORE DELETE ON auth_sessions
BEGIN
    SELECT RAISE(ABORT, 'Sessions are revoked, never deleted');
END;

CREATE TRIGGER auth_sessions_identity_immutable
BEFORE UPDATE ON auth_sessions
WHEN NEW.id IS NOT OLD.id
  OR NEW.account_id IS NOT OLD.account_id
  OR NEW.token_hash IS NOT OLD.token_hash
  OR NEW.device_id IS NOT OLD.device_id
  OR NEW.created_at IS NOT OLD.created_at
  OR NEW.expires_at IS NOT OLD.expires_at
BEGIN
    SELECT RAISE(ABORT, 'Session identity and expiry are immutable');
END;

CREATE TRIGGER auth_sessions_revocation_final
BEFORE UPDATE ON auth_sessions
WHEN OLD.revoked_at IS NOT NULL
 AND (NEW.revoked_at IS NOT OLD.revoked_at OR NEW.revoked_reason IS NOT OLD.revoked_reason)
BEGIN
    SELECT RAISE(ABORT, 'A revoked session stays revoked');
END;

-- The sign-in log is append-only.
CREATE TRIGGER auth_events_prevent_update
BEFORE UPDATE ON auth_events
BEGIN
    SELECT RAISE(ABORT, 'Auth events are immutable');
END;

CREATE TRIGGER auth_events_prevent_delete
BEFORE DELETE ON auth_events
BEGIN
    SELECT RAISE(ABORT, 'Auth events are immutable');
END;

COMMIT;
