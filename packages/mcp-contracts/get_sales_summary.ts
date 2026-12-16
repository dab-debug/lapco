import { daysBetween, InputError, money, schemaOf, type FieldSpec, type ToolDef } from "./tool-kit.js";

const spec: Record<string, FieldSpec> = { from: { type: "date" }, to: { type: "date" } };
const MAX_DAYS = 366;

export const getSalesSummary: ToolDef = {
  name: "get_sales_summary",
  description: "Read-only. Sales totals for a date range (inclusive, at most one year): posted invoices, discounts, money collected by payment method, refunds and net collected. Cannot change anything.",
  inputSchema: schemaOf(spec),
  spec,
  check(args) {
    const days = daysBetween(String(args["from"]), String(args["to"]));
    if (days < 0) throw new InputError("from must not be after to");
    if (days >= MAX_DAYS) throw new InputError(`The range can cover at most ${MAX_DAYS} days`);
  },
  run(ctx, args) {
    const range = [String(args["from"]), String(args["to"])];
    const sales = ctx.db.get<{ n: number; gross: number; discount: number; total: number }>(
      `SELECT COUNT(*) AS n, COALESCE(SUM(gross), 0) AS gross, COALESCE(SUM(discount), 0) AS discount, COALESCE(SUM(total), 0) AS total
       FROM invoices WHERE status = 'posted' AND substr(invoice_date, 1, 10) BETWEEN ? AND ?`, range) ?? { n: 0, gross: 0, discount: 0, total: 0 };
    const voided = ctx.db.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM invoices WHERE status = 'voided' AND substr(invoice_date, 1, 10) BETWEEN ? AND ?", range)?.n ?? 0;
    const byMethod = ctx.db.all<{ method: string; amount: number }>(
      "SELECT method, SUM(amount) AS amount FROM payments WHERE substr(payment_date, 1, 10) BETWEEN ? AND ? GROUP BY method ORDER BY method", range);
    const refunded = ctx.db.get<{ amount: number }>(
      "SELECT COALESCE(SUM(amount), 0) AS amount FROM payment_reversals WHERE substr(reversed_at, 1, 10) BETWEEN ? AND ?", range)?.amount ?? 0;
    const collected = byMethod.reduce((sum, m) => sum + m.amount, 0);
    return {
      data: {
        from: range[0], to: range[1],
        invoices: { count: sales.n, voidedCount: voided, gross: money(sales.gross), discount: money(sales.discount), total: money(sales.total) },
        collectedByMethod: byMethod.map((m) => ({ method: m.method, amount: money(m.amount) })),
        collected: money(collected),
        refunded: money(refunded),
        netCollected: money(collected - refunded),
      },
      rows: 1,
      truncated: false,
    };
  },
};
