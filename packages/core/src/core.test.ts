import test from "node:test";
import assert from "node:assert/strict";
import { parseMoney, stockOnDate, validateStockTimeline, invoicePaid, invoiceBalance, validatePayment } from "./index.js";
import { parseISODate as iso } from "./index.js";
import type { BusinessState, Invoice, Money } from "./types.js";

const state: BusinessState = {
  currency: "NGN",
  products: [{ id: "rice", name: "Rice", openingQuantity: 10, sellingPrice: 250000 as Money, active: true, createdAt: "", updatedAt: "" }],
  invoices: [],
  purchases: [],
  adjustments: [],
  payments: []
};

test("money parsing stores kobo and rejects invalid numeric input", () => {
  assert.equal(parseMoney("1,234.50"), 123450);
  assert.throws(() => parseMoney("12abc"));
  assert.throws(() => parseMoney("Infinity"));
  assert.throws(() => parseMoney("-1"));
});

test("stock includes purchases, sales and adjustments in date order", () => {
  const s: BusinessState = {
    ...state,
    purchases: [{ id: "buy1", date: iso("2026-01-03"), productId: "rice", quantity: 5, unitCost: 10000 as Money, supplierName: "", createdAt: "" }],
    invoices: [{
      id: "inv1", invoiceNumber: "INV-001", date: iso("2026-01-04"), customerName: "",
      lines: [{ productId: "rice", productNameSnapshot: "Rice", quantity: 4, unitPrice: 20000 as Money }],
      gross: 80000 as Money, discount: 0 as Money, total: 80000 as Money, createdAt: "", updatedAt: "", revision: 1, status: "posted"
    }]
  };
  assert.equal(stockOnDate(s, "rice", iso("2026-01-02")), 10);
  assert.equal(stockOnDate(s, "rice", iso("2026-01-04")), 11);
  assert.deepEqual(validateStockTimeline(s, "rice"), []);
});

test("historical movements that make later stock negative are detected", () => {
  const s: BusinessState = {
    ...state,
    invoices: [{
      id: "sale", invoiceNumber: "S-1", date: iso("2026-01-02"), customerName: "",
      lines: [{ productId: "rice", productNameSnapshot: "Rice", quantity: 12, unitPrice: 100 as Money }],
      gross: 1200 as Money, discount: 0 as Money, total: 1200 as Money, createdAt: "", updatedAt: "", revision: 1, status: "posted"
    }]
  };
  assert.equal(stockOnDate(s, "rice", iso("2026-01-02")), -2);
  assert.equal(validateStockTimeline(s, "rice").length, 1);
});

test("invoice outstanding balance uses separately stored payments", () => {
  const invoice: Invoice = {
    id: "i1", invoiceNumber: "1", date: iso("2026-01-01"), customerName: "",
    lines: [], gross: 10000 as Money, discount: 0 as Money, total: 10000 as Money,
    createdAt: "", updatedAt: "", revision: 1, status: "posted"
  };
  assert.equal(invoiceBalance(invoice, [{ id: "p1", invoiceId: "i1", date: iso("2026-01-02"), amount: 2500 as Money, method: "cash", paidBy: "", createdAt: "" }]), 7500);
});


test("refund reversals reduce net paid and restore invoice balance", () => {
  const invoice: Invoice = {
    id: "refund-invoice",
    invoiceNumber: "R-1",
    date: iso("2026-01-01"),
    customerName: "",
    lines: [],
    gross: 10000 as Money,
    discount: 0 as Money,
    total: 10000 as Money,
    createdAt: "",
    updatedAt: "",
    revision: 1,
    status: "posted"
  };

  const payment = {
    id: "original-payment",
    invoiceId: invoice.id,
    date: iso("2026-01-02"),
    amount: 10000 as Money,
    method: "cash" as const,
    paidBy: "cashier-1",
    createdAt: ""
  };

  const reversal = {
    id: "refund-1",
    paymentId: payment.id,
    refundRequestId: "request-1",
    amount: 3000 as Money,
    reason: "Damaged goods",
    reversedBy: "accounts-1",
    reversedAt: "2026-01-03T10:00:00.000Z"
  };

  assert.equal(invoicePaid(invoice, [payment], [reversal]), 7000);
  assert.equal(invoiceBalance(invoice, [payment], [reversal]), 3000);

  const stateWithRefund: BusinessState = {
    ...state,
    invoices: [invoice],
    payments: [payment],
    paymentReversals: [reversal]
  };

  const extraPayment = {
    id: "extra-payment",
    invoiceId: invoice.id,
    date: iso("2026-01-04"),
    amount: 3001 as Money,
    method: "cash" as const,
    paidBy: "cashier-1",
    createdAt: ""
  };

  assert.deepEqual(validatePayment(stateWithRefund, extraPayment), [
    "Payment exceeds the outstanding invoice balance."
  ]);

  assert.deepEqual(
    validatePayment(stateWithRefund, {
      ...extraPayment,
      amount: 3000 as Money
    }),
    []
  );
});
