/** Money is stored as integer minor units: NGN 1.00 = 100 kobo. */
export type Money = number & { readonly __brand: "MoneyMinorUnits" };
export type Quantity = number & { readonly __brand: "Quantity" };
export type ISODate = string & { readonly __brand: "ISODate" };

export type PaymentMethod = "cash" | "pos" | "pos1" | "pos2" | "bank" | "transfer";

export interface Product {
  id: string;
  name: string;
  openingQuantity: number;
  sellingPrice: Money;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface InvoiceLine {
  productId: string;
  productNameSnapshot: string;
  quantity: number;
  unitPrice: Money;
}

export interface Invoice {
  id: string;
  invoiceNumber: string;
  date: ISODate;
  customerName: string;
  lines: InvoiceLine[];
  gross: Money;
  discount: Money;
  total: Money;
  createdAt: string;
  updatedAt: string;
  revision: number;
  status: "posted" | "voided";
}

export interface Purchase {
  id: string;
  date: ISODate;
  productId: string;
  quantity: number;
  unitCost: Money;
  supplierName: string;
  createdAt: string;
}

export interface StockAdjustment {
  id: string;
  date: ISODate;
  productId: string;
  quantityDelta: number;
  reason: string;
  createdAt: string;
}

export interface Payment {
  id: string;
  invoiceId: string;
  date: ISODate;
  amount: Money;
  method: PaymentMethod;
  paidBy: string;
  createdAt: string;
}

export interface BusinessState {
  currency: string;
  products: Product[];
  invoices: Invoice[];
  purchases: Purchase[];
  adjustments: StockAdjustment[];
  payments: Payment[];
}

export type EntityKind =
  | "product"
  | "invoice"
  | "purchase"
  | "stock-adjustment"
  | "payment";

export interface DomainError {
  code: string;
  message: string;
  field?: string;
}

export type Result<T> =
  | { ok: true; value: T }
  | { ok: false; errors: DomainError[] };
