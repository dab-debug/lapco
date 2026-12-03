import type { Money } from "./types.js";

/** Parse user-entered major currency units without accepting NaN or Infinity. */
export function parseMoney(input: string | number): Money {
  const raw = typeof input === "number" ? String(input) : input.trim();
  if (!raw || !/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(raw)) {
    throw new Error("Enter a valid amount with no more than 2 decimal places.");
  }
  const normalized = raw.replaceAll(",", "");
  const value = Number(normalized);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error("Amount must be a finite, non-negative number.");
  }
  return Math.round(value * 100) as Money;
}

export function moneyFromMinorUnits(value: number): Money {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error("Money must be a non-negative safe integer in minor units.");
  }
  return value as Money;
}

export function formatMoney(value: Money, currency = "₦"): string {
  return `${currency}${(value / 100).toLocaleString("en-NG", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })}`;
}

export function addMoney(...values: Money[]): Money {
  const total = values.reduce((sum, value) => sum + value, 0);
  if (!Number.isSafeInteger(total)) throw new Error("Money total exceeds safe range.");
  return total as Money;
}
