import { getDatabase } from "./index";
import type {
  LocalOutbox,
  OutboxOperation,
  SyncOperation,
} from "../../../../packages/sync/src/contracts.js";

const LEASE_DURATION_MS = 2 * 60 * 1000;
const BASE_RETRY_MS = 1_000;
const MAX_RETRY_MS = 15 * 60 * 1000;

type DatabaseStatus = "pending" | "syncing" | "synced" | "failed";

interface OutboxRow {
  id: string;
  device_id: string;
  sequence_number: number;
  idempotency_key: string;
  entity_type: string;
  entity_id: string;
  operation: SyncOperation;
  payload: string;
  created_at: string;
  expected_revision: number;
  status: DatabaseStatus;
  attempts: number;
  last_error: string | null;
  next_attempt_at: string | null;
  lease_expires_at: string | null;
}

interface AttemptRow {
  attempts: number;
}

function retryDelayMs(id: string, attempts: number): number {
  const exponent = Math.min(Math.max(attempts - 1, 0), 10);
  const base = Math.min(BASE_RETRY_MS * 2 ** exponent, MAX_RETRY_MS);

  // Stable jitter keeps retry timing reproducible in tests.
  let hash = 2166136261;
  for (let index = 0; index < id.length; index++) {
    hash = Math.imul(hash ^ id.charCodeAt(index), 16777619);
  }

  const jitterPermille = 800 + ((hash >>> 0) % 401);
  return Math.min(MAX_RETRY_MS, Math.round(base * jitterPermille / 1000));
}

export class SqliteOutbox implements LocalOutbox {
  private readonly leaseTokens = new Map<string, string>();

  constructor(private readonly deviceId: string) {
    if (!deviceId.trim()) {
      throw new Error("A stable device ID is required for the sync outbox.");
    }
  }

  private async getQueueHead(): Promise<OutboxRow | null> {
    const db = await getDatabase();

    return db.getFirstAsync<OutboxRow>(
      `SELECT *
       FROM sync_outbox
       WHERE device_id = ? AND status <> 'synced'
       ORDER BY sequence_number ASC
       LIMIT 1`,
      this.deviceId
    );
  }

  async listPending(limit: number): Promise<OutboxOperation[]> {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new Error("Outbox limit must be a positive safe integer.");
    }

    const db = await getDatabase();
    const now = new Date().toISOString();
    let row = await this.getQueueHead();

    if (!row) return [];

    // Recover an abandoned claim after its lease expires.
    if (row.status === "syncing") {
      if (row.lease_expires_at && row.lease_expires_at > now) {
        return [];
      }

      await db.runAsync(
        `UPDATE sync_outbox
         SET status = 'pending', lease_expires_at = NULL
         WHERE id = ?
           AND device_id = ?
           AND status = 'syncing'
           AND (lease_expires_at IS NULL OR lease_expires_at <= ?)`,
        row.id,
        this.deviceId,
        now
      );

      row = await this.getQueueHead();
    }

    // A failed event blocks later events until explicitly recovered.
    if (!row || row.status !== "pending") return [];

    // Do not let later events overtake a delayed retry.
    if (row.next_attempt_at && row.next_attempt_at > now) {
      return [];
    }

    const operation: OutboxOperation = {
      id: row.id,
      deviceId: row.device_id,
      sequenceNumber: row.sequence_number,
      idempotencyKey: row.idempotency_key,
      entityType: row.entity_type,
      entityId: row.entity_id,
      operation: row.operation,
      payload: JSON.parse(row.payload) as unknown,
      createdAt: row.created_at,
      expectedRevision: row.expected_revision,
      status: row.next_attempt_at ? "retryable" : "pending",
      attempts: row.attempts,
      ...(row.last_error !== null ? { lastError: row.last_error } : {}),
    };

    // Deliberately return one event: preserve strict per-device ordering.
    return [operation];
  }

  async incrementAttempt(operationId: string): Promise<void> {
    const db = await getDatabase();
    const now = new Date();
    const nowIso = now.toISOString();
    const leaseToken = new Date(
      now.getTime() + LEASE_DURATION_MS
    ).toISOString();

    const result = await db.runAsync(
      `UPDATE sync_outbox
       SET status = 'syncing',
           attempts = attempts + 1,
           next_attempt_at = NULL,
           lease_expires_at = ?,
           last_error = NULL
       WHERE id = ?
         AND device_id = ?
         AND status = 'pending'
         AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
         AND NOT EXISTS (
           SELECT 1
           FROM sync_outbox AS earlier
           WHERE earlier.device_id = sync_outbox.device_id
             AND earlier.sequence_number < sync_outbox.sequence_number
             AND earlier.status <> 'synced'
         )`,
      leaseToken,
      operationId,
      this.deviceId,
      nowIso
    );

    if (result.changes !== 1) {
      throw new Error(
        `Outbox event ${operationId} is no longer eligible to be claimed.`
      );
    }

    // The lease token prevents an expired worker from changing a newer claim.
    this.leaseTokens.set(operationId, leaseToken);
  }

  private requireLease(operationId: string): string {
    const token = this.leaseTokens.get(operationId);
    if (!token) {
      throw new Error(`No active local lease for outbox event ${operationId}.`);
    }
    return token;
  }

  async markSynced(
    operationId: string,
    serverRevision: number
  ): Promise<void> {
    if (!Number.isSafeInteger(serverRevision) || serverRevision < 0) {
      throw new Error("Server revision must be a non-negative safe integer.");
    }

    const token = this.requireLease(operationId);
    const db = await getDatabase();

    const result = await db.runAsync(
      `UPDATE sync_outbox
       SET status = 'synced',
           server_revision = ?,
           next_attempt_at = NULL,
           lease_expires_at = NULL,
           last_error = NULL
       WHERE id = ?
         AND device_id = ?
         AND status = 'syncing'
         AND lease_expires_at = ?`,
      serverRevision,
      operationId,
      this.deviceId,
      token
    );

    if (result.changes !== 1) {
      throw new Error(`Could not confirm sync for event ${operationId}.`);
    }

    this.leaseTokens.delete(operationId);
  }

  async markRetryable(
    operationId: string,
    message: string
  ): Promise<void> {
    const token = this.requireLease(operationId);
    const db = await getDatabase();

    const row = await db.getFirstAsync<AttemptRow>(
      `SELECT attempts
       FROM sync_outbox
       WHERE id = ?
         AND device_id = ?
         AND status = 'syncing'
         AND lease_expires_at = ?`,
      operationId,
      this.deviceId,
      token
    );

    if (!row) {
      throw new Error(`Could not schedule retry for event ${operationId}.`);
    }

    const nextAttemptAt = new Date(
      Date.now() + retryDelayMs(operationId, row.attempts)
    ).toISOString();

    const result = await db.runAsync(
      `UPDATE sync_outbox
       SET status = 'pending',
           next_attempt_at = ?,
           lease_expires_at = NULL,
           last_error = ?
       WHERE id = ?
         AND device_id = ?
         AND status = 'syncing'
         AND lease_expires_at = ?`,
      nextAttemptAt,
      message,
      operationId,
      this.deviceId,
      token
    );

    if (result.changes !== 1) {
      throw new Error(`Could not save retry state for event ${operationId}.`);
    }

    this.leaseTokens.delete(operationId);
  }

  async markFailed(operationId: string, message: string): Promise<void> {
    const token = this.requireLease(operationId);
    const db = await getDatabase();

    const result = await db.runAsync(
      `UPDATE sync_outbox
       SET status = 'failed',
           next_attempt_at = NULL,
           lease_expires_at = NULL,
           last_error = ?
       WHERE id = ?
         AND device_id = ?
         AND status = 'syncing'
         AND lease_expires_at = ?`,
      message,
      operationId,
      this.deviceId,
      token
    );

    if (result.changes !== 1) {
      throw new Error(`Could not mark event ${operationId} as failed.`);
    }

    this.leaseTokens.delete(operationId);
  }
}
