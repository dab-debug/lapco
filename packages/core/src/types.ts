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
  paymentReversals?: PaymentReversal[];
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

/* Lapco order fulfilment, customer feedback, disputes and refunds. */

export type StaffRole =
  | "ceo"
  | "manager"
  | "cashier"
  | "accounts"
  | "sales"
  | "worker";

export type FulfilmentStatus =
  | "queued"
  | "accepted"
  | "rejected"
  | "preparing"
  | "supplied";

export interface OrderFulfilment {
  id: string;
  invoiceId: string;
  status: FulfilmentStatus;
  assignedWorkerId?: string;
  decidedBy?: string;
  decisionRole?: StaffRole;
  decisionNote?: string;
  rejectedReason?: string;
  decidedAt?: string;
  suppliedBy?: string;
  suppliedAt?: string;
  queuedAt: string;
}

export type SurveyStatus =
  | "awaiting_response"
  | "satisfied"
  | "dissatisfied";

export type SurveyResponseSource = "customer" | "staff";

export interface CustomerSurvey {
  id: string;
  invoiceId: string;
  fulfilmentId: string;
  status: SurveyStatus;
  responseSource?: SurveyResponseSource;
  respondentId?: string;
  recordedBy?: string;
  comment?: string;
  submittedAt?: string;
  createdAt: string;
}

export type DisputeStatus =
  | "open"
  | "investigating"
  | "resolved"
  | "rejected";

export type DisputeResolution =
  | "replacement"
  | "correction"
  | "partial_refund"
  | "full_refund"
  | "no_refund";

export interface CustomerDispute {
  id: string;
  surveyId: string;
  invoiceId: string;
  complaint: string;
  status: DisputeStatus;
  assignedCashierId?: string;
  resolutionType?: DisputeResolution;
  resolutionNote?: string;
  resolvedBy?: string;
  resolvedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export type RefundRequestStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "completed";

export interface RefundRequest {
  id: string;
  disputeId: string;
  invoiceId: string;
  requestedAmount: Money;
  approvedAmount?: Money;
  status: RefundRequestStatus;
  reason: string;
  requestedBy: string;
  requestedAt: string;
  approvedBy?: string;
  approverRole?: "manager" | "ceo";
  approvedAt?: string;
  rejectionReason?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PaymentReversal {
  id: string;
  paymentId: string;
  refundRequestId: string;
  amount: Money;
  reason: string;
  reversedBy: string;
  reference?: string;
  reversedAt: string;
}
