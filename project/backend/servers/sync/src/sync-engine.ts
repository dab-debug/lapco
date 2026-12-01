import type { LocalOutbox, SyncTransport } from "./contracts.js";

/** Sequential sync avoids reordering dependent ledger operations on one device. */
export async function syncPending(outbox: LocalOutbox, transport: SyncTransport, batchSize = 50) {
  const pending = await outbox.listPending(batchSize);
  const result = { synced: 0, failed: 0 };
  for (const operation of pending) {
    await outbox.incrementAttempt(operation.id);
    try {
      const response = await transport.send(operation);
      await outbox.markSynced(operation.id, response.serverVersion);
      result.synced += 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown sync error";
      await outbox.markFailed(operation.id, message);
      result.failed += 1;
      // Preserve order: later ledger operations may depend on this one.
      break;
    }
  }
  return result;
}
