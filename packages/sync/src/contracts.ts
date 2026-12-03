export type SyncOperation = "create" | "update" | "void";

export interface SyncEvent<TPayload = unknown> {
  id: string;
  deviceId: string;
  sequenceNumber: number;
  idempotencyKey: string;
  entityType: string;
  entityId: string;
  operation: SyncOperation;
  payload: TPayload;
  createdAt: string;
  expectedRevision: number;
}

export type OutboxStatus =
  | "pending"
  | "syncing"
  | "synced"
  | "failed";

/**
 * Local delivery metadata.
 * These fields are not part of the server event payload.
 */
export interface OutboxOperation<TPayload = unknown>
  extends SyncEvent<TPayload> {
  status: OutboxStatus;
  attempts: number;
  lastError?: string;
}

export interface LocalOutbox {
  listPending(limit: number): Promise<OutboxOperation[]>;

  markSynced(
    operationId: string,
    serverRevision: number
  ): Promise<void>;

  markFailed(
    operationId: string,
    message: string
  ): Promise<void>;

  incrementAttempt(operationId: string): Promise<void>;
}

export interface SyncTransport {
  send(
    event: SyncEvent
  ): Promise<{
    accepted: true;
    serverRevision: number;
  }>;
}
