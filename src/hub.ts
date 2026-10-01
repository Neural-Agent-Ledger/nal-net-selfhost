/**
 * The hub: the queue, the worker register and the per-account counters, in one
 * object over one SQLite database.
 *
 * It speaks the worker half of the NAL NET protocol byte-for-byte as the
 * wan2gp agent's `HubTransport` sends it -- same paths, same `worker_id`
 * query parameter, same bodies, the same 404/403 answers the agent repairs
 * from -- so an unmodified NAL NET worker joins this hub by URL and pool key
 * alone. PROTOCOL.md is the contract; the tests replay it.
 *
 * Two facts shape everything below:
 *
 * * **One thread serialises everything.** Every database call is synchronous,
 *   so a claim cannot interleave with another one. That is what makes a claim
 *   atomic without a lock, and it is also the ceiling: hundreds of workers,
 *   not the whole network.
 * * **Polls and progress ticks do not write.** A worker's last-seen time and a
 *   job's progress live in memory and reach SQLite at most once per
 *   `PERSIST_EVERY_MS`; a restart loses a few seconds of liveness, which the
 *   next poll restores.
 */

import { type Identity, bearerOf, newPoolKey, sameSecret, sha256Hex } from "./auth.ts";
import type { Config } from "./config.ts";
import {
  type LimitOverrides,
  type Limits,
  dayWindow,
  effectiveLimits,
  limitHeaders,
  minuteWindow,
  refuseJob,
  refuseRequest,
  secondsToNextDay,
  secondsToNextMinute,
} from "./limits.ts";
import type { FileStore, Sql } from "./store.ts";

// ── tunables ────────────────────────────────────────────────────────────────

/** The longest a poll is held. The agent asks for 10 s and gives up at +5. */
export const MAX_POLL_HOLD_MS = 25_000;
/** Seen within this long and not declared unready: `online`. */
export const WORKER_ONLINE_MS = 90_000;
/** Silence on a claimed job before it goes back to the queue. */
export const LEASE_MS = 180_000;
/** A job whose lease expired this many times is failed, not requeued again. */
export const MAX_RETRIES = 2;
/** A job refused (`/release`) by this many workers stops being offered. */
export const MAX_DECLINES = 5;
/** A queued job nobody took in this long is failed, not kept forever. */
export const QUEUE_TTL_MS = 30 * 60_000;
export const PERSIST_EVERY_MS = 30_000;
export const SWEEP_EVERY_MS = 30_000;
export const MAX_PARAMS_BYTES = 8_000_000;
export const MAX_RESULT_TEXT_BYTES = 8_000_000;
export const MAX_METADATA_BYTES = 64_000;
export const MAX_PARTIAL_TEXT_BYTES = 64_000;
/** A text turn's budget; the worker caps it further on its own card. */
export const MAX_CHAT_TOKENS = 32_768;
/** Characters of conversation per text turn: ~64K tokens. */
export const MAX_CHAT_CHARS = 200_000;
/** How long a chat call may wait. A large model on a CPU worker answers in minutes. */
export const MAX_CHAT_WAIT_S = 300;
export const MAX_DIAGNOSTICS_PER_CALL = 20;
export const MAX_DIAGNOSTICS_KEPT = 2_000;

export const MODEL_CLASSES = new Set([
  "video_gen", "image_gen", "llm", "enhance", "image_segment", "music", "vlm", "inpaint", "scrape", "embed", "decide",
]);

const TERMINAL = new Set(["completed", "failed", "cancelled"]);

/** The hub's own repair instruction. The agent matches on `available_models`
 *  inside the first 500 bytes of the body (`transport.BODY_KEPT`), so the
 *  phrase leads and the list of slugs follows it. */
const REREGISTER_PHRASE = "Re-register with available_models to extend.";

/**
 * Why these text-turn params cannot go to a worker, or null. Shared by the
 * chat route and `/api/jobs` with model_class=llm, so the async door is not a
 * way around the checks on the synchronous one.
 */
export function llmParamsProblem(params: Record<string, unknown>): string | null {
  const tokens = params.max_tokens;
  if (tokens !== undefined && tokens !== null) {
    if (typeof tokens !== "number" || !Number.isInteger(tokens) || tokens < 1 || tokens > MAX_CHAT_TOKENS) {
      return `max_tokens must be an integer from 1 to ${MAX_CHAT_TOKENS}`;
    }
  }
  const messages = params.messages;
  if (messages !== undefined) {
    if (!Array.isArray(messages)) return "messages must be a list";
    let chars = 0;
    for (const m of messages) {
      const content = (m as { content?: unknown })?.content;
      if (typeof content === "string") chars += content.length;
    }
    if (chars > MAX_CHAT_CHARS) return `the conversation is ${chars} characters; this hub takes at most ${MAX_CHAT_CHARS}`;
  }
  const kwargs = params.chat_template_kwargs;
  if (kwargs !== undefined && kwargs !== null) {
    if (typeof kwargs !== "object" || Array.isArray(kwargs)) return "chat_template_kwargs must be an object";
    const keys = Object.keys(kwargs);
    if (keys.some((k) => k !== "enable_thinking") || typeof (kwargs as { enable_thinking?: unknown }).enable_thinking !== "boolean") {
      return "chat_template_kwargs may carry only enable_thinking (a boolean)";
    }
  }
  return null;
}

interface JobRow {
  id: string;
  owner_id: string;
  model: string;
  model_class: string;
  params: string;
  status: string;
  worker_id: string | null;
  progress: number;
  result_text: string | null;
  result_url: string | null;
  metadata: string | null;
  error: string | null;
  error_code: string | null;
  upload_token: string | null;
  retries: number;
  declines: number;
  priority: number;
  created_at: number;
  claimed_at: number | null;
  touched_at: number | null;
  completed_at: number | null;
}

interface WorkerRow {
  worker_id: string;
  owner_id: string;
  gpu_model: string | null;
  vram_mb: number | null;
  available_models: string;
  text_models: string;
  ready: number;
  not_ready_reason: string | null;
  last_seen: number;
  jobs_completed: number;
  jobs_failed: number;
}

type AccountRow = LimitOverrides & { account_id: string; disabled: number; priority: number };

type Caller = Identity & { limits: Limits; priority: number };

interface Poller {
  caps: Set<string>;
  wake: () => void;
}

/** What the server knows about a request that the request itself does not carry. */
export interface RequestContext {
  /** The caller's address as the operator decided to trust it (config.clientIpHeader), or null. */
  clientIp: string | null;
  /** The origin this hub is reached at, for the upload URLs it hands out. */
  origin: string;
}

export class HttpError extends Error {
  status: number;
  body: unknown;
  headers: Record<string, string>;

  constructor(status: number, body: unknown, headers: Record<string, string> = {}) {
    super(typeof body === "string" ? body : JSON.stringify(body));
    this.status = status;
    this.body = body;
    this.headers = headers;
  }
}

function fail(status: number, detail: string, headers: Record<string, string> = {}): never {
  throw new HttpError(status, { detail }, headers);
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** The unit a household controls: the IPv4 address itself, or the IPv6 /64. */
export function clientNetwork(ip: string): string {
  const v4mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (v4mapped) return v4mapped[1];
  if (!ip.includes(":")) return ip;
  const [head, tail = ""] = ip.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = ip.includes("::") ? [...left, ...Array(8 - left.length - right.length).fill("0"), ...right] : left;
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

function iso(ms: number | null): string | null {
  return ms === null || ms === undefined ? null : new Date(ms).toISOString();
}

function splitCaps(raw: string): string[] {
  return raw.split(",").map((c) => c.trim()).filter(Boolean);
}

function stringList(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string" && v.length > 0 && v.length <= 128)) {
    fail(422, `${field} must be a list of model names`);
  }
  return [...new Set(value as string[])];
}

export const SCHEMA = `
  CREATE TABLE IF NOT EXISTS accounts(
    account_id TEXT PRIMARY KEY, name TEXT, key_hash TEXT UNIQUE,
    jobs_per_minute INTEGER, jobs_per_day INTEGER, max_active INTEGER, requests_per_minute INTEGER,
    priority INTEGER NOT NULL DEFAULT 0,
    disabled INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS counters(
    account_id TEXT NOT NULL, window TEXT NOT NULL, n INTEGER NOT NULL,
    PRIMARY KEY(account_id, window));
  CREATE TABLE IF NOT EXISTS workers(
    worker_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, gpu_model TEXT, vram_mb INTEGER,
    available_models TEXT NOT NULL, text_models TEXT NOT NULL,
    ready INTEGER NOT NULL DEFAULT 1, not_ready_reason TEXT,
    last_seen INTEGER NOT NULL, registered_at INTEGER NOT NULL,
    jobs_completed INTEGER NOT NULL DEFAULT 0, jobs_failed INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS jobs(
    id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, model TEXT NOT NULL, model_class TEXT NOT NULL,
    params TEXT NOT NULL, status TEXT NOT NULL, worker_id TEXT,
    progress REAL NOT NULL DEFAULT 0, result_text TEXT, result_url TEXT, metadata TEXT,
    error TEXT, error_code TEXT, upload_token TEXT,
    retries INTEGER NOT NULL DEFAULT 0, declines INTEGER NOT NULL DEFAULT 0,
    priority INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, claimed_at INTEGER, touched_at INTEGER, completed_at INTEGER);
  CREATE INDEX IF NOT EXISTS jobs_by_priority ON jobs(status, priority, created_at);
  CREATE INDEX IF NOT EXISTS jobs_by_owner ON jobs(owner_id, status);
  CREATE TABLE IF NOT EXISTS diagnostics(
    id INTEGER PRIMARY KEY AUTOINCREMENT, worker_id TEXT NOT NULL, received_at INTEGER NOT NULL, report TEXT NOT NULL);
`;

export class Hub {
  /** Swapped by tests. Everything time-dependent reads this, never Date.now(). */
  clock: () => number = () => Date.now();

  private readonly sql: Sql;
  private readonly config: Config;
  private readonly files: FileStore | null;
  private pollers = new Set<Poller>();
  private jobWaiters = new Map<string, Set<(force?: boolean) => void>>();
  private workerSeen = new Map<string, { at: number; persisted: number }>();
  private progress = new Map<string, { progress: number; partial: string | null; touched: number; persisted: number }>();
  private requestsByMinute = new Map<string, number>();

  constructor(sql: Sql, config: Config, files: FileStore | null) {
    this.sql = sql;
    this.config = config;
    this.files = files;
    sql.run(SCHEMA);
  }

  // ── entry ─────────────────────────────────────────────────────────────────

  async handle(request: Request, ctx: RequestContext): Promise<Response> {
    try {
      return await this.route(request, new URL(request.url), ctx);
    } catch (err) {
      if (err instanceof HttpError) return json(err.body, err.status, err.headers);
      console.error("hub error", err);
      return json({ detail: "internal error" }, 500);
    }
  }

  private async route(request: Request, url: URL, ctx: RequestContext): Promise<Response> {
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = request.method;
    const seg = path.split("/").filter(Boolean);

    if (method === "GET" && (path === "/" || path === "/health")) return this.health();
    if (seg[0] === "admin") return this.admin(request, method, seg.slice(1));

    // Everything below is on behalf of an account.
    const who = this.identify(request);

    if (method === "GET" && (path === "/v1/models" || path === "/api/llm/models")) return this.openaiModels();
    if (method === "GET" && path === "/api/models") return this.poolModels();
    if (method === "POST" && (path === "/v1/chat/completions" || path === "/api/llm/chat/completions")) {
      return this.chat(request, who, ctx);
    }
    if (method === "GET" && path === "/api/account") return this.accountView(who);

    if (seg[0] === "api" && seg[1] === "workspaces" && seg[2] === "mine" && method === "POST") {
      // No private groups here: one hub is one pool. 200 so the agent does not
      // log a warning on every start; the body says what it actually got.
      return json({ id: this.config.poolName, name: `NAL NET self-hosted hub (${this.config.poolName})`, private: false });
    }

    if (seg[0] === "api" && seg[1] === "workers") {
      if (method === "POST" && seg[2] === "register" && seg.length === 3) return this.register(request, who);
      if (method === "GET" && seg[2] === "poll" && seg.length === 3) return this.poll(url, who);
      if (method === "GET" && seg[2] === "mine" && seg.length === 3) return this.myWorkers(who);
      if (method === "POST" && seg.length === 4) {
        const workerId = decodeURIComponent(seg[2]);
        if (seg[3] === "readiness") return this.readiness(request, who, workerId);
        if (seg[3] === "telemetry") {
          this.ownedWorker(who, workerId);
          return json({ accepted: false, reason: "this hub keeps no telemetry" });
        }
        if (seg[3] === "diagnostics") return this.diagnostics(request, who, workerId);
      }
    }

    if (seg[0] === "api" && seg[1] === "jobs") {
      if (seg.length === 2 && method === "POST") return this.submit(request, who, ctx);
      if (seg.length === 3 && method === "GET") return this.getJob(url, who, seg[2]);
      if (seg.length === 4) {
        const jobId = seg[2];
        if (method === "POST" && seg[3] === "cancel") return this.cancel(who, jobId);
        if (method === "GET" && seg[3] === "result") return this.result(who, jobId);
        if (method === "POST" && seg[3] === "progress") return this.onProgress(request, url, who, jobId);
        if (method === "GET" && seg[3] === "upload-url") return this.uploadUrl(url, who, jobId, ctx);
        if (method === "POST" && seg[3] === "complete") return this.complete(request, url, who, jobId);
        if (method === "POST" && seg[3] === "fail") return this.onFail(request, url, who, jobId);
        if (method === "POST" && seg[3] === "release") return this.release(request, url, who, jobId);
      }
    }
    fail(404, "Not found");
  }

  // ── identity and limits ───────────────────────────────────────────────────

  private identify(request: Request): Caller {
    const token = bearerOf(request.headers.get("authorization"));
    if (!token) fail(401, "Missing bearer token", { "www-authenticate": "Bearer" });
    const row = token.startsWith("nfp_")
      ? this.sql.one<AccountRow>(
          "SELECT account_id, jobs_per_minute, jobs_per_day, max_active, requests_per_minute, priority, disabled FROM accounts WHERE key_hash = ?",
          sha256Hex(token),
        )
      : null;
    if (!row) fail(401, "Unknown pool key", { "www-authenticate": "Bearer" });
    if (row.disabled) fail(403, "This account is paused on this hub");

    const limits = effectiveLimits(this.config.limits, row);
    const now = this.clock();
    const minute = `${row.account_id}|${minuteWindow(now)}`;
    const used = this.requestsByMinute.get(minute) ?? 0;
    const refusal = refuseRequest(limits, used, now);
    if (refusal) throw this.tooMany(refusal.code, refusal.limit, refusal.retryAfter);
    this.requestsByMinute.set(minute, used + 1);
    return { accountId: row.account_id, via: "pool_key", limits, priority: row.priority };
  }

  private tooMany(code: string, limit: number, retryAfter: number): HttpError {
    const message = `pool limit reached: ${code} (${limit})`;
    return new HttpError(
      429,
      { detail: message, error: { type: "rate_limit_exceeded", code, message }, limit, retry_after: retryAfter },
      { "retry-after": String(retryAfter) },
    );
  }

  private counter(accountId: string, window: string): number {
    return this.sql.one<{ n: number }>("SELECT n FROM counters WHERE account_id = ? AND window = ?", accountId, window)?.n ?? 0;
  }

  private bump(accountId: string, window: string): void {
    this.sql.run(
      "INSERT INTO counters(account_id, window, n) VALUES(?, ?, 1) ON CONFLICT(account_id, window) DO UPDATE SET n = n + 1",
      accountId,
      window,
    );
  }

  private activeJobs(accountId: string): number {
    return (
      this.sql.one<{ n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE owner_id = ? AND status IN ('queued', 'running')", accountId)?.n ?? 0
    );
  }

  /**
   * Admit one job for this account or throw the 429 that says which limit.
   * Counts only admitted jobs: a refused request must not use up the quota it
   * was refused for, or a client retrying on 429 locks itself out.
   */
  private admitJob(who: Caller, ctx: RequestContext): Record<string, string> {
    const now = this.clock();
    const usage = {
      jobsThisMinute: this.counter(who.accountId, minuteWindow(now)),
      jobsToday: this.counter(who.accountId, dayWindow(now)),
      active: this.activeJobs(who.accountId),
    };
    const refusal = refuseJob(who.limits, usage, now);
    if (refusal) throw this.tooMany(refusal.code, refusal.limit, refusal.retryAfter);
    const network = this.limitedNetwork(who, ctx);
    if (network) this.admitNetwork(network, now);
    this.bump(who.accountId, minuteWindow(now));
    this.bump(who.accountId, dayWindow(now));
    if (network) {
      this.bump(network, minuteWindow(now));
      this.bump(network, dayWindow(now));
    }
    return limitHeaders(
      who.limits,
      { ...usage, jobsThisMinute: usage.jobsThisMinute + 1, jobsToday: usage.jobsToday + 1, active: usage.active + 1 },
      now,
    );
  }

  // ── per-network limits ────────────────────────────────────────────────────
  //
  // Off by default (a home hub's callers share one address). An operator who
  // hands out keys freely turns them on: keys are free to mint by asking, so
  // per-account limits alone multiply. An account the admin made unlimited per
  // day is not network-limited.

  private limitedNetwork(who: Caller, ctx: RequestContext): string | null {
    if (this.config.networkJobsPerMinute < 0 && this.config.networkJobsPerDay < 0) return null;
    if (who.limits.jobsPerDay < 0) return null;
    return ctx.clientIp ? `net:${clientNetwork(ctx.clientIp)}` : null;
  }

  private admitNetwork(network: string, now: number): void {
    const perMinute = this.config.networkJobsPerMinute;
    const perDay = this.config.networkJobsPerDay;
    if (perMinute >= 0 && this.counter(network, minuteWindow(now)) >= perMinute) {
      throw this.tooMany("network_jobs_per_minute", perMinute, secondsToNextMinute(now));
    }
    if (perDay >= 0 && this.counter(network, dayWindow(now)) >= perDay) {
      throw this.tooMany("network_jobs_per_day", perDay, secondsToNextDay(now));
    }
  }

  // ── admin ─────────────────────────────────────────────────────────────────

  private async admin(request: Request, method: string, seg: string[]): Promise<Response> {
    const expected = this.config.adminToken;
    if (!expected) fail(503, "ADMIN_TOKEN is not set on this hub");
    const token = bearerOf(request.headers.get("authorization"));
    if (!token || !sameSecret(token, expected)) fail(401, "Admin token required");

    if (seg[0] !== "accounts") fail(404, "Not found");
    if (method === "GET" && seg.length === 1) return json(this.listAccounts());
    if (method === "POST" && seg.length === 1) return json(this.createAccount(await this.body(request)), 201);
    if (method === "PATCH" && seg.length === 2) return json(this.updateAccount(decodeURIComponent(seg[1]), await this.body(request)));
    if (method === "POST" && seg.length === 3 && seg[2] === "rotate-key") return json(this.rotateKey(decodeURIComponent(seg[1])));
    fail(404, "Not found");
  }

  // The four account operations are public so the CLI can call them on the
  // same database without an HTTP round trip or the admin token.

  listAccounts(): Record<string, unknown> {
    const rows = this.sql.all(
      "SELECT account_id, name, jobs_per_minute, jobs_per_day, max_active, requests_per_minute, priority, disabled, created_at, key_hash IS NOT NULL AS has_key FROM accounts ORDER BY created_at",
    );
    return { accounts: rows, defaults: this.config.limits };
  }

  createAccount(body: Record<string, unknown>): Record<string, unknown> {
    const name = typeof body.name === "string" ? body.name.slice(0, 200) : "";
    if (!name) fail(422, "name is required");
    const accountId = typeof body.account_id === "string" && body.account_id ? body.account_id.slice(0, 128) : `pool:${crypto.randomUUID()}`;
    const key = body.issue_key === false ? null : newPoolKey();
    const fields = this.accountFields(body);
    if (this.sql.one("SELECT 1 AS x FROM accounts WHERE account_id = ?", accountId)) fail(409, `account ${accountId} already exists; PATCH it`);
    this.sql.run(
      "INSERT INTO accounts(account_id, name, key_hash, jobs_per_minute, jobs_per_day, max_active, requests_per_minute, priority, disabled, created_at) VALUES(?,?,?,?,?,?,?,?,0,?)",
      accountId,
      name,
      key ? sha256Hex(key) : null,
      fields.jobs_per_minute ?? null,
      fields.jobs_per_day ?? null,
      fields.max_active ?? null,
      fields.requests_per_minute ?? null,
      fields.priority ?? 0,
      this.clock(),
    );
    // The only time the key exists anywhere but in the caller's hands.
    return { account_id: accountId, name, api_key: key, ...fields };
  }

  updateAccount(accountId: string, body: Record<string, unknown>): Record<string, unknown> {
    if (!this.sql.one("SELECT 1 AS x FROM accounts WHERE account_id = ?", accountId)) fail(404, "Unknown account");
    for (const [column, value] of Object.entries(this.accountFields(body))) {
      // `column` comes from the closed list in accountFields, never from the body's keys.
      this.sql.run(`UPDATE accounts SET ${column} = ? WHERE account_id = ?`, value, accountId);
    }
    if (typeof body.disabled === "boolean") {
      this.sql.run("UPDATE accounts SET disabled = ? WHERE account_id = ?", body.disabled ? 1 : 0, accountId);
    }
    return this.sql.one(
      "SELECT account_id, name, jobs_per_minute, jobs_per_day, max_active, requests_per_minute, priority, disabled FROM accounts WHERE account_id = ?",
      accountId,
    ) as Record<string, unknown>;
  }

  rotateKey(accountId: string): Record<string, unknown> {
    if (!this.sql.one("SELECT 1 AS x FROM accounts WHERE account_id = ?", accountId)) fail(404, "Unknown account");
    const key = newPoolKey();
    this.sql.run("UPDATE accounts SET key_hash = ? WHERE account_id = ?", sha256Hex(key), accountId);
    return { account_id: accountId, api_key: key };
  }

  /** Only the closed set of settable columns, each an integer or explicit null ("hub default"). */
  private accountFields(body: Record<string, unknown>): Partial<Record<keyof LimitOverrides | "priority", number | null>> {
    const out: Partial<Record<keyof LimitOverrides | "priority", number | null>> = {};
    for (const key of ["jobs_per_minute", "jobs_per_day", "max_active", "requests_per_minute"] as const) {
      if (!(key in body)) continue;
      const value = body[key];
      if (value === null) out[key] = null;
      else if (typeof value === "number" && Number.isInteger(value)) out[key] = value;
      else fail(422, `${key} must be an integer (negative = unlimited) or null (hub default)`);
    }
    if ("priority" in body) {
      const value = body.priority;
      if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 9) fail(422, "priority must be an integer from 0 to 9");
      out.priority = value;
    }
    return out;
  }

  private accountView(who: Caller): Response {
    const now = this.clock();
    return json({
      account_id: who.accountId,
      via: who.via,
      priority: who.priority,
      limits: {
        jobs_per_minute: who.limits.jobsPerMinute,
        jobs_per_day: who.limits.jobsPerDay,
        max_active_jobs: who.limits.maxActiveJobs,
        requests_per_minute: who.limits.requestsPerMinute,
      },
      used: {
        jobs_this_minute: this.counter(who.accountId, minuteWindow(now)),
        jobs_today: this.counter(who.accountId, dayWindow(now)),
        active_jobs: this.activeJobs(who.accountId),
      },
      price: 0,
    });
  }

  // ── pool views ────────────────────────────────────────────────────────────

  private health(): Response {
    return json({
      status: "ok",
      pool: this.config.poolName,
      workers_online: this.onlineWorkers().length,
      queued: this.sql.one<{ n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE status = 'queued'")?.n ?? 0,
      running: this.sql.one<{ n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE status = 'running'")?.n ?? 0,
      file_storage: this.files !== null,
    });
  }

  /** The one definition of "this worker will take a job". Nothing else re-spells it. */
  onlineWorkers(): WorkerRow[] {
    const now = this.clock();
    return this.sql.all<WorkerRow>("SELECT * FROM workers WHERE ready = 1").filter((w) => now - this.lastSeen(w) <= WORKER_ONLINE_MS);
  }

  private lastSeen(w: WorkerRow): number {
    return Math.max(w.last_seen, this.workerSeen.get(w.worker_id)?.at ?? 0);
  }

  private modelCounts(field: "available_models" | "text_models"): Map<string, number> {
    const counts = new Map<string, number>();
    for (const w of this.onlineWorkers()) {
      for (const m of JSON.parse(w[field]) as string[]) counts.set(m, (counts.get(m) ?? 0) + 1);
    }
    return counts;
  }

  private openaiModels(): Response {
    const data = [...this.modelCounts("text_models")].sort().map(([id, n]) => ({
      id,
      object: "model",
      created: 0,
      owned_by: this.config.poolName,
      workers_online: n,
    }));
    return json({ object: "list", data });
  }

  private poolModels(): Response {
    const text = this.modelCounts("text_models");
    const models = [...this.modelCounts("available_models")].sort().map(([slug, n]) => ({ slug, workers_online: n, text: text.has(slug) }));
    return json({ pool: this.config.poolName, models });
  }

  // ── workers ───────────────────────────────────────────────────────────────

  private ownedWorker(who: Identity, workerId: string): WorkerRow {
    const row = this.sql.one<WorkerRow>("SELECT * FROM workers WHERE worker_id = ?", workerId);
    if (!row) fail(404, "Unknown worker");
    if (row.owner_id !== who.accountId) fail(403, "Worker not owned by you");
    return row;
  }

  private seen(workerId: string, now: number): void {
    const entry = this.workerSeen.get(workerId);
    if (!entry) {
      this.workerSeen.set(workerId, { at: now, persisted: now });
      this.sql.run("UPDATE workers SET last_seen = ? WHERE worker_id = ?", now, workerId);
      return;
    }
    entry.at = now;
    if (now - entry.persisted >= PERSIST_EVERY_MS) {
      entry.persisted = now;
      this.sql.run("UPDATE workers SET last_seen = ? WHERE worker_id = ?", now, workerId);
    }
  }

  private async register(request: Request, who: Identity): Promise<Response> {
    const body = await this.body(request);
    const workerId = body.worker_name;
    if (typeof workerId !== "string" || !workerId || workerId.length > 128) fail(422, "worker_name is required");
    const models = stringList(body.available_models, "available_models");
    // Only what is also advertised: a text model the worker no longer serves
    // would pull chat turns into a dispatch it can never answer.
    const text = stringList(body.text_models, "text_models").filter((m) => models.includes(m));
    const existing = this.sql.one<WorkerRow>("SELECT owner_id FROM workers WHERE worker_id = ?", workerId);
    if (existing && existing.owner_id !== who.accountId) fail(403, "Worker not owned by you");
    const now = this.clock();
    const gpu = typeof body.gpu_model === "string" ? body.gpu_model.slice(0, 64) : null;
    const vram = typeof body.vram_mb === "number" ? Math.trunc(body.vram_mb) : null;
    // Registering starts with a clean slate. The agent announces "ready again"
    // only after announcing "not ready" in the same process, so a worker
    // restarted after a `disk_full` report never says it; keeping the old flag
    // would leave that machine polling and never handed a job. A process that
    // is still not ready reports it again after registering.
    this.sql.run(
      `INSERT INTO workers(worker_id, owner_id, gpu_model, vram_mb, available_models, text_models, ready, last_seen, registered_at)
       VALUES(?,?,?,?,?,?,1,?,?)
       ON CONFLICT(worker_id) DO UPDATE SET gpu_model = excluded.gpu_model, vram_mb = excluded.vram_mb,
         available_models = excluded.available_models, text_models = excluded.text_models, last_seen = excluded.last_seen,
         ready = 1, not_ready_reason = NULL`,
      workerId,
      who.accountId,
      gpu,
      vram,
      JSON.stringify(models),
      JSON.stringify(text),
      now,
      now,
    );
    this.workerSeen.set(workerId, { at: now, persisted: now });
    // A worker that registered may be the one a queued job is waiting for.
    for (const m of models) this.wakePollers(m);
    return json({ workspace_labels: { [this.config.poolName]: true }, reputation_score: 0.1, pool: this.config.poolName });
  }

  private async readiness(request: Request, who: Identity, workerId: string): Promise<Response> {
    this.ownedWorker(who, workerId);
    const body = await this.body(request);
    if (typeof body.ready !== "boolean") fail(422, "ready must be a boolean");
    const reason = body.ready ? null : String(body.reason ?? "unspecified").slice(0, 200);
    this.sql.run("UPDATE workers SET ready = ?, not_ready_reason = ? WHERE worker_id = ?", body.ready ? 1 : 0, reason, workerId);
    return json({ ready: body.ready, reason });
  }

  /**
   * Stores what it can and says how many. The agent deletes exactly `stored`
   * reports from its spool, so this count must be what was KEPT -- an
   * optimistic answer would delete evidence nobody has.
   */
  private async diagnostics(request: Request, who: Identity, workerId: string): Promise<Response> {
    this.ownedWorker(who, workerId);
    const body = await this.body(request);
    const reports = Array.isArray(body.reports) ? body.reports.slice(0, MAX_DIAGNOSTICS_PER_CALL) : [];
    const now = this.clock();
    let stored = 0;
    for (const report of reports) {
      const text = JSON.stringify(report);
      if (bytes(text) > 16_000) break; // keep order: the agent confirms a prefix
      this.sql.run("INSERT INTO diagnostics(worker_id, received_at, report) VALUES(?,?,?)", workerId, now, text);
      stored += 1;
    }
    if (stored) this.sql.run("DELETE FROM diagnostics WHERE id <= (SELECT MAX(id) FROM diagnostics) - ?", MAX_DIAGNOSTICS_KEPT);
    return json({ stored });
  }

  private myWorkers(who: Identity): Response {
    const online = new Set(this.onlineWorkers().map((w) => w.worker_id));
    const rows = this.sql.all<WorkerRow>("SELECT * FROM workers WHERE owner_id = ? ORDER BY worker_id", who.accountId);
    return json({
      workers: rows.map((w) => ({
        worker_id: w.worker_id,
        gpu_model: w.gpu_model,
        vram_mb: w.vram_mb,
        available_models: JSON.parse(w.available_models),
        online: online.has(w.worker_id),
        heartbeating: this.clock() - this.lastSeen(w) <= WORKER_ONLINE_MS,
        not_ready_reason: w.not_ready_reason,
        last_seen: iso(this.lastSeen(w)),
        jobs_completed: w.jobs_completed,
        jobs_failed: w.jobs_failed,
        // A self-hosted hub pays nobody; say so where the worker's owner looks.
        payable: false,
        payout_blocked_reason: "not_a_paying_pool",
      })),
    });
  }

  private async poll(url: URL, who: Identity): Promise<Response> {
    const workerId = url.searchParams.get("worker_id") || "";
    if (!workerId) fail(400, "worker_id is required");
    const caps = splitCaps(url.searchParams.get("capabilities") || "");
    if (caps.length === 0) fail(400, "capabilities is required");
    const worker = this.ownedWorker(who, workerId);
    const declared = new Set(JSON.parse(worker.available_models) as string[]);
    const undeclared = caps.filter((c) => !declared.has(c));
    if (undeclared.length) fail(403, `${REREGISTER_PHRASE} Not declared: ${undeclared.join(",")}`);

    const requested = Number.parseInt(url.searchParams.get("timeout") || "10", 10);
    const holdMs = Math.min(Math.max(Number.isFinite(requested) ? requested : 10, 0) * 1000, MAX_POLL_HOLD_MS);
    const deadline = this.clock() + holdMs;
    const capSet = new Set(caps);

    for (;;) {
      this.seen(workerId, this.clock());
      const job = this.claim(workerId, caps);
      if (job) {
        return json({
          job_id: job.id,
          job_type: job.model_class,
          model: job.model,
          params: JSON.parse(job.params),
          workspace: "public",
        });
      }
      const remaining = deadline - this.clock();
      if (remaining <= 0) return new Response(null, { status: 204 });
      await this.waitForWork(capSet, remaining);
    }
  }

  /** The next queued job this worker can run -- highest priority first, then oldest -- now claimed by it, or null. */
  private claim(workerId: string, caps: string[]): JobRow | null {
    const worker = this.sql.one<WorkerRow>("SELECT ready FROM workers WHERE worker_id = ?", workerId);
    if (!worker?.ready) return null;
    const marks = caps.map(() => "?").join(",");
    const job = this.sql.one<JobRow>(
      `SELECT * FROM jobs WHERE status = 'queued' AND model IN (${marks}) ORDER BY priority DESC, created_at LIMIT 1`,
      ...caps,
    );
    if (!job) return null;
    const now = this.clock();
    this.sql.run(
      "UPDATE jobs SET status = 'running', worker_id = ?, claimed_at = ?, touched_at = ?, progress = 0, upload_token = ? WHERE id = ? AND status = 'queued'",
      workerId,
      now,
      now,
      crypto.randomUUID().replace(/-/g, ""),
      job.id,
    );
    this.progress.set(job.id, { progress: 0, partial: null, touched: now, persisted: now });
    this.notifyJob(job.id);
    return job;
  }

  private waitForWork(caps: Set<string>, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const poller: Poller = {
        caps,
        wake: () => {
          clearTimeout(timer);
          this.pollers.delete(poller);
          resolve();
        },
      };
      const timer = setTimeout(poller.wake, ms);
      this.pollers.add(poller);
    });
  }

  private wakePollers(model: string): void {
    for (const poller of [...this.pollers]) if (poller.caps.has(model)) poller.wake();
  }

  /** Release every held poll and wait: the server is shutting down. */
  wakeAll(): void {
    for (const poller of [...this.pollers]) poller.wake();
    for (const jobId of [...this.jobWaiters.keys()]) this.notifyJob(jobId, true);
  }

  // ── jobs, the worker's side ───────────────────────────────────────────────

  /** The job, provided THIS worker holds its claim and the caller owns the worker. */
  private claimedJob(url: URL, who: Identity, jobId: string): { job: JobRow; workerId: string } {
    const workerId = url.searchParams.get("worker_id") || "";
    if (!workerId) fail(400, "worker_id is required");
    this.ownedWorker(who, workerId);
    const job = this.job(jobId);
    if (!job) fail(404, "Unknown job");
    if (job.worker_id !== workerId) fail(403, "This job is not claimed by this worker");
    return { job, workerId };
  }

  private async onProgress(request: Request, url: URL, who: Identity, jobId: string): Promise<Response> {
    const { job, workerId } = this.claimedJob(url, who, jobId);
    const now = this.clock();
    this.seen(workerId, now);
    if (job.status !== "running") return json({ status: job.status, accepted: false });
    const body = await this.body(request);
    const progress = body.progress;
    if (typeof progress !== "number" || !(progress >= 0 && progress <= 1)) fail(422, "progress must be within 0..1");
    let partial = typeof body.partial_text === "string" ? body.partial_text : null;
    if (partial !== null && bytes(partial) > MAX_PARTIAL_TEXT_BYTES) partial = null;
    const entry = this.progress.get(jobId) ?? { progress: 0, partial: null, touched: now, persisted: 0 };
    entry.progress = progress;
    entry.partial = partial ?? entry.partial;
    entry.touched = now;
    if (now - entry.persisted >= PERSIST_EVERY_MS) {
      entry.persisted = now;
      this.sql.run("UPDATE jobs SET progress = ?, touched_at = ? WHERE id = ?", progress, now, jobId);
    }
    this.progress.set(jobId, entry);
    return json({ status: "running", accepted: true });
  }

  private uploadUrl(url: URL, who: Identity, jobId: string, ctx: RequestContext): Response {
    const { job } = this.claimedJob(url, who, jobId);
    if (job.status !== "running" || !job.upload_token) fail(409, `job is ${job.status}`);
    if (!this.files) fail(503, "this hub has no file storage");
    const raw = url.searchParams.get("filename") || "result.bin";
    const filename = raw.replace(/[^A-Za-z0-9._-]/g, "_").replace(/\.{2,}/g, "_").replace(/^\./, "_").slice(0, 100) || "result.bin";
    const path = `/files/${job.id}/${job.upload_token}/${filename}`;
    return json({ upload_url: ctx.origin + path, result_url: ctx.origin + path, expires_in: Math.round(LEASE_MS / 1000) });
  }

  /** Asked by the server before it streams a PUT to disk. */
  canUpload(jobId: string, token: string): boolean {
    const job = this.job(jobId);
    return !!job && job.status === "running" && !!job.upload_token && job.upload_token === token;
  }

  private async complete(request: Request, url: URL, who: Identity, jobId: string): Promise<Response> {
    const { job, workerId } = this.claimedJob(url, who, jobId);
    this.seen(workerId, this.clock());
    if (TERMINAL.has(job.status)) return json({ already_finalized: true, status: job.status, earned: 0 });
    const body = await this.body(request, MAX_RESULT_TEXT_BYTES + MAX_METADATA_BYTES + 10_000);
    const text = typeof body.result_text === "string" ? body.result_text : null;
    const resultUrl = typeof body.result_url === "string" ? body.result_url : null;
    if (text === null && resultUrl === null) fail(422, "result_text or result_url is required");
    if (resultUrl !== null && !/^https?:\/\//.test(resultUrl)) fail(422, "result_url must be an http(s) URL");
    let metadata: string | null = null;
    if (body.metadata !== undefined && body.metadata !== null) {
      metadata = JSON.stringify(body.metadata);
      if (bytes(metadata) > MAX_METADATA_BYTES) metadata = null;
    }
    const now = this.clock();
    this.sql.run(
      "UPDATE jobs SET status = 'completed', progress = 1, result_text = ?, result_url = ?, metadata = ?, completed_at = ?, touched_at = ? WHERE id = ?",
      text,
      resultUrl,
      metadata,
      now,
      now,
      jobId,
    );
    this.sql.run("UPDATE workers SET jobs_completed = jobs_completed + 1 WHERE worker_id = ?", workerId);
    this.finish(jobId);
    // Nothing is earned on a self-hosted hub, and the reply says why.
    return json({ status: "completed", earned: 0, payable: false, payout_blocked_reason: "not_a_paying_pool" });
  }

  private async onFail(request: Request, url: URL, who: Identity, jobId: string): Promise<Response> {
    const { job, workerId } = this.claimedJob(url, who, jobId);
    if (TERMINAL.has(job.status)) return json({ already_finalized: true, status: job.status });
    const body = await this.body(request);
    const error = String(body.error ?? "worker reported a failure").slice(0, 500);
    // A worker may only blame itself: whatever code it claims is recorded as
    // its claim, never as a verdict on the caller or the hub.
    const claimed = typeof body.error_code === "string" ? body.error_code.slice(0, 64) : null;
    const now = this.clock();
    this.sql.run(
      "UPDATE jobs SET status = 'failed', error = ?, error_code = ?, completed_at = ?, touched_at = ? WHERE id = ?",
      error,
      claimed ? `worker:${claimed}` : "worker:unknown",
      now,
      now,
      jobId,
    );
    this.sql.run("UPDATE workers SET jobs_failed = jobs_failed + 1 WHERE worker_id = ?", workerId);
    this.finish(jobId);
    return json({ status: "failed" });
  }

  /** "I cannot run this one": back to the queue for someone else, not a failure. */
  private async release(request: Request, url: URL, who: Identity, jobId: string): Promise<Response> {
    const { job } = this.claimedJob(url, who, jobId);
    if (TERMINAL.has(job.status)) return json({ already_finalized: true, status: job.status });
    const body = await this.body(request);
    const declines = job.declines + 1;
    if (declines >= MAX_DECLINES) {
      this.terminate(jobId, "failed", `declined by ${declines} workers; last reason: ${String(body.reason ?? "").slice(0, 300)}`, "hub:no_worker_accepts");
      return json({ status: "failed" });
    }
    this.sql.run(
      "UPDATE jobs SET status = 'queued', worker_id = NULL, claimed_at = NULL, upload_token = NULL, progress = 0, declines = ? WHERE id = ?",
      declines,
      jobId,
    );
    this.progress.delete(jobId);
    this.notifyJob(jobId);
    this.wakePollers(job.model);
    return json({ status: "queued" });
  }

  // ── jobs, the caller's side ───────────────────────────────────────────────

  private async submit(request: Request, who: Caller, ctx: RequestContext): Promise<Response> {
    const body = await this.body(request, MAX_PARAMS_BYTES + 10_000);
    const model = body.model;
    if (typeof model !== "string" || !model || model.length > 128) fail(422, "model is required");
    const params = body.params ?? {};
    if (typeof params !== "object" || Array.isArray(params) || params === null) fail(422, "params must be an object");
    const modelClass = body.model_class ?? "video_gen";
    if (typeof modelClass !== "string" || !MODEL_CLASSES.has(modelClass)) {
      fail(400, `model_class must be one of: ${[...MODEL_CLASSES].join(", ")}`);
    }
    if (modelClass === "llm") {
      const problem = llmParamsProblem(params as Record<string, unknown>);
      if (problem) fail(400, problem);
    }
    const paramsText = JSON.stringify(params);
    if (bytes(paramsText) > MAX_PARAMS_BYTES) fail(413, `params too large (limit ${MAX_PARAMS_BYTES} bytes); pass large inputs by URL`);
    const headers = this.admitJob(who, ctx);
    const job = this.enqueue(who, model, modelClass, paramsText);
    return json(this.view(job), 200, headers);
  }

  private enqueue(who: Caller, model: string, modelClass: string, paramsText: string): JobRow {
    const id = crypto.randomUUID();
    this.sql.run(
      "INSERT INTO jobs(id, owner_id, model, model_class, params, status, created_at, priority) VALUES(?,?,?,?,?, 'queued', ?, ?)",
      id,
      who.accountId,
      model,
      modelClass,
      paramsText,
      this.clock(),
      who.priority,
    );
    this.wakePollers(model);
    return this.job(id) as JobRow;
  }

  private ownJob(who: Identity, jobId: string): JobRow {
    const job = this.job(jobId);
    // 404 for someone else's job too: whether an id exists is not theirs to learn.
    if (!job || job.owner_id !== who.accountId) fail(404, "Unknown job");
    return job;
  }

  private async getJob(url: URL, who: Identity, jobId: string): Promise<Response> {
    let job = this.ownJob(who, jobId);
    // `?wait=N` holds the answer until the job is terminal or N seconds pass,
    // so a client does not spend a request a second finding out nothing.
    const wait = Math.min(Math.max(Number.parseInt(url.searchParams.get("wait") || "0", 10) || 0, 0), 25);
    if (wait > 0 && !TERMINAL.has(job.status)) job = await this.waitForTerminal(jobId, this.clock() + wait * 1000);
    return json(this.view(job));
  }

  private cancel(who: Identity, jobId: string): Response {
    const job = this.ownJob(who, jobId);
    if (!TERMINAL.has(job.status)) this.terminate(jobId, "cancelled", "cancelled by the caller", "caller:cancelled");
    return json(this.view(this.job(jobId) as JobRow));
  }

  private result(who: Identity, jobId: string): Response {
    const job = this.ownJob(who, jobId);
    if (job.status !== "completed") fail(409, `job is ${job.status}`);
    if (job.result_url) return new Response(null, { status: 302, headers: { location: job.result_url } });
    return new Response(job.result_text ?? "", { headers: { "content-type": "text/plain; charset=utf-8" } });
  }

  private view(job: JobRow): Record<string, unknown> {
    const live = this.progress.get(job.id);
    const running = job.status === "running";
    return {
      id: job.id,
      status: job.status,
      model: job.model,
      model_class: job.model_class,
      pool: this.config.poolName,
      estimated_cost: 0,
      progress: running && live ? live.progress : job.progress,
      result_url: job.result_url,
      // While running, the answer so far (the same field the NAL NET hub uses).
      result_text: running ? (live?.partial ?? null) : job.result_text,
      metadata: job.metadata ? JSON.parse(job.metadata) : null,
      error: job.error,
      error_code: job.error_code,
      worker_id: job.worker_id,
      created_at: iso(job.created_at),
      started_at: iso(job.claimed_at),
      completed_at: iso(job.completed_at),
    };
  }

  // ── OpenAI-compatible chat ────────────────────────────────────────────────

  private async chat(request: Request, who: Caller, ctx: RequestContext): Promise<Response> {
    const body = await this.body(request, MAX_PARAMS_BYTES);
    const openaiError = (status: number, message: string, code: string) =>
      new HttpError(status, { error: { message, type: "invalid_request_error", code } });

    if (body.stream === true) {
      // Refused, never ignored: a client that asked for a stream and got one
      // JSON body would hang waiting for `data:` lines.
      throw openaiError(400, "stream=true is not supported by this hub yet; send stream=false", "stream_unsupported");
    }
    const model = body.model;
    if (typeof model !== "string" || !model) throw openaiError(400, "model is required", "model_required");
    const messages = body.messages;
    if (
      !Array.isArray(messages) ||
      messages.length === 0 ||
      !messages.every(
        (m) =>
          m && typeof m === "object" && ["system", "user", "assistant"].includes((m as { role?: string }).role ?? "") &&
          typeof (m as { content?: unknown }).content === "string",
      )
    ) {
      // Multimodal content parts are refused rather than flattened: the
      // worker's adapters would pass `content` on verbatim and drop the image.
      throw openaiError(400, "messages must be a non-empty list of {role: system|user|assistant, content: string}", "bad_messages");
    }
    if (!this.modelCounts("text_models").has(model)) {
      throw new HttpError(503, {
        error: { message: `no worker on this hub is serving ${model} right now`, type: "service_unavailable", code: "no_worker" },
      });
    }

    const params: Record<string, unknown> = { messages, model };
    for (const key of ["max_tokens", "temperature", "top_p", "stop", "seed", "chat_template_kwargs"]) {
      if (body[key] !== undefined && body[key] !== null) params[key] = body[key];
    }
    const problem = llmParamsProblem(params);
    if (problem) throw openaiError(400, problem, "bad_params");
    const paramsText = JSON.stringify(params);
    const waitSeconds = Math.min(Math.max(Number(body.wait_seconds) || 90, 5), MAX_CHAT_WAIT_S);

    const headers = this.admitJob(who, ctx);
    const job = this.enqueue(who, model, "llm", paramsText);
    const final = await this.waitForTerminal(job.id, this.clock() + waitSeconds * 1000);

    if (!TERMINAL.has(final.status)) {
      this.terminate(job.id, "cancelled", "the caller's wait ran out", "hub:timeout");
      throw new HttpError(504, { error: { message: `no answer within ${waitSeconds}s`, type: "timeout", code: "timeout", job_id: job.id } }, headers);
    }
    if (final.status !== "completed") {
      throw new HttpError(502, { error: { message: final.error ?? `job ${final.status}`, type: "worker_error", code: final.error_code ?? "failed", job_id: job.id } }, headers);
    }
    const answer = final.result_text ?? "";
    if (!answer) {
      throw new HttpError(502, { error: { message: "the worker completed with an empty answer", type: "worker_error", code: "empty_answer", job_id: job.id } }, headers);
    }
    const metrics = ((final.metadata ? JSON.parse(final.metadata) : {})?.output_metrics ?? {}) as Record<string, unknown>;
    const prompt = Number.isInteger(metrics.token_in) ? (metrics.token_in as number) : 0;
    const completion = Number.isInteger(metrics.token_out) ? (metrics.token_out as number) : 0;
    return json(
      {
        id: `chatcmpl-${job.id.replace(/-/g, "").slice(0, 24)}`,
        object: "chat.completion",
        created: Math.floor(this.clock() / 1000),
        model: final.model,
        choices: [{ index: 0, message: { role: "assistant", content: answer }, finish_reason: "stop" }],
        usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion },
        nal: { job_id: job.id, worker_id: final.worker_id, pool: this.config.poolName, estimated_cost: 0 },
      },
      200,
      headers,
    );
  }

  // ── waiting on jobs ───────────────────────────────────────────────────────

  private waitForTerminal(jobId: string, deadline: number): Promise<JobRow> {
    return new Promise((resolve) => {
      const check = (force = false) => {
        const job = this.job(jobId) as JobRow;
        if (force || TERMINAL.has(job.status) || this.clock() >= deadline) {
          clearTimeout(timer);
          this.jobWaiters.get(jobId)?.delete(check);
          resolve(job);
        }
      };
      const timer = setTimeout(() => {
        this.jobWaiters.get(jobId)?.delete(check);
        resolve(this.job(jobId) as JobRow);
      }, Math.max(0, deadline - this.clock()));
      let set = this.jobWaiters.get(jobId);
      if (!set) this.jobWaiters.set(jobId, (set = new Set()));
      set.add(check);
    });
  }

  private notifyJob(jobId: string, force = false): void {
    const set = this.jobWaiters.get(jobId);
    if (!set) return;
    for (const check of [...set]) check(force);
    if (set.size === 0) this.jobWaiters.delete(jobId);
  }

  private finish(jobId: string): void {
    this.progress.delete(jobId);
    this.notifyJob(jobId);
  }

  private terminate(jobId: string, status: "failed" | "cancelled", error: string, code: string): void {
    this.sql.run(
      "UPDATE jobs SET status = ?, error = ?, error_code = ?, completed_at = ? WHERE id = ? AND status IN ('queued', 'running')",
      status,
      error,
      code,
      this.clock(),
      jobId,
    );
    this.finish(jobId);
  }

  // ── the sweep ─────────────────────────────────────────────────────────────

  /** Expire silent claims and stale queue entries, drop old rows and their files. The server runs it every SWEEP_EVERY_MS. */
  sweep(): void {
    const now = this.clock();
    for (const job of this.sql.all<JobRow>("SELECT * FROM jobs WHERE status = 'running'")) {
      const touched = Math.max(job.touched_at ?? 0, this.progress.get(job.id)?.touched ?? 0);
      if (now - touched <= LEASE_MS) continue;
      if (job.retries >= MAX_RETRIES) {
        this.terminate(job.id, "failed", `the worker went silent ${job.retries + 1} times`, "worker:lease_expired");
        continue;
      }
      this.sql.run(
        "UPDATE jobs SET status = 'queued', worker_id = NULL, claimed_at = NULL, upload_token = NULL, progress = 0, retries = retries + 1 WHERE id = ?",
        job.id,
      );
      this.progress.delete(job.id);
      this.notifyJob(job.id);
      this.wakePollers(job.model);
    }
    for (const job of this.sql.all<{ id: string }>("SELECT id FROM jobs WHERE status = 'queued' AND created_at < ?", now - QUEUE_TTL_MS)) {
      this.terminate(job.id, "failed", "no worker on this hub took this job in time", "hub:no_capacity");
    }
    const cutoff = now - this.config.keepFinishedMs;
    for (const job of this.sql.all<{ id: string }>("SELECT id FROM jobs WHERE completed_at IS NOT NULL AND completed_at < ?", cutoff)) {
      this.files?.deleteJob(job.id);
    }
    this.sql.run("DELETE FROM jobs WHERE completed_at IS NOT NULL AND completed_at < ?", cutoff);
    this.sql.run("DELETE FROM counters WHERE window LIKE 'm:%' AND window < ?", minuteWindow(now - 3_600_000));
    this.sql.run("DELETE FROM counters WHERE window LIKE 'd:%' AND window < ?", dayWindow(now - 2 * 86_400_000));
    for (const key of this.requestsByMinute.keys()) {
      if (!key.endsWith(`|${minuteWindow(now)}`)) this.requestsByMinute.delete(key);
    }
  }

  // ── small helpers ─────────────────────────────────────────────────────────

  private job(id: string): JobRow | null {
    return this.sql.one<JobRow>("SELECT * FROM jobs WHERE id = ?", id);
  }

  private async body(request: Request, maxBytes = 256_000): Promise<Record<string, unknown>> {
    const text = await request.text();
    if (bytes(text) > maxBytes) fail(413, "request body too large");
    if (!text) return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      fail(400, "body is not JSON");
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) fail(422, "body must be a JSON object");
    return parsed as Record<string, unknown>;
  }
}

