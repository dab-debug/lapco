import test from "node:test";
import assert from "node:assert/strict";

import { syncPending } from "./sync-engine.js";
import type {
  LocalOutbox,
  OutboxOperation,
  SyncEvent,
  SyncTransport,
} from "./contracts.js";

function makeEvent(
  id: string,
  sequenceNumber: number
): OutboxOperation {
  return {
    id,
    deviceId: "device-001",
    sequenceNumber,
    idempotencyKey: `key-${id}`,
    entityType: "invoice",
    entityId: `invoice-${id}`,
    operation: "create",
    payload: { total: 50000 },
    createdAt: "2026-12-02T08:00:00.000Z",
    expectedRevision: 0,
    status: "pending",
    attempts: 0,
  };
}

function makeOutbox(events: OutboxOperation[]) {
  const calls: string[] = [];

  const outbox: LocalOutbox = {
    async listPending(limit) {
      calls.push("listPending");
      return events.slice(0, limit);
    },

    async markSynced(id, revision) {
      calls.push(`synced:${id}:${revision}`);
    },

    async markFailed(id, message) {
      calls.push(`failed:${id}:${message}`);
    },

    async incrementAttempt(id) {
      calls.push(`attempt:${id}`);
    },
  };

  return { outbox, calls };
}

test("sends only the agreed SyncEvent fields", async () => {
  const operation = makeEvent("event-1", 1);
  const { outbox } = makeOutbox([operation]);
  const sent: SyncEvent[] = [];

  const transport: SyncTransport = {
    async send(event) {
      sent.push(event);
      return { accepted: true, serverRevision: 1 };
    },
  };

  const result = await syncPending(outbox, transport);

  assert.deepEqual(result, { synced: 1, failed: 0 });
  assert.deepEqual(sent[0], {
    id: "event-1",
    deviceId: "device-001",
    sequenceNumber: 1,
    idempotencyKey: "key-event-1",
    entityType: "invoice",
    entityId: "invoice-event-1",
    operation: "create",
    payload: { total: 50000 },
    createdAt: "2026-12-02T08:00:00.000Z",
    expectedRevision: 0,
  });
  assert.equal("status" in sent[0], false);
  assert.equal("attempts" in sent[0], false);
});

test("sends pending events sequentially in queue order", async () => {
  const events = [
    makeEvent("event-1", 1),
    makeEvent("event-2", 2),
  ];

  const { outbox, calls } = makeOutbox(events);

  const transport: SyncTransport = {
    async send(event) {
      calls.push(`send:${event.id}`);
      return {
        accepted: true,
        serverRevision: event.sequenceNumber,
      };
    },
  };

  const result = await syncPending(outbox, transport);

  assert.deepEqual(result, { synced: 2, failed: 0 });
  assert.deepEqual(
    calls.filter((call) => call.startsWith("send:")),
    ["send:event-1", "send:event-2"]
  );
});

test("stops after a failed event", async () => {
  const events = [
    makeEvent("event-1", 1),
    makeEvent("event-2", 2),
  ];

  const { outbox, calls } = makeOutbox(events);

  const transport: SyncTransport = {
    async send(event) {
      calls.push(`send:${event.id}`);
      throw new Error("Server rejected event");
    },
  };

  const result = await syncPending(outbox, transport);

  assert.deepEqual(result, { synced: 0, failed: 1 });
  assert.deepEqual(
    calls.filter((call) => call.startsWith("send:")),
    ["send:event-1"]
  );
  assert.ok(
    calls.includes("failed:event-1:Server rejected event")
  );
  assert.equal(calls.includes("attempt:event-2"), false);
});

test("rejects invalid batch sizes", async () => {
  const { outbox, calls } = makeOutbox([]);

  const transport: SyncTransport = {
    async send() {
      throw new Error("Transport should not be called");
    },
  };

  await assert.rejects(
    syncPending(outbox, transport, 0),
    /positive integer/
  );

  await assert.rejects(
    syncPending(outbox, transport, -1),
    /positive integer/
  );

  await assert.rejects(
    syncPending(outbox, transport, 1.5),
    /positive integer/
  );

  assert.equal(calls.includes("listPending"), false);
});
