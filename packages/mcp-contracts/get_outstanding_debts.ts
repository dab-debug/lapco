import { money, safeText, schemaOf, type FieldSpec, type ToolDef } from "./tool-kit.js";

const spec: Record<string, FieldSpec> = {
  limit: { type: "int", min: 1, max: 50, default: 20 },
  minimumKobo: { type: "int", min: 1, max: 1_000_000_000_000, default: 1 },
};

// What a customer owes: the unpaid part of each POSTED invoice (total minus payments received).
// Deliberately NOT the invoice_balances view: that view still counts voided invoices, and it adds
// refunds back onto the balance, which would make a customer who was paid back look like a debtor.
const OWED = `
  FROM invoices i
  LEFT JOIN (SELECT invoice_id, SUM(amount) AS paid FROM payments GROUP BY invoice_id) p ON p.invoice_id = i.id
  WHERE i.status = 'posted' AND i.total - COALESCE(p.paid, 0) > 0
  GROUP BY lower(trim(i.customer_name))
  HAVING SUM(i.total - COALESCE(p.paid, 0)) >= ?`;

interface Row { name: string; owed: number; invoices: number; oldest: string }

export const getOutstandingDebts: ToolDef = {
  name: "get_outstanding_debts",
  description: "Read-only. Customers who still owe money on posted invoices, biggest first, with the oldest unpaid invoice date. A customer's differently typed names are combined. Voided invoices and refunds do not create debts. Cannot change anything.",
  inputSchema: schemaOf(spec),
  spec,
  run(ctx, args) {
    const limit = Number(args["limit"]);
    const minimum = Number(args["minimumKobo"]);
    const rows = ctx.db.all<Row>(
      `SELECT MIN(i.customer_name) AS name, SUM(i.total - COALESCE(p.paid, 0)) AS owed, COUNT(*) AS invoices, MIN(substr(i.invoice_date, 1, 10)) AS oldest ${OWED}
       ORDER BY owed DESC, lower(trim(i.customer_name)) LIMIT ?`,
      [minimum, limit],
    );
    const totals = ctx.db.get<{ total: number; n: number }>(
      `SELECT COALESCE(SUM(owed), 0) AS total, COUNT(*) AS n FROM (SELECT SUM(i.total - COALESCE(p.paid, 0)) AS owed ${OWED})`,
      [minimum],
    ) ?? { total: 0, n: 0 };
    return {
      data: {
        customers: rows.map((r) => ({ customer: safeText(r.name) || "(no name)", invoices: r.invoices, oldestInvoiceDate: r.oldest, owed: money(r.owed) })),
        customerCount: totals.n,
        totalOwed: money(totals.total),
      },
      rows: rows.length,
      truncated: totals.n > rows.length,
    };
  },
};
