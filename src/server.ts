/**
 * The HTTP front of a self-hosted NAL NET hub.
 *
 * Almost everything goes to the one `Hub`. Two things do not: result files,
 * which stream between the caller and the disk so the hub never holds
 * megabytes in memory, and CORS preflights.
 *
 * A client or worker built for the NAL NET hub reaches this one by changing
 * its base URL, including the `/v1/net` prefix, which is accepted here and
 * stripped.
 *
 *     node src/server.ts            # PORT, DATA_DIR, ... from the environment (see config.ts)
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { newAdminToken } from "./auth.ts";
import { type Config, loadConfig } from "./config.ts";
import { Hub, MAX_PARAMS_BYTES, MAX_RESULT_TEXT_BYTES, SWEEP_EVERY_MS, json } from "./hub.ts";
import { FileStore, TooLarge, openSql } from "./store.ts";

const PREFIX = "/v1/net";
/** The largest JSON body any route takes (a completed text result plus its metadata). */
const MAX_JSON_BODY = Math.max(MAX_PARAMS_BYTES, MAX_RESULT_TEXT_BYTES) + 200_000;

const CORS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, PUT, PATCH, OPTIONS",
  "access-control-allow-headers": "authorization, content-type",
  "access-control-expose-headers":
    "retry-after, x-ratelimit-limit-requests, x-ratelimit-remaining-requests, x-ratelimit-reset-requests",
};

export interface RunningHub {
  hub: Hub;
  server: Server;
  config: Config;
  /** The origin the server listens on, e.g. http://127.0.0.1:8787. */
  url: string;
  close(): Promise<void>;
}

/**
 * The admin token: the configured one, or one generated on first start and
 * kept in `<dataDir>/admin-token` (mode 600) so a restart keeps it.
 */
export function resolveAdminToken(config: Config): { token: string; generatedAt: string | null } {
  if (config.adminToken) return { token: config.adminToken, generatedAt: null };
  const path = join(config.dataDir, "admin-token");
  if (existsSync(path)) return { token: readFileSync(path, "utf8").trim(), generatedAt: null };
  const token = newAdminToken();
  writeFileSync(path, `${token}\n`, { mode: 0o600 });
  return { token, generatedAt: path };
}

function clientIp(req: IncomingMessage, config: Config): string | null {
  if (config.clientIpHeader) {
    const raw = req.headers[config.clientIpHeader];
    const value = (Array.isArray(raw) ? raw[0] : raw) || "";
    // x-forwarded-for is a list and its first entry is the client. That is only
    // true behind a proxy that overwrites the header, which is why it is opt-in.
    const first = value.split(",")[0].trim();
    if (first) return first;
  }
  return req.socket.remoteAddress ?? null;
}

function originOf(req: IncomingMessage, config: Config): string {
  if (config.publicUrl) return config.publicUrl;
  const host = req.headers.host || `127.0.0.1:${config.port}`;
  return `http://${host}`;
}

async function readCapped(req: IncomingMessage, max: number): Promise<Buffer | null> {
  const declared = Number.parseInt(req.headers["content-length"] || "", 10);
  if (Number.isFinite(declared) && declared > max) return null;
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += (chunk as Buffer).length;
    if (total > max) return null;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

async function send(res: ServerResponse, response: Response): Promise<void> {
  const headers: Record<string, string> = { ...CORS };
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  res.writeHead(response.status, headers);
  if (response.body) await pipeline(Readable.fromWeb(response.body as import("node:stream/web").ReadableStream), res);
  else res.end();
}

/** `/files/<job_id>/<upload_token>/<name>`: PUT by the worker holding the claim, GET by anyone with the link. */
async function files(req: IncomingMessage, res: ServerResponse, path: string, hub: Hub, store: FileStore, config: Config): Promise<void> {
  const parts = path.split("/").filter(Boolean);
  if (parts.length !== 4 || !parts.slice(1).every(FileStore.validSegment)) return send(res, json({ detail: "Not found" }, 404));
  const [, jobId, token, name] = parts;

  if (req.method === "GET" || req.method === "HEAD") {
    const file = store.get(jobId, token, name);
    if (!file) return send(res, json({ detail: "Not found" }, 404));
    res.writeHead(200, {
      ...CORS,
      "content-type": file.contentType,
      "content-length": String(file.size),
      "cache-control": "private, max-age=3600",
    });
    if (req.method === "HEAD") return void res.end();
    await pipeline(file.stream(), res);
    return;
  }

  if (req.method === "PUT") {
    if (!hub.canUpload(jobId, token)) return send(res, json({ detail: "this upload URL is not valid for a running job" }, 403));
    const declared = Number.parseInt(req.headers["content-length"] || "", 10);
    if (Number.isFinite(declared) && declared > config.maxUploadBytes) return send(res, json({ detail: "file too large" }, 413));
    const contentType = req.headers["content-type"] || "application/octet-stream";
    try {
      const size = await store.put(jobId, token, name, req, contentType, config.maxUploadBytes);
      return send(res, json({ stored: `${jobId}/${token}/${name}`, size }));
    } catch (err) {
      if (err instanceof TooLarge) return send(res, json({ detail: "file too large" }, 413));
      throw err;
    }
  }
  return send(res, json({ detail: "Method not allowed" }, 405));
}

export async function startHub(config: Config = loadConfig()): Promise<RunningHub> {
  const sql = openSql(config.dbPath);
  const store = new FileStore(config.filesDir);
  const admin = resolveAdminToken(config);
  const effective: Config = { ...config, adminToken: admin.token };
  const hub = new Hub(sql, effective, store);

  const server = createServer(async (req, res) => {
    try {
      if (req.method === "OPTIONS") {
        res.writeHead(204, CORS);
        return void res.end();
      }
      const url = new URL(req.url || "/", originOf(req, effective));
      if (url.pathname === PREFIX || url.pathname.startsWith(`${PREFIX}/`)) {
        url.pathname = url.pathname.slice(PREFIX.length) || "/";
      }
      if (url.pathname.startsWith("/files/")) return await files(req, res, url.pathname, hub, store, effective);

      const hasBody = req.method !== "GET" && req.method !== "HEAD";
      const body = hasBody ? await readCapped(req, MAX_JSON_BODY) : null;
      if (hasBody && body === null) return await send(res, json({ detail: "request body too large" }, 413));
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(", ") : value);
      }
      const request = new Request(url, { method: req.method, headers, body: body && body.length ? new Uint8Array(body) : undefined });
      const response = await hub.handle(request, { clientIp: clientIp(req, effective), origin: originOf(req, effective) });
      await send(res, response);
    } catch (err) {
      console.error("request failed", err);
      if (!res.headersSent) await send(res, json({ detail: "internal error" }, 500)).catch(() => {});
      else res.destroy();
    }
  });
  // A held poll is up to 25 s, and an upload may take far longer: no idle cut-off.
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 30_000;

  const sweep = setInterval(() => {
    try {
      hub.sweep();
    } catch (err) {
      console.error("sweep failed", err);
    }
  }, SWEEP_EVERY_MS);
  sweep.unref();

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : config.port;
  const shownHost = config.host === "0.0.0.0" || config.host === "::" ? "127.0.0.1" : config.host;
  if (admin.generatedAt) console.log(`admin token generated: ${admin.generatedAt}`);

  return {
    hub,
    server,
    config: effective,
    url: `http://${shownHost}:${port}`,
    async close() {
      clearInterval(sweep);
      hub.wakeAll();
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      // Shutting down: an upload still streaming is cut, and the worker retries it.
      server.closeAllConnections();
      await closed;
      sql.close();
    },
  };
}

if (import.meta.main) {
  const running = await startHub();
  console.log(`NAL NET self-hosted hub "${running.config.poolName}" listening on ${running.config.host}:${running.server.address() && (running.server.address() as { port: number }).port}`);
  console.log(`data: ${running.config.dataDir}`);
  const stop = async () => {
    console.log("shutting down");
    await running.close();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
