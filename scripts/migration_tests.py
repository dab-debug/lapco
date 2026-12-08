import sqlite3, sys
import os
# Folder holding the 001-008 .sql files: MIGRATIONS_DIR env var, or first command-line argument.
D=os.environ.get("MIGRATIONS_DIR") or (sys.argv[1] if len(sys.argv)>1 else "./migrations")
D=D.rstrip("/")+"/"
FILES=["001_initial_schema.sql","002_integrity_and_sync_triggers.sql","003_order_fulfilment_surveys_disputes_refunds.sql","004_sync_outbox_reliability.sql","005_audit_actor_roles.sql","006_close_acceptance_gaps.sql","007_rejected_order_resolution.sql","008_auth_accounts.sql"]
def path(f):
    p=D+f
    if not os.path.exists(p):
        sys.exit("Missing migration file: "+p+"\nSet MIGRATIONS_DIR to the folder containing 001-008.")
    return p
def fresh():
    c=sqlite3.connect(":memory:"); c.execute("PRAGMA foreign_keys=ON")
    for f in FILES: c.executescript(open(path(f)).read())
    return c
T="2026-12-04T10:00:00Z"
def seed(c):
    c.execute("INSERT INTO products VALUES('p1','Titus',10,100000,1,1,?,?)",(T,T))
    c.execute("INSERT INTO invoices VALUES('i1','R1',?,'Ada',100000,0,100000,'posted',1,?,?,'paid')",(T,T,T))
    c.execute("INSERT INTO invoice_lines VALUES('l1','i1','p1','Titus',1,100000)")
    c.execute("INSERT INTO payments VALUES('pay1','i1',?,100000,'cash','Ada',?)",(T,T))
    c.execute("INSERT INTO order_fulfilment(id,invoice_id,queued_at) VALUES('f1','i1',?)",(T,))
def supply(c):
    c.execute("UPDATE order_fulfilment SET status='accepted',decided_by='m',decided_at=?,decision_role='manager' WHERE id='f1'",(T,))
    c.execute("UPDATE order_fulfilment SET status='supplied',supplied_by='w',supplied_at=? WHERE id='f1'",(T,))
def survey(c):
    c.execute("UPDATE order_fulfilment SET status='accepted',decided_by='m',decided_at=?,decision_role='manager' WHERE id='f1'",(T,))
    c.execute("UPDATE order_fulfilment SET status='supplied',supplied_by='w',supplied_at=? WHERE id='f1'",(T,))
    c.execute("INSERT INTO customer_surveys(id,invoice_id,fulfilment_id,status,response_source,respondent_id,submitted_at,created_at) VALUES('s1','i1','f1','dissatisfied','customer','cust',?,?)",(T,T))
    c.execute("INSERT INTO disputes(id,survey_id,invoice_id,complaint,created_at,updated_at) VALUES('d1','s1','i1','bad fish',?,?)",(T,T))
def refund(c,req=40000):
    c.execute("INSERT INTO refund_requests(id,dispute_id,invoice_id,requested_amount,reason,requested_by,requested_at,created_at,updated_at) VALUES('r1','d1','i1',?,'bad','cashier',?,?,?)",(req,T,T,T))
def approve(c,amt):
    c.execute("UPDATE refund_requests SET status='approved',approved_amount=?,approved_by='m',approver_role='manager',approved_at=? WHERE id='r1'",(amt,T))
results=[]
def t(name,fn,expect_err=None,known_gap=False):
    c=fresh(); seed(c)
    try:
        fn(c); ok = expect_err is None
        msg="" if ok else "expected rejection, but it was ACCEPTED"
    except sqlite3.Error as e:
        ok = expect_err is not None and expect_err in str(e)
        msg="" if ok else f"unexpected: {e}"
    results.append((name,ok,msg,known_gap)); 
# --- things that should hold
t("payment cannot exceed invoice balance",lambda c:c.execute("INSERT INTO payments VALUES('p2','i1',?,1,'cash','',?)",(T,T)),"exceeds")
t("payments immutable (update)",lambda c:c.execute("UPDATE payments SET amount=1"),"immutable")
t("payments immutable (delete)",lambda c:c.execute("DELETE FROM payments"),"immutable")
t("audit chain: first event ok",lambda c:c.execute("INSERT INTO audit_events VALUES('a1',1,NULL,'h1','u','owner','invoice','i1','create',NULL,NULL,NULL,'c1','2026-12-04',?)",(T,)))
t("audit chain: broken hash rejected",lambda c:(c.execute("INSERT INTO audit_events VALUES('a1',1,NULL,'h1','u','owner','invoice','i1','create',NULL,NULL,NULL,'c1','2026-12-04',?)",(T,)),c.execute("INSERT INTO audit_events VALUES('a2',2,'WRONG','h2','u','owner','invoice','i1','update',NULL,NULL,NULL,'c1','2026-12-04',?)",(T,))),"audit")
t("sync outbox: sequence gap rejected",lambda c:c.execute("INSERT INTO sync_outbox(id,device_id,sequence_number,idempotency_key,entity_type,entity_id,operation,payload,created_at,expected_revision) VALUES('e1','d1',2,'k1','order','o1','create','{}',?,0)",(T,)),"sequence")
t("sync outbox: duplicate idempotency key rejected",lambda c:(c.execute("INSERT INTO sync_outbox(id,device_id,sequence_number,idempotency_key,entity_type,entity_id,operation,payload,created_at,expected_revision) VALUES('e1','d1',1,'k1','order','o1','create','{}',?,0)",(T,)),c.execute("INSERT INTO sync_outbox(id,device_id,sequence_number,idempotency_key,entity_type,entity_id,operation,payload,created_at,expected_revision) VALUES('e2','d1',2,'k1','order','o2','create','{}',?,0)",(T,))),"UNIQUE")
t("sync outbox: payload immutable",lambda c:(c.execute("INSERT INTO sync_outbox(id,device_id,sequence_number,idempotency_key,entity_type,entity_id,operation,payload,created_at,expected_revision) VALUES('e1','d1',1,'k1','order','o1','create','{}',?,0)",(T,)),c.execute("UPDATE sync_outbox SET payload='{\"x\":1}'")),"immutable")
t("survey: awaiting_response cannot carry a respondent",lambda c:(supply(c),c.execute("INSERT INTO customer_surveys(id,invoice_id,fulfilment_id,status,respondent_id,created_at) VALUES('s1','i1','f1','awaiting_response','x',?)",(T,))),"CHECK")
t("survey: staff answer must name staff",lambda c:(supply(c),c.execute("INSERT INTO customer_surveys(id,invoice_id,fulfilment_id,status,response_source,submitted_at,created_at) VALUES('s1','i1','f1','satisfied','staff',?,?)",(T,T))),"CHECK")
t("fulfilment: queued -> supplied skipping acceptance rejected",lambda c:c.execute("UPDATE order_fulfilment SET status='supplied',supplied_by='w',supplied_at=?",(T,)),"transition")
t("fulfilment: rejection needs a reason",lambda c:c.execute("UPDATE order_fulfilment SET status='rejected',decided_by='m',decided_at=?",(T,)),"CHECK")
t("dispute requires dissatisfied survey",lambda c:(supply(c),c.execute("INSERT INTO customer_surveys(id,invoice_id,fulfilment_id,status,created_at) VALUES('s1','i1','f1','awaiting_response',?)",(T,)),c.execute("INSERT INTO disputes(id,survey_id,invoice_id,complaint,created_at,updated_at) VALUES('d1','s1','i1','x',?,?)",(T,T))),"dissatisfied")
t("full happy path: dispute -> refund -> approve -> reversal -> complete",lambda c:(survey(c),refund(c),approve(c,40000),c.execute("INSERT INTO payment_reversals VALUES('v1','pay1','r1',40000,'bad','cashier','REF1',?,?)",(T,T)),c.execute("UPDATE refund_requests SET status='completed' WHERE id='r1'")))
t("refund approval cannot exceed requested",lambda c:(survey(c),refund(c,40000),approve(c,50000)),"")
t("refund approval cannot exceed remaining balance",lambda c:(survey(c),refund(c,100000),approve(c,100000),c.execute("INSERT INTO refund_requests(id,dispute_id,invoice_id,requested_amount,reason,requested_by,requested_at,created_at,updated_at) VALUES('r2','d1','i1',1,'x','cashier',?,?,?)",(T,T,T)),c.execute("UPDATE refund_requests SET status='approved',approved_amount=1,approved_by='m',approver_role='manager',approved_at=? WHERE id='r2'",(T,))),"refundable balance")
t("reversal without approval rejected",lambda c:(survey(c),refund(c),c.execute("INSERT INTO payment_reversals VALUES('v1','pay1','r1',10,'x','c','R',?,?)",(T,T))),"approved refund")
t("reversal cannot exceed approved amount",lambda c:(survey(c),refund(c),approve(c,40000),c.execute("INSERT INTO payment_reversals VALUES('v1','pay1','r1',50000,'x','c','R',?,?)",(T,T))),"approved refund amount")
t("reversals immutable",lambda c:(survey(c),refund(c),approve(c,40000),c.execute("INSERT INTO payment_reversals VALUES('v1','pay1','r1',40000,'x','c','R',?,?)",(T,T)),c.execute("DELETE FROM payment_reversals")),"immutable")
t("rejected refund stays in history (cannot be deleted/changed)",lambda c:(survey(c),refund(c),c.execute("UPDATE refund_requests SET status='rejected',approved_by='m',approver_role='manager',approved_at=?,rejection_reason='no' WHERE id='r1'",(T,)),c.execute("UPDATE refund_requests SET status='approved'")),"transition")
t("closed dispute cannot reopen",lambda c:(survey(c),c.execute("UPDATE disputes SET status='rejected',resolution_type='no_refund',resolved_by='c',resolved_at=? WHERE id='d1'",(T,)),c.execute("UPDATE disputes SET status='open'")),"")
# --- 004: spec requirements now enforced
t("invoice lines cannot be edited (history unchanged)",lambda c:c.execute("UPDATE invoice_lines SET unit_price=1"),"immutable")
t("invoice totals cannot be edited once posted",lambda c:c.execute("UPDATE invoices SET gross=1,total=1"),"immutable")
t("posted invoice can still be voided",lambda c:c.execute("UPDATE invoices SET status='voided' WHERE id='i1'"))
t("sale beyond stock is blocked",lambda c:(c.execute("INSERT INTO invoices VALUES('i2','R2',?,'B',100000,0,100000,'posted',1,?,?,'paid')",(T,T,T)),c.execute("INSERT INTO invoice_lines VALUES('l2','i2','p1','Titus',50,100000)")),"stock")
t("sale within stock is allowed",lambda c:(c.execute("INSERT INTO invoices VALUES('i2','R2',?,'B',100000,0,100000,'posted',1,?,?,'paid')",(T,T,T)),c.execute("INSERT INTO invoice_lines VALUES('l2','i2','p1','Titus',5,100000)")))
for role in ["cashier","manager","worker","ceo","accounts","sales","customer"]:
    t(f"audit accepts role {role}",lambda c,role=role:c.execute("INSERT INTO audit_events VALUES('a1',1,NULL,'h','u',?,'invoice','i1','create',NULL,NULL,NULL,'c','2026-12-04',?)",(role,T)))
t("audit rejects unknown role",lambda c:c.execute("INSERT INTO audit_events VALUES('a1',1,NULL,'h','u','intruder','invoice','i1','create',NULL,NULL,NULL,'c','2026-12-04',?)",(T,)),"CHECK")
t("payment method 'pos' is rejected (legacy V2 value)",lambda c:(c.execute("INSERT INTO invoices VALUES('i3','R3',?,'B',500,0,500,'posted',1,?,?,'paid')",(T,T,T)),c.execute("INSERT INTO payments VALUES('p9','i3',?,500,'pos','',?)",(T,T))),"CHECK")
t("payment methods pos1 and pos2 accepted",lambda c:(c.execute("INSERT INTO invoices VALUES('i3','R3',?,'B',500,0,500,'posted',1,?,?,'paid')",(T,T,T)),c.execute("INSERT INTO payments VALUES('p9','i3',?,300,'pos1','',?)",(T,T)),c.execute("INSERT INTO payments VALUES('p8','i3',?,200,'pos2','',?)",(T,T))))
t("payments still immutable after rebuild",lambda c:c.execute("UPDATE payments SET amount=1"),"immutable")
t("credit sale type accepted",lambda c:c.execute("INSERT INTO invoices VALUES('i4','R4',?,'B',500,0,500,'posted',1,?,?,'credit')",(T,T,T)))
t("unknown sale type rejected",lambda c:c.execute("INSERT INTO invoices VALUES('i4','R4',?,'B',500,0,500,'posted',1,?,?,'barter')",(T,T,T)),"CHECK")
t("STRICT: rejected order can NOT return to queue",lambda c:(c.execute("UPDATE order_fulfilment SET status='rejected',decided_by='m',decided_at=?,rejected_reason='wrong qty' WHERE id='f1'",(T,)),c.execute("UPDATE order_fulfilment SET status='queued' WHERE id='f1'")),"transition")
t("STRICT: survey before supply rejected",lambda c:c.execute("INSERT INTO customer_surveys(id,invoice_id,fulfilment_id,status,created_at) VALUES('s1','i1','f1','awaiting_response',?)",(T,)),"supplied")
t("STRICT: survey after supply accepted",lambda c:(c.execute("UPDATE order_fulfilment SET status='accepted',decided_by='m',decided_at=?,decision_role='manager' WHERE id='f1'",(T,)),c.execute("UPDATE order_fulfilment SET status='supplied',supplied_by='w',supplied_at=? WHERE id='f1'",(T,)),c.execute("INSERT INTO customer_surveys(id,invoice_id,fulfilment_id,status,created_at) VALUES('s1','i1','f1','awaiting_response',?)",(T,))))
t("STRICT: survey for another invoice's fulfilment rejected",lambda c:(survey(c),c.execute("INSERT INTO invoices VALUES('i5','R5',?,'B',500,0,500,'posted',1,?,?,'paid')",(T,T,T)),c.execute("INSERT INTO customer_surveys(id,invoice_id,fulfilment_id,status,created_at) VALUES('s9','i5','f1','awaiting_response',?)",(T,))),"")
def price(c,newp=120000,hist=True,rev=2):
    if hist: c.execute("INSERT INTO price_changes VALUES('pc1','p1',?,100000,?,'mgr','inflation','owner approval',?)",(rev,newp,T))
    c.execute("UPDATE products SET selling_price=?,revision=? WHERE id='p1'",(newp,rev))
t("price change without history rejected",lambda c:price(c,hist=False),"price_changes")
t("price change with history accepted",lambda c:price(c))
t("price history needs reason",lambda c:c.execute("INSERT INTO price_changes VALUES('pc1','p1',2,100000,1,'m','  ','src',?)",(T,)),"CHECK")
t("price history immutable",lambda c:(price(c),c.execute("DELETE FROM price_changes")),"immutable")
t("old invoice line price unchanged after price change",lambda c:(price(c),c.execute("SELECT 1 FROM invoice_lines WHERE unit_price=100000").fetchone()[0]))
t("movement classified increased",lambda c:(price(c),exec("assert c.execute(\"SELECT movement FROM price_movements\").fetchone()[0]=='increased'",{"c":c})))
t("processed sync event: duplicate idempotency key rejected",lambda c:(c.execute("INSERT INTO sync_events_processed VALUES('e1','d1',1,'k1','order','o1','create','u','accepted',NULL,1,?)",(T,)),c.execute("INSERT INTO sync_events_processed VALUES('e2','d1',2,'k1','order','o2','create','u','accepted',NULL,1,?)",(T,))),"UNIQUE")
t("processed sync event: same device sequence twice rejected",lambda c:(c.execute("INSERT INTO sync_events_processed VALUES('e1','d1',1,'k1','order','o1','create','u','accepted',NULL,1,?)",(T,)),c.execute("INSERT INTO sync_events_processed VALUES('e2','d1',1,'k2','order','o2','create','u','accepted',NULL,1,?)",(T,))),"UNIQUE")
t("processed sync events immutable",lambda c:(c.execute("INSERT INTO sync_events_processed VALUES('e1','d1',1,'k1','order','o1','create','u','accepted',NULL,1,?)",(T,)),c.execute("DELETE FROM sync_events_processed")),"immutable")
t("foreign key integrity intact after rebuilds",lambda c:exec("assert c.execute('PRAGMA foreign_key_check').fetchall()==[]",{"c":c}))
t("full refund path still works after payments rebuild",lambda c:(survey(c),refund(c),approve(c,40000),c.execute("INSERT INTO payment_reversals VALUES('v1','pay1','r1',40000,'bad','cashier','REF1',?,?)",(T,T))))
# --- 005: rejected orders return to the cashier (refund or add difference), then survey, then dead end
def reject(c):
    c.execute("UPDATE order_fulfilment SET status='rejected',decided_by='w1',decision_role='worker',decided_at=?,rejected_reason='short supply' WHERE id='f1'",(T,))
def rrefund(c,amt=40000):
    c.execute("INSERT INTO refund_requests(id,fulfilment_id,invoice_id,requested_amount,reason,requested_by,requested_at,created_at,updated_at) VALUES('r1','f1','i1',?,'rejected order','cashier',?,?,?)",(amt,T,T,T))
def resolve_refund(c):
    c.execute("INSERT INTO rejected_order_resolutions VALUES('x1','f1','i1','refund','r1',NULL,'refunded short supply','cashier','cashier',?)",(T,))
def diff_invoice(c,status='posted'):
    c.execute("INSERT INTO invoices VALUES('i9','R9',?,'Ada',20000,0,20000,?,1,?,?,'paid')",(T,status,T,T))
def survey_rej(c):
    c.execute("INSERT INTO customer_surveys(id,invoice_id,fulfilment_id,status,created_at) VALUES('s1','i1','f1','awaiting_response',?)",(T,))
t("REJ: survey before cashier resolution is blocked",lambda c:(reject(c),survey_rej(c)),"supplied")
t("REJ: refund path -> resolution -> survey allowed",lambda c:(reject(c),rrefund(c),approve(c,40000),resolve_refund(c),survey_rej(c)))
t("REJ: add-difference path -> resolution -> survey allowed",lambda c:(reject(c),diff_invoice(c),c.execute("INSERT INTO rejected_order_resolutions VALUES('x1','f1','i1','add_difference',NULL,'i9','added difference','cashier','cashier',?)",(T,)),survey_rej(c)))
t("REJ: refund request on a non-rejected order is blocked",lambda c:rrefund(c),"rejected")
t("REJ: refund request cannot have both dispute and fulfilment",lambda c:(survey(c),c.execute("INSERT INTO refund_requests(id,dispute_id,fulfilment_id,invoice_id,requested_amount,reason,requested_by,requested_at,created_at,updated_at) VALUES('r1','d1','f1','i1',1,'x','c',?,?,?)",(T,T,T))),"")
t("REJ: refund request must have a dispute or a fulfilment",lambda c:c.execute("INSERT INTO refund_requests(id,invoice_id,requested_amount,reason,requested_by,requested_at,created_at,updated_at) VALUES('r1','i1',1,'x','c',?,?,?)",(T,T,T)),"CHECK")
t("REJ: refund approval cannot exceed paid balance",lambda c:(reject(c),rrefund(c,100001),approve(c,100001)),"")
t("REJ: refund approval needs manager/ceo fields",lambda c:(reject(c),rrefund(c),c.execute("UPDATE refund_requests SET status='approved',approved_amount=40000 WHERE id='r1'")),"Invalid refund approval")
t("REJ: resolution on a non-rejected order is blocked",lambda c:(diff_invoice(c),c.execute("INSERT INTO rejected_order_resolutions VALUES('x1','f1','i1','add_difference',NULL,'i9','n','cashier','cashier',?)",(T,))),"rejected")
t("REJ: refund resolution needs an approved or completed request",lambda c:(reject(c),rrefund(c),resolve_refund(c)),"approved")
t("REJ: difference invoice cannot be the original invoice",lambda c:(reject(c),c.execute("INSERT INTO rejected_order_resolutions VALUES('x1','f1','i1','add_difference',NULL,'i1','n','cashier','cashier',?)",(T,))),"")
t("REJ: difference invoice must be posted",lambda c:(reject(c),diff_invoice(c,'voided'),c.execute("INSERT INTO rejected_order_resolutions VALUES('x1','f1','i1','add_difference',NULL,'i9','n','cashier','cashier',?)",(T,))),"posted")
t("REJ: only a cashier can resolve",lambda c:(reject(c),diff_invoice(c),c.execute("INSERT INTO rejected_order_resolutions VALUES('x1','f1','i1','add_difference',NULL,'i9','n','worker','worker',?)",(T,))),"CHECK")
t("REJ: resolution must match its type's link",lambda c:(reject(c),c.execute("INSERT INTO rejected_order_resolutions VALUES('x1','f1','i1','refund',NULL,'i9','n','cashier','cashier',?)",(T,))),"")
t("REJ: resolution is immutable",lambda c:(reject(c),diff_invoice(c),c.execute("INSERT INTO rejected_order_resolutions VALUES('x1','f1','i1','add_difference',NULL,'i9','n','cashier','cashier',?)",(T,)),c.execute("DELETE FROM rejected_order_resolutions")),"immutable")
t("REJ: only one resolution per rejected order",lambda c:(reject(c),diff_invoice(c),c.execute("INSERT INTO rejected_order_resolutions VALUES('x1','f1','i1','add_difference',NULL,'i9','n','cashier','cashier',?)",(T,)),c.execute("INSERT INTO rejected_order_resolutions VALUES('x2','f1','i1','add_difference',NULL,'i9','n','cashier','cashier',?)",(T,))),"UNIQUE")
t("REJ: rejected order is still a dead end (cannot reopen after resolution)",lambda c:(reject(c),diff_invoice(c),c.execute("INSERT INTO rejected_order_resolutions VALUES('x1','f1','i1','add_difference',NULL,'i9','n','cashier','cashier',?)",(T,)),c.execute("UPDATE order_fulfilment SET status='queued' WHERE id='f1'")),"transition")
t("REJ: rejected refund request still audited (terminal)",lambda c:(reject(c),rrefund(c),c.execute("UPDATE refund_requests SET status='rejected',approved_by='m',approver_role='manager',approved_at=?,rejection_reason='no' WHERE id='r1'",(T,)),c.execute("UPDATE refund_requests SET status='approved' WHERE id='r1'")),"transition")
t("REJ: refund on rejected order can be reversed and completed",lambda c:(reject(c),rrefund(c),approve(c,40000),c.execute("INSERT INTO payment_reversals VALUES('v1','pay1','r1',40000,'short supply','cashier','REF1',?,?)",(T,T)),c.execute("UPDATE refund_requests SET status='completed' WHERE id='r1'")))
t("REJ: dispute path unaffected (refund_request identity immutable)",lambda c:(survey(c),refund(c),c.execute("UPDATE refund_requests SET requested_amount=1")),"immutable")
t("REJ: FK integrity after rebuild",lambda c:exec("assert c.execute('PRAGMA foreign_key_check').fetchall()==[]",{"c":c}))
for n,ok,m,g in results:
    print(("PASS " if ok else "FAIL ")+n+(("  -> "+m) if m else ""))
print(sum(1 for r in results if r[1]),"/",len(results))
