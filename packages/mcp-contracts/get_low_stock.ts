import { safeText, schemaOf, type FieldSpec, type ToolDef } from "./tool-kit.js";

const spec: Record<string, FieldSpec> = {
  threshold: { type: "number", min: 0, max: 1_000_000 },
  limit: { type: "int", min: 1, max: 50, default: 20 },
};

interface Row { id: string; name: string; stock: number }

export const getLowStock: ToolDef = {
  name: "get_low_stock",
  description: "Read-only. Active products whose stock is at or below the given quantity, lowest first. Ask the owner what counts as low; there is no built-in reorder level. Cannot change anything.",
  inputSchema: schemaOf(spec),
  spec,
  run(ctx, args) {
    const limit = Number(args["limit"]);
    const rows = ctx.db.all<Row>(
      `SELECT s.product_id AS id, s.name AS name, s.stock_quantity AS stock
       FROM product_stock s JOIN products p ON p.id = s.product_id
       WHERE p.active = 1 AND s.stock_quantity <= ?
       ORDER BY s.stock_quantity ASC, s.name
       LIMIT ?`,
      [Number(args["threshold"]), limit + 1],
    );
    const shown = rows.slice(0, limit);
    return {
      data: { products: shown.map((r) => ({ productId: r.id, name: safeText(r.name), stockQuantity: Math.round(r.stock * 1000) / 1000 })) },
      rows: shown.length,
      truncated: rows.length > limit,
    };
  },
};
