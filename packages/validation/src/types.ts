export type ISODate = string & { readonly __brand: "ISODate" };

export interface InvoiceLine {
  productId: string;
  quantity: number;
  unitPrice: number;
}

export interface Invoice {
  id: string;
  invoiceNumber: string;
  date: ISODate;
  lines: InvoiceLine[];
  total: number;
  discount: number;
}

export interface BusinessState {
  products: Array<{
    id: string;
    active: boolean;
  }>;
}

export interface DomainError {
  code: string;
  message: string;
  field?: string;
}

export type Result<T> =
  | { ok: true; value: T }
  | { ok: false; errors: DomainError[] };
