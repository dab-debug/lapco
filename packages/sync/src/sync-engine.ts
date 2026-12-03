import type {
  LocalOutbox,
  SyncEvent,
  SyncTransport,
} from "./contracts.js";

/**
 * Sequential sync preserves event ordering on one device.
 * Local retry metadata is never sent to the server.
 */
export async function syncPending(
  outbox: LocalOutbox,
  transport: SyncTransport,
  batchSize = 50
) {
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new Error("Batch size must be a positive integer");
  }

  const pending = await outbox.listPending(batchSize);
  const result = { synced: 0, failed: 0 };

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

      await outbox.markFailed(operation.id, message);
      result.failed += 1;

      // Stop to preserve the order of dependent events.
      break;
    }
  }

  return result;
}
