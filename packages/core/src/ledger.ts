import type { BusinessState, Invoice, Money, Payment } from "./types.js";
import { isISODate } from "./validation.js";

export function invoicePaid(invoice: Invoice, payments: Payment[]): Money {
  return payments
    .filter(payment => payment.invoiceId === invoice.id)
    .reduce((sum, payment) => sum + payment.amount, 0) as Money;
}

export function invoiceBalance(invoice: Invoice, payments: Payment[]): Money {
  return Math.max(0, invoice.total - invoicePaid(invoice, payments)) as Money;
}

export function validatePayment(state: BusinessState, payment: Payment): string[] {
  const invoice = state.invoices.find(item => item.id === payment.invoiceId && item.status === "posted");
  if (!invoice) return ["Payment must reference an existing posted invoice."];
  if (!Number.isSafeInteger(payment.amount) || payment.amount <= 0) return ["Payment amount must be a positive valid money amount."];
  if (payment.amount > invoiceBalance(invoice, state.payments)) return ["Payment exceeds the outstanding invoice balance."];
  if (!isISODate(payment.date)) return ["Payment date must be a real YYYY-MM-DD date."];
  return [];
}
