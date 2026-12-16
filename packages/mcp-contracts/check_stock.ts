import { likeEscape, safeText, schemaOf, type FieldSpec, type ToolDef } from "./tool-kit.js";

const spec: Record<string, FieldSpec> = { product: { type: "string", min: 1, max: 64 } };
const LIMIT = 10;

interface Row { id: string; name: string; stock: number; active: number }

export const checkStock: ToolDef = {
  name: "check_stock",
  description: "Read-only. Current stock of products whose name contains the given text, or whose id matches exactly. Counts opening stock, purchases, adjustments and sales (voided sales are not counted). Cannot change anything.",
  inputSchema: schemaOf(spec),
  spec,
  run(ctx, args) {
    const product = String(args["product"]);
    const rows = ctx.db.all<Row>(
      `SELECT s.product_id AS id, s.name AS name, s.stock_quantity AS stock, p.active AS active
       FROM product_stock s JOIN products p ON p.id = s.product_id
       WHERE s.product_id = ? OR lower(s.name) LIKE ? ESCAPE '\\'
       ORDER BY (s.product_id = ?) DESC, s.name
       LIMIT ${LIMIT + 1}`,
      [product, `%${likeEscape(product.toLowerCase())}%`, product],
    );
    const shown = rows.slice(0, LIMIT);
    return {
      data: { matches: shown.map((r) => ({ productId: r.id, name: safeText(r.name), stockQuantity: Math.round(r.stock * 1000) / 1000, active: r.active === 1 })) },
      rows: shown.length,
      truncated: rows.length > LIMIT,
    };
  },
};
