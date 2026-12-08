// Phone side of sync: sends one SyncEvent to the server over HTTP.
//
// The sync engine decides what to do from how this transport fails:
//   - success                          -> accepted or duplicate: the event is done
//   - SyncRejectedError(retryable=false) -> permanent: the event is marked failed and the queue waits
//   - SyncRejectedError(retryable=true)  -> retried later (for example "sign in again")
//   - any other Error                  -> transient (offline, timeout, server trouble): retried later
// Retrying is always safe because the server applies each idempotency key once.
import { SyncRejectedError } from "./contracts.js";
import type { SyncEvent, SyncResult, SyncTransport } from "./contracts.js";

/** The small slice of fetch this transport needs, so it works with React Native, Node or a test fake. */
export type FetchLike = (
  url: string,
  init: { method: "POST"; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<{ status: number; text(): Promise<string> }>;

export interface HttpTransportOptions {
  /** For example "https://api.example.com". A trailing slash is fine. */
  baseUrl: string;
  /** Defaults to "/sync/events". */
  path?: string;
  /** The signed-in user's token, or null when signed out. Called for every send. */
  getAuthToken: () => Promise<string | null>;
  /** Defaults to the global fetch. */
  fetchImpl?: FetchLike;
  /** Defaults to 15 seconds. */
  timeoutMs?: number;
}

const DEFAULT_PATH = "/sync/events";
const DEFAULT_TIMEOUT_MS = 15_000;
const TRANSIENT_STATUSES: ReadonlySet<number> = new Set([408, 425, 429]);

/** Only the agreed event fields go over the wire; local retry data never does. */
function wireEvent(e: SyncEvent): SyncEvent {
  return {
    id: e.id,
    deviceId: e.deviceId,
    sequenceNumber: e.sequenceNumber,
    idempotencyKey: e.idempotencyKey,
    entityType: e.entityType,
    entityId: e.entityId,
    operation: e.operation,
    payload: e.payload,
    createdAt: e.createdAt,
    expectedRevision: e.expectedRevision,
  };
}

/** Strict parse of the server's decision. Anything else is not trusted as a decision. */
export function parseSyncResult(text: string): SyncResult | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const r = value as Record<string, unknown>;
  if (r["status"] === "accepted" || r["status"] === "duplicate") {
    const rev = r["serverRevision"];
    return typeof rev === "number" && Number.isSafeInteger(rev) && rev >= 0
      ? { status: r["status"], serverRevision: rev }
      : null;
  }
  if (r["status"] === "rejected") {
    return typeof r["code"] === "string" && typeof r["message"] === "string" && typeof r["retryable"] === "boolean"
      ? { status: "rejected", code: r["code"], message: r["message"], retryable: r["retryable"] }
      : null;
  }
  return null;
}

export function createHttpTransport(options: HttpTransportOptions): SyncTransport {
  const baseUrl = options.baseUrl.trim().replace(/\/+$/, "");
  if (baseUrl === "") throw new Error("baseUrl is required");
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error("timeoutMs must be a positive number");
  const url = baseUrl + (options.path ?? DEFAULT_PATH);
  const fetchImpl = options.fetchImpl ?? (globalThis as { fetch?: FetchLike }).fetch;
  if (!fetchImpl) throw new Error("No fetch available; pass fetchImpl");
  const doFetch: FetchLike = fetchImpl;

  return {
    async send(event) {
      let token: string | null;
      try {
        token = await options.getAuthToken();
      } catch {
        throw new Error("Could not read the sign-in token");
      }
      if (token === null || token.trim() === "") {
        throw new SyncRejectedError("unauthenticated", "Sign in before syncing", true);
      }
      const redact = (m: string): string => m.split(token as string).join("[token]");

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let status: number;
      let text: string;
      try {
        const response = await doFetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify(wireEvent(event)),
          signal: controller.signal,
        });
        status = response.status;
        text = await response.text();
      } catch (e) {
        if (controller.signal.aborted) throw new Error(`Sync request timed out after ${timeoutMs} ms`);
        throw new Error(redact(`Network request failed: ${e instanceof Error ? e.message : String(e)}`));
      } finally {
        clearTimeout(timer);
      }

      // The server's own decision wins, whatever the HTTP status.
      const decision = parseSyncResult(text);
      if (decision !== null) {
        if (decision.status === "rejected") throw new SyncRejectedError(decision.code, decision.message, decision.retryable);
        return { accepted: true, serverRevision: decision.serverRevision };
      }

      // No usable decision: judge by status.
      if (status >= 200 && status < 300) throw new Error("The server replied with something that is not a sync result");
      if (status === 401) throw new SyncRejectedError("unauthenticated", "Sign in again", true);
      if (status >= 500 || TRANSIENT_STATUSES.has(status)) throw new Error(`Server unavailable (HTTP ${status})`);
      throw new SyncRejectedError(`http_${status}`, `The server refused the request (HTTP ${status})`, false);
    },
  };
}
