import { daysBetween, InputError, likeEscape, money, safeText, schemaOf, type FieldSpec, type ToolDef } from "./tool-kit.js";

const spec: Record<string, FieldSpec> = {
  query: { type: "string", min: 1, max: 64, optional: true },
  from: { type: "date", optional: true },
  to: { type: "date", optional: true },
  limit: { type: "int", min: 1, max: 25, default: 10 },
  status: { type: "enum", values: ["posted", "voided", "all"], default: "posted" },
};

interface Row { number: string; date: string; customer: string; total: number; status: string; saleType: string; paid: number; refunded: number }

export const searchSales: ToolDef = {
  name: "search_sales",
  description: "Read-only. Finds invoices by customer name (part of it), invoice number (start of it) and/or date range, newest first, with what was paid, refunded and is still unpaid. Needs at least a search text or a date. Cannot change anything.",
  inputSchema: schemaOf(spec),
  spec,
  check(args) {
    if (args["query"] === undefined && args["from"] === undefined && args["to"] === undefined) {
      throw new InputError("Give a search text or a date range");
    }
    if (typeof args["from"] === "string" && typeof args["to"] === "string" && daysBetween(args["from"], args["to"]) < 0) {
      throw new InputError("from must not be after to");
    }
  },
  run(ctx, args) {
    const limit = Number(args["limit"]);
    const status = String(args["status"]);
    const query = typeof args["query"] === "string" ? args["query"] : null;
    const from = typeof args["from"] === "string" ? args["from"] : null;
    const to = typeof args["to"] === "string" ? args["to"] : null;
    const rows = ctx.db.all<Row>(
      `SELECT i.invoice_number AS number, substr(i.invoice_date, 1, 10) AS date, i.customer_name AS customer, i.total AS total,
              i.status AS status, i.sale_type AS saleType, COALESCE(p.paid, 0) AS paid, COALESCE(r.refunded, 0) AS refunded
       FROM invoices i
       LEFT JOIN (SELECT invoice_id, SUM(amount) AS paid FROM payments GROUP BY invoice_id) p ON p.invoice_id = i.id
       LEFT JOIN (SELECT pm.invoice_id AS invoice_id, SUM(rv.amount) AS refunded
                  FROM payment_reversals rv JOIN payments pm ON pm.id = rv.payment_id GROUP BY pm.invoice_id) r ON r.invoice_id = i.id
       WHERE (? = 'all' OR i.status = ?)
         AND (? IS NULL OR i.invoice_number LIKE ? ESCAPE '\\' OR lower(i.customer_name) LIKE ? ESCAPE '\\')
         AND (? IS NULL OR substr(i.invoice_date, 1, 10) >= ?)
         AND (? IS NULL OR substr(i.invoice_date, 1, 10) <= ?)
       ORDER BY i.invoice_date DESC, i.invoice_number
       LIMIT ?`,
      [
        status, status,
        query, query === null ? null : `${likeEscape(query)}%`, query === null ? null : `%${likeEscape(query.toLowerCase())}%`,
        from, from, to, to, limit + 1,
      ],
    );
    const shown = rows.slice(0, limit);
    return {
      data: {
        sales: shown.map((r) => ({
          invoiceNumber: safeText(r.number), date: r.date, customer: safeText(r.customer), status: r.status, saleType: r.saleType,
          total: money(r.total), paid: money(r.paid), refunded: money(r.refunded), unpaid: money(Math.max(0, r.total - r.paid)),
        })),
      },
      rows: shown.length,
      truncated: rows.length > limit,
    };
  },
};
