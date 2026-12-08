import type { BusinessState, DomainError, Invoice, ISODate, Result } from "./types.js";

export function isISODate(value: string): value is ISODate {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

export function finitePositive(value: number, field: string, allowZero = false): DomainError[] {
  if (!Number.isFinite(value) || (allowZero ? value < 0 : value <= 0)) {
    return [{ code: "INVALID_NUMBER", field, message: `${field} must be a finite ${allowZero ? "non-negative" : "positive"} number.` }];
  }
  return [];
}

export function validateInvoice(invoice: Invoice, state: BusinessState): Result<Invoice> {
  const errors: DomainError[] = [];
  if (!invoice.id.trim()) errors.push({ code: "REQUIRED", field: "id", message: "Invoice ID is required." });
  if (!invoice.invoiceNumber.trim()) errors.push({ code: "REQUIRED", field: "invoiceNumber", message: "Invoice number is required." });
  if (!isISODate(invoice.date)) errors.push({ code: "INVALID_DATE", field: "date", message: "Invoice date must be a real YYYY-MM-DD date." });
  if (!invoice.lines.length) errors.push({ code: "EMPTY_INVOICE", field: "lines", message: "An invoice must contain at least one line." });
  if (!Number.isSafeInteger(invoice.total) || invoice.total < 0) errors.push({ code: "INVALID_MONEY", field: "total", message: "Invoice total is invalid." });
  if (!Number.isSafeInteger(invoice.discount) || invoice.discount < 0) errors.push({ code: "INVALID_MONEY", field: "discount", message: "Invoice discount is invalid." });
  for (const [index, line] of invoice.lines.entries()) {
    if (!state.products.some(product => product.id === line.productId && product.active)) {
      errors.push({ code: "UNKNOWN_PRODUCT", field: `lines.${index}.productId`, message: "Invoice contains an unknown or inactive product." });
    }
    errors.push(...finitePositive(line.quantity, `lines.${index}.quantity`));
    if (!Number.isSafeInteger(line.unitPrice) || line.unitPrice < 0) {
      errors.push({ code: "INVALID_MONEY", field: `lines.${index}.unitPrice`, message: "Unit price is invalid." });
    }
  }
  const calculatedGross = invoice.lines.reduce((sum, line) => sum + line.quantity * line.unitPrice, 0);
  if (!Number.isSafeInteger(calculatedGross) || calculatedGross - invoice.discount !== invoice.total) {
    errors.push({ code: "TOTAL_MISMATCH", field: "total", message: "Invoice total does not match its lines and discount." });
  }
  return errors.length ? { ok: false, errors } : { ok: true, value: invoice };
}

export function parseISODate(value: string): ISODate {
  if (!isISODate(value)) throw new Error(`Invalid date: ${value}`);
  return value;
}
