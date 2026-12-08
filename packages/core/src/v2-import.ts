import type { BusinessState, DomainError } from "./types.js";
import { parseMoney } from "./money.js";
import { isISODate } from "@biz/validation";

type LegacyRecord = Record<string, unknown>;

export interface V2ImportResult {
  state?: BusinessState;
  errors: DomainError[];
  warnings: string[];
}

/**
 * Deliberately conservative V2 importer.
 * It reports malformed legacy rows rather than guessing missing values.
 * Full importer coverage should be extended with real-world backup fixtures.
 */
export function inspectV2Backup(input: unknown): V2ImportResult {
  const errors: DomainError[] = [];
  const warnings: string[] = [];
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { errors: [{ code: "INVALID_BACKUP", message: "Backup must be a JSON object." }], warnings };
  }
  const raw = input as LegacyRecord;
  for (const key of ["items", "inv", "buys", "adj"]) {
    if (raw[key] !== undefined && !Array.isArray(raw[key])) {
      errors.push({ code: "INVALID_BACKUP_FIELD", field: key, message: `${key} must be an array.` });
    }
  }
  if (!Array.isArray(raw.items) || !Array.isArray(raw.inv)) {
    errors.push({ code: "MISSING_REQUIRED_DATA", message: "V2 backup must contain items and inv arrays." });
  }
  if (errors.length) return { errors, warnings };

  const items = raw.items as LegacyRecord[];
  const invoices = raw.inv as LegacyRecord[];
  const ids = new Set<string>();
  for (const [index, item] of items.entries()) {
    if (typeof item.id !== "string" || !item.id || typeof item.name !== "string") {
      errors.push({ code: "INVALID_ITEM", field: `items.${index}`, message: "Each item needs a string ID and name." });
    } else if (ids.has(item.id)) {
      errors.push({ code: "DUPLICATE_ID", field: `items.${index}.id`, message: "Duplicate product ID." });
    } else ids.add(item.id);
    if (!Number.isFinite(Number(item.start ?? 0)) || Number(item.start ?? 0) < 0) {
      errors.push({ code: "INVALID_STOCK", field: `items.${index}.start`, message: "Opening stock must be finite and non-negative." });
    }
  }
  for (const [index, invoice] of invoices.entries()) {
    if (typeof invoice.id !== "string" || typeof invoice.no !== "string" || !Array.isArray(invoice.lines)) {
      errors.push({ code: "INVALID_INVOICE", field: `inv.${index}`, message: "Invoice needs ID, invoice number and line array." });
      continue;
    }
    if (typeof invoice.date !== "string" || !isISODate(invoice.date)) {
      errors.push({ code: "INVALID_DATE", field: `inv.${index}.date`, message: "Invoice date is invalid." });
    }
    for (const [lineIndex, line] of (invoice.lines as LegacyRecord[]).entries()) {
      if (typeof line.item !== "string" || !ids.has(line.item)) {
        errors.push({ code: "UNKNOWN_PRODUCT", field: `inv.${index}.lines.${lineIndex}.item`, message: "Invoice line references an unknown product." });
      }
      if (!Number.isFinite(Number(line.qty)) || Number(line.qty) <= 0) {
        errors.push({ code: "INVALID_QUANTITY", field: `inv.${index}.lines.${lineIndex}.qty`, message: "Invoice quantity is invalid." });
      }
    }
  }
  if (!errors.length) warnings.push("Structural checks passed. Monetary reconciliation and payment normalization are still required before import.");
  return { errors, warnings };
}
