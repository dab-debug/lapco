// Connects the API function to a real HTTP server (node:http). Reads the body with a hard size
// cap, so a huge upload cannot exhaust memory. Behind a reverse proxy (needed for HTTPS), set
// trustProxy so login throttling sees the real client address instead of the proxy's.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { HttpRequest, HttpResponse } from "./app.js";

export interface ListenerOptions {
  port: number;
  host: string;
  /** Default 1 MiB. */
  maxBodyBytes?: number;
  trustProxy?: boolean;
}

export interface RunningServer {
  url: string;
  port: number;
  close(): Promise<void>;
}

const SECURITY = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" };

function send(res: ServerResponse, r: HttpResponse): void {
  res.writeHead(r.status, r.headers);
  res.end(r.body);
}

function clientIp(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const forwarded = req.headers["x-forwarded-for"];
    const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(",")[0]?.trim();
    if (first) return first;
  }
  return req.socket.remoteAddress ?? "unknown";
}

export function startServer(handle: (r: HttpRequest) => Promise<HttpResponse>, options: ListenerOptions): Promise<RunningServer> {
  const maxBody = options.maxBodyBytes ?? 1024 * 1024;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooBig = false;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBody) { tooBig = true; chunks.length = 0; } // keep draining, but stop storing
      else if (!tooBig) chunks.push(chunk);
    });
    req.on("error", () => { res.destroy(); });
    req.on("end", () => {
      if (tooBig) {
        send(res, { status: 413, headers: SECURITY, body: JSON.stringify({ error: { code: "payload_too_large", message: "That request is too large" } }) });
        return;
      }
      const headers: Record<string, string | undefined> = {};
      for (const [k, v] of Object.entries(req.headers)) headers[k] = Array.isArray(v) ? v.join(", ") : v;
      handle({ method: req.method ?? "GET", path: req.url ?? "/", headers, body: Buffer.concat(chunks).toString("utf8"), ip: clientIp(req, options.trustProxy ?? false) })
        .then((r) => send(res, r))
        .catch(() => send(res, { status: 500, headers: SECURITY, body: JSON.stringify({ error: { code: "server_error", message: "Something went wrong on the server" } }) }));
    });
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => {
      const port = (server.address() as AddressInfo).port;
      resolve({
        port,
        url: `http://${options.host}:${port}`,
        close: () => new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); }),
      });
    });
  });
}
