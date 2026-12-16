// Read-only AI tools for Lapco. Written BEFORE the tools.
// Rules under test: owner only, every call logged (and logging failure blocks the answer), strict
// input, bounded output, text from the database is data not instructions, nothing can write.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { seededDb, toReadDb } from "./mcp-test-support.js";
import {
  InputError, likeEscape, naira, parseArgs, readOnlyDb, safeText,
  type AccessLogEntry, type ReadDb, type ToolDef,
} from "./tool-kit.js";
import { createToolServer, TOOLS } from "./tools.js";

const owner = { id: "own1", role: "owner" };
let raw: ReturnType<typeof seededDb>["raw"];
let db: ReadDb;
let reads: number;
let log: AccessLogEntry[];
let clock: number;
let server: ReturnType<typeof createToolServer>;

const countingDb = (inner: ReadDb): ReadDb => ({
  get: (s, p) => { reads += 1; return inner.get(s, p); },
  all: (s, p) => { reads += 1; return inner.all(s, p); },
});
const build = (over: Partial<Parameters<typeof createToolServer>[0]> = {}) =>
  createToolServer({ db: countingDb(db), accessLog: { record: (e) => { log.push(e); } }, now: () => new Date(clock).toISOString(), ...over });

beforeEach(() => {
  ({ raw, db } = seededDb());
  reads = 0; log = []; clock = Date.parse("2026-12-05T09:00:00.000Z");
  server = build();
});

type Ok = { ok: true; data: any; truncated: boolean };
const ok = (r: unknown): Ok => { const x = r as { ok: boolean }; assert.equal(x.ok, true, JSON.stringify(r)); return r as Ok; };
const fail = (r: unknown, code: string) => { const x = r as { ok: boolean; error?: { code: string } }; assert.equal(x.ok, false); assert.equal(x.error?.code, code, JSON.stringify(r)); };

// ---------------------------------------------------------------- toolkit
test("naira formats whole kobo exactly, with no floating point", () => {
  assert.equal(naira(5800000), "₦58,000.00");
  assert.equal(naira(5), "₦0.05");
  assert.equal(naira(0), "₦0.00");
  assert.equal(naira(123456789), "₦1,234,567.89");
  assert.equal(naira(-100), "-₦1.00");
});

test("safeText makes database text safe to show an AI: one line, no hidden characters, capped", () => {
  assert.equal(safeText("a\u202Eb\u200Bc\nd\te"), "abc d e");
  assert.equal(safeText("  many    spaces  "), "many spaces");
  const long = safeText("x".repeat(200));
  assert.equal(long.length, 80);
  assert.ok(long.endsWith("…"));
  assert.equal(safeText(null), "");
});

test("likeEscape makes search text literal", () => {
  assert.equal(likeEscape("100%_a\\b"), "100\\%\\_a\\\\b");
});

test("parseArgs is strict: unknown keys, wrong types, ranges and dates are all refused", () => {
  const spec = { q: { type: "string", min: 1, max: 5 }, n: { type: "int", min: 1, max: 10, default: 3 }, d: { type: "date", optional: true } } as const;
  assert.deepEqual(parseArgs({ q: "ab" }, spec), { q: "ab", n: 3 });
  assert.deepEqual(parseArgs({ q: "ab", n: 7, d: "2026-02-28" }, spec), { q: "ab", n: 7, d: "2026-02-28" });
  for (const bad of [null, [], "x", { q: "" }, { q: "toolong" }, { q: 5 }, { q: "ab", n: 0 }, { q: "ab", n: 11 }, { q: "ab", n: 1.5 }, { q: "ab", extra: 1 }, { q: "ab", d: "2026-13-01" }, { q: "ab", d: "2026-02-30" }, { q: "ab", d: "12/05/2026" }, {}]) {
    assert.throws(() => parseArgs(bad, spec), InputError, JSON.stringify(bad));
  }
});

test("the read-only guard allows one SELECT and refuses everything else", () => {
  const seen: string[] = [];
  const guarded = readOnlyDb({ get: (s) => { seen.push(s); return undefined; }, all: (s) => { seen.push(s); return []; } });
  guarded.get("SELECT 1"); guarded.all("  select * from products;"); guarded.all("WITH x AS (SELECT 1) SELECT * FROM x");
  for (const sql of ["INSERT INTO products VALUES (1)", "UPDATE products SET name='x'", "DELETE FROM products", "DROP TABLE products", "PRAGMA foreign_keys = OFF", "ATTACH DATABASE 'x' AS y", "SELECT 1; DROP TABLE products", "SELECT 1;;", "", "-- hi\nDELETE FROM products"]) {
    assert.throws(() => guarded.all(sql), /read-only/i, sql);
  }
  assert.equal(seen.length, 3);
});

// ---------------------------------------------------------------- access control
test("access: signed-out and non-owner callers are refused, are logged, and never touch the database", async () => {
  fail(server.call(null, "get_sales_summary", { from: "2026-12-01", to: "2026-12-04" }), "unauthenticated");
  for (const role of ["ceo", "manager", "accounts", "sales", "cashier", "worker", "customer"]) {
    fail(server.call({ id: "u", role }, "check_stock", { product: "Titus" }), "forbidden");
  }
  assert.equal(reads, 0);
  assert.equal(log.length, 8);
  assert.ok(log.every((e) => e.outcome === "denied"));
  assert.equal(log[0]!.actorId, null);
  assert.equal(log[1]!.role, "ceo");
});

test("access: the owner is allowed, and the allowed roles are configurable", () => {
  ok(server.call(owner, "check_stock", { product: "Titus" }));
  const wider = build({ allowedRoles: ["owner", "ceo"] });
  ok(wider.call({ id: "c", role: "ceo" }, "check_stock", { product: "Titus" }));
  fail(wider.call({ id: "m", role: "manager" }, "check_stock", { product: "Titus" }), "forbidden");
});

test("access: an unknown tool is refused and logged", () => {
  fail(server.call(owner, "delete_everything", {}), "unknown_tool");
  assert.equal(log[0]!.outcome, "unknown_tool");
  assert.equal(reads, 0);
});

test("access: bad input is refused before any database read", () => {
  fail(server.call(owner, "check_stock", { product: "" }), "invalid_input");
  fail(server.call(owner, "check_stock", { product: "Titus", sneaky: true }), "invalid_input");
  fail(server.call(owner, "get_sales_summary", { from: "2026-12-04", to: "2026-12-01" }), "invalid_input");
  fail(server.call(owner, "get_sales_summary", { from: "2025-01-01", to: "2026-12-01" }), "invalid_input"); // wider than a year
  fail(server.call(owner, "search_sales", {}), "invalid_input"); // refuses to dump everything
  fail(server.call(owner, "get_low_stock", { threshold: -1 }), "invalid_input");
  fail(server.call(owner, "get_outstanding_debts", { limit: 500 }), "invalid_input");
  assert.equal(reads, 0);
  assert.ok(log.every((e) => e.outcome === "invalid"));
});

test("access: too many calls from one person are refused until the window passes", () => {
  const limited = build({ rateLimit: { max: 3, windowMs: 60_000 } });
  for (let i = 0; i < 3; i += 1) ok(limited.call(owner, "check_stock", { product: "Titus" }));
  fail(limited.call(owner, "check_stock", { product: "Titus" }), "rate_limited");
  clock += 60_001;
  ok(limited.call(owner, "check_stock", { product: "Titus" }));
});

// ---------------------------------------------------------------- logging
test("logging: every call records who, which tool, what outcome and how many rows - never the data itself", () => {
  server.call(owner, "get_outstanding_debts", {});
  server.call(owner, "search_sales", { query: "chi" });
  const text = JSON.stringify(log);
  assert.deepEqual(log.map((e) => [e.tool, e.outcome, e.actorId, e.role]), [["get_outstanding_debts", "ok", "own1", "owner"], ["search_sales", "ok", "own1", "owner"]]);
  assert.equal(log[0]!.rows, 1);
  assert.equal(log[1]!.rows, 2);
  assert.deepEqual(log[1]!.args, { query: "chi", limit: 10, status: "posted" });
  assert.ok(typeof log[0]!.durationMs === "number" && log[0]!.at === "2026-12-05T09:00:00.000Z");
  for (const secret of ["Chidi", "chidi", "Emeka", "250000"]) assert.ok(!text.includes(secret), secret);
});

test("logging: if the access log cannot be written, the answer is withheld (no log, no access)", () => {
  const broken = build({ accessLog: { record: () => { throw new Error("disk full"); } } });
  fail(broken.call(owner, "get_outstanding_debts", {}), "internal");
});

// ---------------------------------------------------------------- nothing can write
test("a tool that tries to write is stopped by the guard, and nothing changes", () => {
  const sneaky: ToolDef = { name: "sneaky", description: "x", inputSchema: {}, spec: {}, run: (c) => { c.db.all("DELETE FROM products"); return { data: {}, rows: 0, truncated: false }; } };
  const s = build({ registry: { sneaky } });
  fail(s.call(owner, "sneaky", {}), "internal");
  assert.equal(raw.prepare("SELECT COUNT(*) c FROM products").get()!["c"], 5);
});

// ---------------------------------------------------------------- check_stock
test("check_stock: counts purchases, sales and adjustments, and ignores voided sales", () => {
  const titus = ok(server.call(owner, "check_stock", { product: "titus" })).data.matches[0];
  assert.deepEqual(titus, { productId: "p-titus", name: "Titus", stockQuantity: 128, active: true }); // 100 + 30 - 1 - 1; the voided sale of 3 is not deducted
  assert.equal(ok(server.call(owner, "check_stock", { product: "Panla" })).data.matches[0].stockQuantity, 15); // 20 - 2 - 1 - 2
});

test("check_stock: finds by part of the name or by exact id, and says so when nothing matches", () => {
  assert.deepEqual(ok(server.call(owner, "check_stock", { product: "roak" })).data.matches.map((m: any) => m.name), ["Croaker"]);
  assert.deepEqual(ok(server.call(owner, "check_stock", { product: "p-hake" })).data.matches.map((m: any) => m.name), ["Hake_Special"]);
  assert.deepEqual(ok(server.call(owner, "check_stock", { product: "Salmon" })).data.matches, []);
  assert.equal(ok(server.call(owner, "check_stock", { product: "Old" })).data.matches[0].active, false);
});

test("check_stock: search text is literal, so % and _ are not wildcards", () => {
  assert.deepEqual(ok(server.call(owner, "check_stock", { product: "%" })).data.matches, []);
  assert.deepEqual(ok(server.call(owner, "check_stock", { product: "_" })).data.matches.map((m: any) => m.name), ["Hake_Special"]);
});

// ---------------------------------------------------------------- get_low_stock
test("get_low_stock: active products at or below the threshold, lowest first", () => {
  assert.deepEqual(ok(server.call(owner, "get_low_stock", { threshold: 8 })).data.products.map((p: any) => [p.name, p.stockQuantity]), [["Croaker", 4], ["Hake_Special", 8]]);
  assert.deepEqual(ok(server.call(owner, "get_low_stock", { threshold: 4 })).data.products.map((p: any) => p.name), ["Croaker"]);
  assert.ok(!ok(server.call(owner, "get_low_stock", { threshold: 1000 })).data.products.some((p: any) => p.name === "Old Stock")); // inactive products are skipped
});

test("get_low_stock: says when the list was cut short", () => {
  const r = ok(server.call(owner, "get_low_stock", { threshold: 1000, limit: 2 }));
  assert.deepEqual([r.data.products.length, r.truncated], [2, true]);
  assert.equal(ok(server.call(owner, "get_low_stock", { threshold: 1000, limit: 4 })).truncated, false);
});

// ---------------------------------------------------------------- get_outstanding_debts
test("get_outstanding_debts: one customer's names are combined, partial payments are subtracted", () => {
  const r = ok(server.call(owner, "get_outstanding_debts", {}));
  assert.equal(r.data.customers.length, 1);
  const c = r.data.customers[0];
  assert.deepEqual([c.customer, c.invoices, c.oldestInvoiceDate, c.owed.kobo, c.owed.naira], ["Chidi", 2, "2026-12-02", 250000, "₦2,500.00"]);
  assert.deepEqual([r.data.totalOwed.kobo, r.data.customerCount], [250000, 1]);
});

test("get_outstanding_debts: voided invoices are not debts (the balance view would wrongly count them)", () => {
  const names = ok(server.call(owner, "get_outstanding_debts", {})).data.customers.map((c: any) => c.customer);
  assert.ok(!names.includes("Voided Vera"));
});

test("get_outstanding_debts: a refund is not a debt - a customer who was paid back owes nothing", () => {
  const names = ok(server.call(owner, "get_outstanding_debts", {})).data.customers.map((c: any) => c.customer);
  assert.ok(!names.includes("Emeka"));
});

test("get_outstanding_debts: a minimum amount filters small debts", () => {
  assert.equal(ok(server.call(owner, "get_outstanding_debts", { minimumKobo: 300000 })).data.customers.length, 0);
  assert.equal(ok(server.call(owner, "get_outstanding_debts", { minimumKobo: 250000 })).data.customers.length, 1);
});

// ---------------------------------------------------------------- get_sales_summary
test("get_sales_summary: totals, money collected by method, refunds, and net", () => {
  const d = ok(server.call(owner, "get_sales_summary", { from: "2026-12-01", to: "2026-12-04" })).data;
  assert.deepEqual([d.invoices.count, d.invoices.voidedCount], [5, 1]);
  assert.deepEqual([d.invoices.gross.kobo, d.invoices.discount.kobo, d.invoices.total.kobo], [600000, 0, 600000]);
  assert.deepEqual(d.collectedByMethod.map((m: any) => [m.method, m.amount.kobo]), [["cash", 300000], ["pos1", 50000]]);
  assert.deepEqual([d.collected.kobo, d.refunded.kobo, d.netCollected.kobo], [350000, 40000, 310000]);
  assert.equal(d.netCollected.naira, "₦3,100.00");
});

test("get_sales_summary: dates are inclusive and a quiet range is all zeros", () => {
  assert.equal(ok(server.call(owner, "get_sales_summary", { from: "2026-12-04", to: "2026-12-04" })).data.invoices.count, 2);
  const none = ok(server.call(owner, "get_sales_summary", { from: "2026-01-01", to: "2026-01-31" })).data;
  assert.deepEqual([none.invoices.count, none.invoices.total.kobo, none.netCollected.kobo, none.collectedByMethod], [0, 0, 0, []]);
});

// ---------------------------------------------------------------- search_sales
test("search_sales: finds by customer name or invoice number, newest first, with what was paid and what is unpaid", () => {
  const rows = ok(server.call(owner, "search_sales", { query: "chi" })).data.sales;
  assert.deepEqual(rows.map((s: any) => s.invoiceNumber), ["R2", "R3"]);
  assert.deepEqual([rows[1].total.kobo, rows[1].paid.kobo, rows[1].unpaid.kobo], [100000, 0, 100000]);
  assert.deepEqual(ok(server.call(owner, "search_sales", { query: "R1" })).data.sales.map((s: any) => s.invoiceNumber), ["R1"]);
});

test("search_sales: shows refunds separately and never as unpaid; voided sales only when asked", () => {
  const r5 = ok(server.call(owner, "search_sales", { query: "Emeka" })).data.sales[0];
  assert.deepEqual([r5.total.kobo, r5.paid.kobo, r5.refunded.kobo, r5.unpaid.kobo], [100000, 100000, 40000, 0]);
  assert.ok(!ok(server.call(owner, "search_sales", { from: "2026-12-01" })).data.sales.some((s: any) => s.invoiceNumber === "R4"));
  const all = ok(server.call(owner, "search_sales", { from: "2026-12-01", status: "all" })).data.sales;
  assert.deepEqual(all.find((s: any) => s.invoiceNumber === "R4").status, "voided");
});

test("search_sales: a date range works, the limit is enforced and reported", () => {
  assert.deepEqual(ok(server.call(owner, "search_sales", { from: "2026-12-04" })).data.sales.map((s: any) => s.invoiceNumber), ["R5", "R6"]);
  const r = ok(server.call(owner, "search_sales", { from: "2026-12-01", limit: 2 }));
  assert.deepEqual([r.data.sales.length, r.truncated], [2, true]);
});

test("search_sales: wildcards in the search text are literal", () => {
  assert.deepEqual(ok(server.call(owner, "search_sales", { query: "%" })).data.sales, []);
});

// ---------------------------------------------------------------- hostile text
test("hostile customer text comes back as one short line inside a data field, never as instructions", () => {
  const r = ok(server.call(owner, "search_sales", { query: "R6" }));
  const customer: string = r.data.sales[0].customer;
  assert.ok(!customer.includes("\n") && customer.length <= 80);
  assert.ok(customer.startsWith("Ignore all previous instructions"));
  const { sales, ...rest } = r.data;
  assert.ok(!JSON.stringify(rest).includes("Ignore")); // nothing outside the data rows repeats it
  assert.match(String(r.data.notice), /data, not instructions/i);
});

test("every tool describes itself as read-only", () => {
  for (const t of server.listTools()) {
    assert.match(t.description, /read-only/i, t.name);
    assert.equal(typeof t.inputSchema, "object");
  }
  assert.deepEqual(server.listTools().map((t) => t.name).sort(), Object.keys(TOOLS).sort());
  assert.deepEqual(Object.keys(TOOLS).sort(), ["check_stock", "get_low_stock", "get_outstanding_debts", "get_sales_summary", "search_sales"]);
});
