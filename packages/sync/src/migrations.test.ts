// Migrations as the mobile app applies them: outer PRAGMA/BEGIN/COMMIT stripped, one
// transaction per migration, foreign keys ON - including a database that already has data.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { MIGRATION_FILES, applyMigration, bundlerSql, rawDb, sqlOf } from "./test-support.js";

const T = "2026-12-04T10:00:00.000Z";
const rows = (db: DatabaseSync, sql: string): unknown =>
  JSON.parse(JSON.stringify(db.prepare(sql).all()));

/** An order that went all the way: dispute, approved refund, completed reversal, plus one pending refund. */
function seedRefundData(db: DatabaseSync): void {
  db.exec(`
    INSERT INTO products VALUES('p1','Titus',10,100000,1,1,'${T}','${T}');
    INSERT INTO invoices VALUES('i1','R1','${T}','Ada',100000,0,100000,'posted',1,'${T}','${T}','paid');
    INSERT INTO invoice_lines VALUES('l1','i1','p1','Titus',1,100000);
    INSERT INTO payments VALUES('pay1','i1','${T}',100000,'cash','Ada','${T}');
    INSERT INTO order_fulfilment(id,invoice_id,queued_at) VALUES('f1','i1','${T}');
    UPDATE order_fulfilment SET status='accepted',decided_by='m',decided_at='${T}',decision_role='manager' WHERE id='f1';
    UPDATE order_fulfilment SET status='supplied',supplied_by='w',supplied_at='${T}' WHERE id='f1';
    INSERT INTO customer_surveys(id,invoice_id,fulfilment_id,status,response_source,respondent_id,submitted_at,created_at)
      VALUES('s1','i1','f1','dissatisfied','customer','cust','${T}','${T}');
    INSERT INTO disputes(id,survey_id,invoice_id,complaint,created_at,updated_at) VALUES('d1','s1','i1','bad fish','${T}','${T}');
    INSERT INTO refund_requests(id,dispute_id,invoice_id,requested_amount,reason,requested_by,requested_at,created_at,updated_at)
      VALUES('r1','d1','i1',40000,'bad','cashier','${T}','${T}','${T}');
    UPDATE refund_requests SET status='approved',approved_amount=40000,approved_by='m',approver_role='manager',approved_at='${T}' WHERE id='r1';
    INSERT INTO payment_reversals VALUES('v1','pay1','r1',40000,'bad','cashier','REF1','${T}','${T}');
    UPDATE refund_requests SET status='completed' WHERE id='r1';
    INSERT INTO refund_requests(id,dispute_id,invoice_id,requested_amount,reason,requested_by,requested_at,created_at,updated_at)
      VALUES('r2','d1','i1',1000,'second','cashier','${T}','${T}','${T}');
  `);
}
const REFUND_COLS = "id,dispute_id,invoice_id,requested_amount,approved_amount,status,reason,requested_by,requested_at,approved_by,approver_role,approved_at,rejection_reason,created_at,updated_at";

test("all migrations apply the way the app applies them, with foreign keys on", () => {
  const db = rawDb();
  assert.deepEqual(rows(db, "PRAGMA foreign_key_check"), []);
  assert.deepEqual(rows(db, "PRAGMA integrity_check"), [{ integrity_check: "ok" }]);
});

test("migrations 006 and 007 survive the app's bundler: no PRAGMA, BEGIN TRANSACTION or COMMIT left inside", () => {
  for (const file of MIGRATION_FILES.slice(5)) { // 006, 007 and the server-only 008
    const raw = sqlOf(file);
    assert.match(raw, /^\s*PRAGMA foreign_keys\s*=\s*ON;\s*BEGIN TRANSACTION;/i, `${file} must start with the standard wrapper`);
    assert.match(raw, /COMMIT;\s*$/i, `${file} must end with COMMIT;`);
    const body = bundlerSql(raw);
    assert.ok(body.length > 0);
    assert.doesNotMatch(body, /PRAGMA/i, `${file} has a PRAGMA the app's transaction would ignore`);
    assert.doesNotMatch(body, /BEGIN\s+TRANSACTION/i);
    assert.doesNotMatch(body, /COMMIT\s*;/i);
  }
});

test("007 keeps every existing refund and reversal exactly as it was", () => {
  const db = rawDb(6);
  seedRefundData(db);
  const refundsBefore = rows(db, `SELECT ${REFUND_COLS} FROM refund_requests ORDER BY id`);
  const reversalsBefore = rows(db, "SELECT * FROM payment_reversals ORDER BY id");
  assert.equal((refundsBefore as unknown[]).length, 2);

  applyMigration(db, "007_rejected_order_resolution.sql");

  assert.deepEqual(rows(db, `SELECT ${REFUND_COLS} FROM refund_requests ORDER BY id`), refundsBefore);
  assert.deepEqual(rows(db, "SELECT * FROM payment_reversals ORDER BY id"), reversalsBefore);
  assert.deepEqual(rows(db, "SELECT fulfilment_id FROM refund_requests"), [{ fulfilment_id: null }, { fulfilment_id: null }]);
  assert.deepEqual(rows(db, "PRAGMA foreign_key_check"), []);
  assert.deepEqual(rows(db, "SELECT paid, balance FROM invoice_balances"), [{ paid: 60000, balance: 40000 }]);
});

test("007 leaves the refund and reversal safeguards working on that migrated data", () => {
  const db = rawDb(6);
  seedRefundData(db);
  applyMigration(db, "007_rejected_order_resolution.sql");
  assert.throws(() => db.exec("UPDATE payment_reversals SET amount = 1"), /immutable/);
  assert.throws(() => db.exec("DELETE FROM payment_reversals"), /immutable/);
  assert.throws(() => db.exec("UPDATE refund_requests SET requested_amount = 1 WHERE id = 'r2'"), /immutable/);
  assert.throws(() => db.exec("UPDATE refund_requests SET status = 'completed' WHERE id = 'r2'"), /transition/);
  assert.throws(() => db.exec(
    "INSERT INTO payment_reversals VALUES('v9','pay1','r2',10,'x','c','R','" + T + "','" + T + "')"), /approved refund/);
});

test("006 keeps every existing audit event and widens the allowed roles", () => {
  const db = rawDb(5);
  db.exec(`
    INSERT INTO audit_events VALUES('a1',1,NULL,'h1','u1','cashier','invoice','i1','create',NULL,NULL,'{"t":1}','c1','2026-12-04','${T}');
    INSERT INTO audit_events VALUES('a2',2,'h1','h2','u2','manager','invoice','i1','revise','why','{"t":1}','{"t":2}','c2','2026-12-04','${T}');
  `);
  const before = rows(db, "SELECT * FROM audit_events ORDER BY sequence_number");
  assert.throws(() => db.exec(`INSERT INTO audit_events VALUES('a3',3,'h2','h3','u','customer','x','x','create',NULL,NULL,NULL,'c','2026-12-04','${T}')`), /CHECK/);

  applyMigration(db, "006_close_acceptance_gaps.sql");

  assert.deepEqual(rows(db, "SELECT * FROM audit_events ORDER BY sequence_number"), before);
  db.exec(`INSERT INTO audit_events VALUES('a3',3,'h2','h3','u','customer','x','x','create',NULL,NULL,NULL,'c','2026-12-04','${T}')`);
  assert.throws(() => db.exec(`INSERT INTO audit_events VALUES('a4',4,'WRONG','h4','u','cashier','x','x','create',NULL,NULL,NULL,'c','2026-12-04','${T}')`), /audit sequence/i);
  assert.throws(() => db.exec("UPDATE audit_events SET reason = 'edited'"), /immutable/);
  assert.throws(() => db.exec(`INSERT INTO audit_events VALUES('a5',4,'h3','h5','u','intruder','x','x','create',NULL,NULL,NULL,'c','2026-12-04','${T}')`), /CHECK/);
});

test("a failed migration rolls back completely (nothing half-applied)", () => {
  const db = rawDb(6);
  seedRefundData(db);
  const before = rows(db, "SELECT name FROM sqlite_master ORDER BY name");
  db.exec("BEGIN");
  try {
    db.exec(bundlerSql(sqlOf("007_rejected_order_resolution.sql")));
    db.exec("INSERT INTO nonexistent_table VALUES (1)"); // simulate a later failure in the same transaction
  } catch {
    db.exec("ROLLBACK");
  }
  assert.deepEqual(rows(db, "SELECT name FROM sqlite_master ORDER BY name"), before);
  assert.equal((rows(db, "SELECT id FROM refund_requests") as unknown[]).length, 2);
});

