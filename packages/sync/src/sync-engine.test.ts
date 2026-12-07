import test from "node:test";
import assert from "node:assert/strict";

import { drainOutbox, syncPending } from "./sync-engine.js";
import { SyncRejectedError } from "./contracts.js";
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

    async markRetryable(id, message) {
      calls.push(`retry:${id}:${message}`);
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

  assert.deepEqual(result, { synced: 1, failed: 0, retrying: 0 });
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

  assert.deepEqual(result, { synced: 2, failed: 0, retrying: 0 });
  assert.deepEqual(
    calls.filter((call) => call.startsWith("send:")),
    ["send:event-1", "send:event-2"]
  );
});

test("stops after a permanently rejected event", async () => {
  const events = [
    makeEvent("event-1", 1),
    makeEvent("event-2", 2),
  ];

  const { outbox, calls } = makeOutbox(events);

  const transport: SyncTransport = {
    async send(event) {
      calls.push(`send:${event.id}`);
      throw new SyncRejectedError("forbidden", "Server rejected event", false);
    },
  };

  const result = await syncPending(outbox, transport);

  assert.deepEqual(result, { synced: 0, failed: 1, retrying: 0 });
  assert.deepEqual(
    calls.filter((call) => call.startsWith("send:")),
    ["send:event-1"]
  );
  assert.ok(
    calls.includes("failed:event-1:forbidden: Server rejected event")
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

test("a network error is retried later, not marked failed, and later events wait", async () => {
  const { outbox, calls } = makeOutbox([
    makeEvent("event-1", 1),
    makeEvent("event-2", 2),
  ]);

  const transport: SyncTransport = {
    async send(event) {
      calls.push(`send:${event.id}`);
      throw new Error("Network request failed");
    },
  };

  const result = await syncPending(outbox, transport);

  assert.deepEqual(result, { synced: 0, failed: 0, retrying: 1 });
  assert.ok(calls.includes("retry:event-1:Network request failed"));
  assert.equal(calls.some((call) => call.startsWith("failed:")), false);
  assert.equal(calls.includes("send:event-2"), false);
});

test("a retryable server rejection (for example a sequence gap) is retried", async () => {
  const { outbox, calls } = makeOutbox([makeEvent("event-1", 1)]);

  const transport: SyncTransport = {
    async send() {
      throw new SyncRejectedError("sequence_gap", "Earlier events missing", true);
    },
  };

  const result = await syncPending(outbox, transport);

  assert.deepEqual(result, { synced: 0, failed: 0, retrying: 1 });
  assert.ok(calls.some((call) => call.startsWith("retry:event-1:sequence_gap")));
});

test("a transient error becomes a permanent failure once attempts run out", async () => {
  const worn = { ...makeEvent("event-1", 1), attempts: 2 };
  const { outbox, calls } = makeOutbox([worn]);

  const transport: SyncTransport = {
    async send() {
      throw new Error("Network request failed");
    },
  };

  const result = await syncPending(outbox, transport, 50, 3);

  assert.deepEqual(result, { synced: 0, failed: 1, retrying: 0 });
  assert.ok(calls.includes("failed:event-1:Network request failed"));
});

test("rejects invalid max attempts", async () => {
  const { outbox } = makeOutbox([]);
  const transport: SyncTransport = {
    async send() {
      throw new Error("Transport should not be called");
    },
  };

  await assert.rejects(syncPending(outbox, transport, 50, 0), /positive integer/);
});

/** Mimics SqliteOutbox: only the head of the queue is released; a failed head blocks the rest. */
function makeHeadOutbox(queue: OutboxOperation[]) {
  const state = new Map(queue.map((o) => [o.id, "pending"]));
  const attempts = new Map(queue.map((o) => [o.id, 0]));

  const outbox: LocalOutbox = {
    async listPending() {
      const head = queue.find((o) => state.get(o.id) !== "synced");
      if (!head || state.get(head.id) !== "pending") return [];
      return [{ ...head, attempts: attempts.get(head.id) ?? 0 }];
    },
    async incrementAttempt(id) {
      state.set(id, "syncing");
      attempts.set(id, (attempts.get(id) ?? 0) + 1);
    },
    async markSynced(id) { state.set(id, "synced"); },
    async markRetryable(id) { state.set(id, "pending"); },
    async markFailed(id) { state.set(id, "failed"); },
  };

  return { outbox, state };
}

test("drainOutbox moves every event even when the outbox releases one at a time", async () => {
  const { outbox, state } = makeHeadOutbox([
    makeEvent("event-1", 1),
    makeEvent("event-2", 2),
    makeEvent("event-3", 3),
  ]);
  const sent: string[] = [];

  const transport: SyncTransport = {
    async send(event) {
      sent.push(event.id);
      return { accepted: true, serverRevision: 1 };
    },
  };

  assert.deepEqual(await syncPending(outbox, transport), { synced: 1, failed: 0, retrying: 0 });
  const total = await drainOutbox(outbox, transport);

  assert.deepEqual(total, { synced: 2, failed: 0, retrying: 0 });
  assert.deepEqual(sent, ["event-1", "event-2", "event-3"]);
  assert.deepEqual([...state.values()], ["synced", "synced", "synced"]);
});

test("drainOutbox stops at a permanent failure and leaves later events untouched", async () => {
  const { outbox, state } = makeHeadOutbox([
    makeEvent("event-1", 1),
    makeEvent("event-2", 2),
  ]);

  const transport: SyncTransport = {
    async send() {
      throw new SyncRejectedError("forbidden", "No access", false);
    },
  };

  assert.deepEqual(await drainOutbox(outbox, transport), { synced: 0, failed: 1, retrying: 0 });
  assert.deepEqual([...state.values()], ["failed", "pending"]);
});
