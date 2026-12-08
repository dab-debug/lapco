// Server side of the sync endpoint, independent of any web framework: wire your route to
// handleSyncRequest and send back `status` and `body` as JSON.
//
// Protocol (matches createHttpTransport):
//   - every processed event answers 200 with the decision in the body (accepted, duplicate, or a
//     business rejection such as forbidden or revision_conflict)
//   - 400 malformed event, 401 not signed in, 500 temporary server trouble (always retryable)
import type { SyncEvent, SyncResult } from "./contracts.js";
import { processSyncEvent, type HandlerMap } from "./sync.js";
import type { Actor, Db, Deps } from "./workflow.js";

export interface SyncHttpContext {
  db: Db;
  deps: Deps;
  /** Turn a bearer token into the signed-in user, or null if the token is unknown or expired. */
  authenticate(token: string): Promise<Actor | null>;
  handlers?: HandlerMap;
}

export interface SyncHttpRequest {
  /** The Authorization header exactly as received. */
  authorization: string | null | undefined;
  /** The parsed JSON body (or whatever the framework produced if it was not JSON). */
  body: unknown;
}

export interface SyncHttpResponse {
  status: number;
  body: SyncResult;
}

const unauthenticated = (): SyncHttpResponse => ({
  status: 401,
  body: { status: "rejected", code: "unauthenticated", message: "Sign in before syncing", retryable: true },
});

export async function handleSyncRequest(ctx: SyncHttpContext, req: SyncHttpRequest): Promise<SyncHttpResponse> {
  const match = typeof req.authorization === "string" ? /^Bearer\s+(\S+)$/i.exec(req.authorization.trim()) : null;
  const token = match?.[1];
  if (token === undefined) return unauthenticated();

  let actor: Actor | null;
  try {
    actor = await ctx.authenticate(token);
  } catch {
    return {
      status: 500,
      body: { status: "rejected", code: "server_error", message: "Could not check the sign-in right now", retryable: true },
    };
  }
  if (actor === null) return unauthenticated();

  const result = ctx.handlers
    ? processSyncEvent(ctx.db, ctx.deps, actor, req.body as SyncEvent, ctx.handlers)
    : processSyncEvent(ctx.db, ctx.deps, actor, req.body as SyncEvent);

  if (result.status === "rejected" && result.code === "invalid_event") return { status: 400, body: result };
  return { status: 200, body: result };
}
