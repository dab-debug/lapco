import { SyncRejectedError } from "./contracts.js";
import type {
  LocalOutbox,
  SyncEvent,
  SyncTransport,
} from "./contracts.js";

export interface SyncRunResult {
  synced: number;
  /** Permanent failures: the queue is blocked until someone recovers the event. */
  failed: number;
  /** Transient failures: the event stays queued and is retried after a delay. */
  retrying: number;
}

/**
 * Sequential sync preserves event ordering on one device.
 * Local retry metadata is never sent to the server.
 *
 * Failure handling (the server is idempotent, so retrying is always safe):
 * - SyncRejectedError with retryable=false -> markFailed (needs attention).
 * - SyncRejectedError with retryable=true, or any other error (offline,
 *   timeout, 5xx, lost response) -> markRetryable.
 * - After maxAttempts tries a transient error becomes a permanent failure.
 */
export async function syncPending(
  outbox: LocalOutbox,
  transport: SyncTransport,
  batchSize = 50,
  maxAttempts = 10
): Promise<SyncRunResult> {
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new Error("Batch size must be a positive integer");
  }
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new Error("Max attempts must be a positive integer");
  }

  const pending = await outbox.listPending(batchSize);
  const result: SyncRunResult = { synced: 0, failed: 0, retrying: 0 };

  for (const operation of pending) {
    await outbox.incrementAttempt(operation.id);

    const event: SyncEvent = {
      id: operation.id,
      deviceId: operation.deviceId,
      sequenceNumber: operation.sequenceNumber,
      idempotencyKey: operation.idempotencyKey,
      entityType: operation.entityType,
      entityId: operation.entityId,
      operation: operation.operation,
      payload: operation.payload,
      createdAt: operation.createdAt,
      expectedRevision: operation.expectedRevision,
    };

    try {
      const response = await transport.send(event);

      await outbox.markSynced(
        operation.id,
        response.serverRevision
      );

      result.synced += 1;
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "Unknown sync error";

      const permanent =
        error instanceof SyncRejectedError && !error.retryable;
      const exhausted = operation.attempts + 1 >= maxAttempts;

      if (permanent || exhausted) {
        await outbox.markFailed(operation.id, message);
        result.failed += 1;
      } else {
        await outbox.markRetryable(operation.id, message);
        result.retrying += 1;
      }

      // Stop to preserve the order of dependent events.
      break;
    }
  }

  return result;
}

/**
 * The outbox may release one event at a time (SqliteOutbox does, to keep strict
 * ordering), so a single syncPending call can move only one event. This keeps
 * going until the queue is empty, blocked, or waiting out a retry delay.
 */
export async function drainOutbox(
  outbox: LocalOutbox,
  transport: SyncTransport,
  maxRounds = 200
): Promise<SyncRunResult> {
  const total: SyncRunResult = { synced: 0, failed: 0, retrying: 0 };

  for (let round = 0; round < maxRounds; round += 1) {
    const result = await syncPending(outbox, transport);
    total.synced += result.synced;
    total.failed += result.failed;
    total.retrying += result.retrying;

    if (result.synced === 0 || result.failed > 0 || result.retrying > 0) break;
  }

  return total;
}
