import type {
  BusinessState,
  Invoice,
  Money,
  Payment,
  PaymentReversal
} from "./types.js";
import { isISODate } from "@biz/validation";

/**
 * Net money received for an invoice:
 * original payments minus immutable payment reversals.
 */
export function invoicePaid(
  invoice: Invoice,
  payments: Payment[],
  reversals: PaymentReversal[] = []
): Money {
  const invoicePayments = payments.filter(
    payment => payment.invoiceId === invoice.id
  );

  const originalPaid = invoicePayments.reduce(
    (sum, payment) => sum + payment.amount,
    0
  );

  const paymentIds = new Set(invoicePayments.map(payment => payment.id));

  const refunded = reversals
    .filter(reversal => paymentIds.has(reversal.paymentId))
    .reduce((sum, reversal) => sum + reversal.amount, 0);

  return Math.max(0, originalPaid - refunded) as Money;
}

export function invoiceBalance(
  invoice: Invoice,
  payments: Payment[],
  reversals: PaymentReversal[] = []
): Money {
  return Math.max(
    0,
    invoice.total - invoicePaid(invoice, payments, reversals)
  ) as Money;
}

export function validatePayment(
  state: BusinessState,
  payment: Payment
): string[] {
  const invoice = state.invoices.find(
    item => item.id === payment.invoiceId && item.status === "posted"
  );

  if (!invoice) {
    return ["Payment must reference an existing posted invoice."];
  }

  if (!Number.isSafeInteger(payment.amount) || payment.amount <= 0) {
    return ["Payment amount must be a positive valid money amount."];
  }

  if (
    payment.amount >
    invoiceBalance(invoice, state.payments, state.paymentReversals ?? [])
  ) {
    return ["Payment exceeds the outstanding invoice balance."];
  }

  if (!isISODate(payment.date)) {
    return ["Payment date must be a real YYYY-MM-DD date."];
  }

  return [];
}
