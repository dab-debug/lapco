export type OutboxStatus = "pending" | "syncing" | "synced" | "failed";

export interface OutboxOperation<TPayload = unknown> {
  id: string;
  idempotencyKey: string;
  entityType: string;
  entityId: string;
  operation: "create" | "update" | "void";
  payload: TPayload;
  createdAt: string;
  status: OutboxStatus;
  attempts: number;
  lastError?: string;
}

export interface LocalOutbox {
  listPending(limit: number): Promise<OutboxOperation[]>;
  markSynced(operationId: string, serverVersion: number): Promise<void>;
  markFailed(operationId: string, message: string): Promise<void>;
  incrementAttempt(operationId: string): Promise<void>;
}

export interface SyncTransport {
  send(operation: OutboxOperation): Promise<{ accepted: true; serverVersion: number }>;
}
