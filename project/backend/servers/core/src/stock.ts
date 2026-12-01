import type { BusinessState } from "./types.js";

export interface StockMovement {
  id: string;
  date: string;
  quantityDelta: number;
  kind: "opening" | "purchase" | "sale" | "adjustment";
}

export function movementsForProduct(state: BusinessState, productId: string): StockMovement[] {
  const product = state.products.find(item => item.id === productId);
  if (!product) throw new Error(`Unknown product: ${productId}`);
  const movements: StockMovement[] = [
    { id: `opening:${product.id}`, date: "0001-01-01", quantityDelta: product.openingQuantity, kind: "opening" },
    ...state.purchases.filter(p => p.productId === productId).map(p => ({
      id: p.id, date: p.date, quantityDelta: p.quantity, kind: "purchase" as const
    })),
    ...state.invoices.filter(i => i.status === "posted").flatMap(i =>
      i.lines.filter(line => line.productId === productId).map((line, index) => ({
        id: `${i.id}:${index}`, date: i.date, quantityDelta: -line.quantity, kind: "sale" as const
      }))
    ),
    ...state.adjustments.filter(a => a.productId === productId).map(a => ({
      id: a.id, date: a.date, quantityDelta: a.quantityDelta, kind: "adjustment" as const
    }))
  ];
  return movements.sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
}

export function stockOnDate(state: BusinessState, productId: string, date: string): number {
  return movementsForProduct(state, productId)
    .filter(movement => movement.date <= date)
    .reduce((balance, movement) => balance + movement.quantityDelta, 0);
}

export function validateStockTimeline(state: BusinessState, productId: string): string[] {
  let balance = 0;
  const failures: string[] = [];
  for (const movement of movementsForProduct(state, productId)) {
    balance += movement.quantityDelta;
    if (balance < 0) failures.push(`Stock becomes negative on ${movement.date} after ${movement.kind} ${movement.id}.`);
  }
  return failures;
}
