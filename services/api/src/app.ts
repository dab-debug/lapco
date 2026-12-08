// The Lapco HTTP API as a plain function: HttpRequest in, HttpResponse out. No framework, so it
// is easy to test and to put behind any server. http-listener.ts connects it to node:http.
//
//   GET  /health
//   POST /auth/login            { username, password, deviceId? } -> { token, expiresAt, user }
//   POST /auth/logout           (signed in)
//   GET  /auth/me               (signed in)
//   POST /auth/change-password  { oldPassword, newPassword }       (signed in)
//   GET  /admin/accounts                                            (owner)
//   POST /admin/accounts        { username, displayName, role, password }
//   POST /admin/accounts/:id/{disable,enable,role,reset-password,revoke-sessions}
//   POST /sync/events           one SyncEvent -> the server's decision (see sync-http-handler.ts)
import { AuthError, type AuthActor, type AuthErrorCode, type AuthService } from "@biz/auth";
import { handleSyncRequest, type Deps, type Db } from "@biz/sync/server";

export interface AppContext {
  db: Db;
  deps: Deps;
  auth: AuthService;
  /** Receives one line per request: method, path, status, duration. Never bodies, headers or tokens. */
  logger?: (line: string) => void;
  /** Default 1 MiB. */
  maxBodyBytes?: number;
  /** Login attempts allowed per address per window. Default 20 per minute. */
  loginRateLimit?: { max: number; windowMs: number };
}

export interface HttpRequest {
  method: string;
  /** Path and optional query string. */
  path: string;
  /** Header names in lower case. */
  headers: Record<string, string | undefined>;
  body: string;
  /** The caller's address, used only for login throttling. */
  ip: string;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

class BadRequest extends Error {}

const STATUS_FOR: Record<AuthErrorCode, number> = {
  invalid_credentials: 401, account_disabled: 403, locked: 429, forbidden: 403,
  weak_password: 422, invalid_input: 400, not_found: 404, conflict: 409, last_owner: 409,
};

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : (() => { throw new BadRequest("A JSON object body is required"); })());
const reqStr = (o: Obj, k: string): string => (typeof o[k] === "string" && (o[k] as string).trim() !== "" ? (o[k] as string) : (() => { throw new BadRequest(`${k} is required`); })());
const optStr = (o: Obj, k: string): string | undefined => {
  const v = o[k];
  if (v === undefined || v === null) return undefined;
  return typeof v === "string" ? v : (() => { throw new BadRequest(`${k} must be text`); })();
};

const reply = (status: number, data: unknown, headers: Record<string, string> = {}): HttpResponse =>
  ({ status, headers, body: JSON.stringify(data) });
const failure = (status: number, code: string, message: string, headers: Record<string, string> = {}): HttpResponse =>
  reply(status, { error: { code, message } }, headers);

interface Call { req: HttpRequest; params: string[]; body: unknown; actor: AuthActor | null; token: string | null }
interface Route {
  method: string;
  pattern: string;
  needsAuth: boolean;
  /** Pass an unparseable body through as text instead of answering 400 (the sync route reports it itself). */
  lenientBody?: boolean;
  handler: (c: Call) => Promise<HttpResponse> | HttpResponse;
}

export function createApp(ctx: AppContext): (req: HttpRequest) => Promise<HttpResponse> {
  const { auth, db, deps } = ctx;
  const maxBody = ctx.maxBodyBytes ?? 1024 * 1024;
  const limit = ctx.loginRateLimit ?? { max: 20, windowMs: 60_000 };
  const attempts = new Map<string, { count: number; resetAt: number }>();

  /** Counts every login attempt per address; returns seconds to wait if the address is over the limit. */
  function throttle(ip: string): number | null {
    const now = Date.parse(deps.now());
    for (const [key, w] of attempts) if (w.resetAt <= now) attempts.delete(key);
    const w = attempts.get(ip) ?? { count: 0, resetAt: now + limit.windowMs };
    w.count += 1;
    attempts.set(ip, w);
    return w.count > limit.max ? Math.max(1, Math.ceil((w.resetAt - now) / 1000)) : null;
  }

  const authenticate = async (token: string) => auth.authenticate(token);

  const routes: Route[] = [
    { method: "GET", pattern: "/health", needsAuth: false, handler: () => reply(200, { ok: true }) },

    {
      method: "POST", pattern: "/auth/login", needsAuth: false,
      async handler(c) {
        const wait = throttle(c.req.ip);
        if (wait !== null) return failure(429, "rate_limited", "Too many attempts. Try again soon.", { "retry-after": String(wait) });
        const b = obj(c.body);
        const deviceId = optStr(b, "deviceId");
        const s = await auth.signIn({ username: reqStr(b, "username"), password: reqStr(b, "password"), ...(deviceId !== undefined ? { deviceId } : {}) });
        return reply(200, { token: s.token, expiresAt: s.expiresAt, user: s.actor });
      },
    },
    { method: "POST", pattern: "/auth/logout", needsAuth: true, handler: (c) => reply(200, { signedOut: auth.signOut(c.token) }) },
    { method: "GET", pattern: "/auth/me", needsAuth: true, handler: (c) => reply(200, { user: c.actor }) },
    {
      method: "POST", pattern: "/auth/change-password", needsAuth: true,
      async handler(c) {
        const b = obj(c.body);
        await auth.changePassword(c.actor as AuthActor, reqStr(b, "oldPassword"), reqStr(b, "newPassword"));
        return reply(200, { ok: true });
      },
    },

    { method: "GET", pattern: "/admin/accounts", needsAuth: true, handler: (c) => reply(200, { accounts: auth.listAccounts(c.actor as AuthActor) }) },
    {
      method: "POST", pattern: "/admin/accounts", needsAuth: true,
      async handler(c) {
        const b = obj(c.body);
        const created = await auth.createAccount(c.actor as AuthActor, {
          username: reqStr(b, "username"), displayName: reqStr(b, "displayName"),
          role: reqStr(b, "role") as never, password: reqStr(b, "password"),
        });
        return reply(201, created);
      },
    },
    {
      method: "POST", pattern: "/admin/accounts/:id/disable", needsAuth: true,
      async handler(c) { await auth.disableAccount(c.actor as AuthActor, c.params[0] as string, reqStr(obj(c.body), "reason")); return reply(200, { ok: true }); },
    },
    {
      method: "POST", pattern: "/admin/accounts/:id/enable", needsAuth: true,
      async handler(c) { await auth.enableAccount(c.actor as AuthActor, c.params[0] as string); return reply(200, { ok: true }); },
    },
    {
      method: "POST", pattern: "/admin/accounts/:id/role", needsAuth: true,
      async handler(c) { await auth.changeRole(c.actor as AuthActor, c.params[0] as string, reqStr(obj(c.body), "role") as never); return reply(200, { ok: true }); },
    },
    {
      method: "POST", pattern: "/admin/accounts/:id/reset-password", needsAuth: true,
      async handler(c) { await auth.resetPassword(c.actor as AuthActor, c.params[0] as string, reqStr(obj(c.body), "password")); return reply(200, { ok: true }); },
    },
    {
      method: "POST", pattern: "/admin/accounts/:id/revoke-sessions", needsAuth: true,
      async handler(c) { return reply(200, { revoked: await auth.revokeSessions(c.actor as AuthActor, c.params[0] as string, reqStr(obj(c.body), "reason")) }); },
    },

    {
      method: "POST", pattern: "/sync/events", needsAuth: false, lenientBody: true,
      async handler(c) {
        const r = await handleSyncRequest({ db, deps, authenticate }, { authorization: c.req.headers["authorization"], body: c.body });
        return reply(r.status, r.body);
      },
    },
  ];

  const segments = (p: string): string[] => p.split("/").filter((s) => s !== "");
  function match(pattern: string, parts: string[]): string[] | null {
    const pat = segments(pattern);
    if (pat.length !== parts.length) return null;
    const params: string[] = [];
    for (let i = 0; i < pat.length; i += 1) {
      const p = pat[i] as string;
      const v = parts[i] as string;
      if (p.startsWith(":")) params.push(decodeURIComponent(v));
      else if (p !== v) return null;
    }
    return params;
  }

  async function route(req: HttpRequest, path: string): Promise<HttpResponse> {
    if (Buffer.byteLength(req.body) > maxBody) return failure(413, "payload_too_large", "That request is too large");

    const parts = segments(path);
    const hits = routes.map((r) => ({ r, params: match(r.pattern, parts) })).filter((h): h is { r: Route; params: string[] } => h.params !== null);
    if (hits.length === 0) return failure(404, "not_found", "No such route");
    const hit = hits.find((h) => h.r.method === req.method);
    if (!hit) return failure(405, "method_not_allowed", "That method is not allowed here", { allow: hits.map((h) => h.r.method).join(", ") });

    let actor: AuthActor | null = null;
    let token: string | null = null;
    if (hit.r.needsAuth) {
      const m = /^Bearer\s+(\S+)$/i.exec((req.headers["authorization"] ?? "").trim());
      token = m?.[1] ?? null;
      actor = token === null ? null : auth.authenticate(token);
      if (actor === null) return failure(401, "unauthenticated", "Sign in first", { "www-authenticate": "Bearer" });
    }

    let body: unknown;
    if (req.body !== "") {
      if (!(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
        return failure(415, "unsupported_media_type", "Send application/json");
      }
      try {
        body = JSON.parse(req.body);
      } catch {
        if (!hit.r.lenientBody) return failure(400, "invalid_json", "The body is not valid JSON");
        body = req.body;
      }
    }

    try {
      return await hit.r.handler({ req, params: hit.params, body, actor, token });
    } catch (e) {
      if (e instanceof AuthError) {
        const extra = e.code === "locked" && e.retryAfterMs !== null ? { "retry-after": String(Math.max(1, Math.ceil(e.retryAfterMs / 1000))) } : {};
        return failure(STATUS_FOR[e.code], e.code, e.message, extra);
      }
      if (e instanceof BadRequest) return failure(400, "invalid_input", e.message);
      throw e;
    }
  }

  return async function handle(req) {
    const started = Date.now();
    const path = req.path.split("?")[0] ?? "/";
    let res: HttpResponse;
    try {
      res = await route(req, path);
    } catch (e) {
      ctx.logger?.(`error ${req.method} ${path}: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`);
      res = failure(500, "server_error", "Something went wrong on the server");
    }
    res = {
      ...res,
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", ...res.headers },
    };
    ctx.logger?.(`${req.method} ${path} ${res.status} ${Date.now() - started}ms`);
    return res;
  };
}
