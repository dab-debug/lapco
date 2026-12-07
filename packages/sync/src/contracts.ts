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
  | "retryable" // pending, but waiting out a backoff delay (SqliteOutbox reports this)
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

  /** Transient problem (offline, timeout, server busy): keep the event and retry later. */
  markRetryable(
    operationId: string,
    message: string
  ): Promise<void>;

  /** Permanent problem: the event stays visible and blocks later events until recovered. */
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

/** What the server says about one event (see processSyncEvent). */
export type SyncResult =
  | { status: "accepted"; serverRevision: number }
  | { status: "duplicate"; serverRevision: number }
  | { status: "rejected"; code: string; message: string; retryable: boolean };

/**
 * Thrown by a SyncTransport when the server rejects an event.
 * Anything else a transport throws (offline, timeout, 5xx) is treated as transient.
 */
export class SyncRejectedError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable: boolean) {
    super(`${code}: ${message}`);
    this.name = "SyncRejectedError";
    this.code = code;
    this.retryable = retryable;
  }
}
