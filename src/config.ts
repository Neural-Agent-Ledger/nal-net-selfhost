/**
 * Everything an operator can set, read once from the environment.
 *
 * A limit of a NEGATIVE number means "no limit"; zero is a real limit and
 * means "none at all" (see limits.ts). Defaults suit a hub that a person runs
 * for themselves and a few people they know: generous per account, and no
 * per-network limit, because on a home network everyone shares one address.
 */

import { join, resolve } from "node:path";
import type { Limits } from "./limits.ts";

export interface Config {
  host: string;
  port: number;
  dataDir: string;
  dbPath: string;
  filesDir: string;
  /** Origin workers and callers use to reach this hub, e.g. https://hub.example.org. Empty: taken from each request. */
  publicUrl: string;
  /** Set: the /admin API is on with this token. Empty: the server generates one into `<dataDir>/admin-token`. */
  adminToken: string;
  /** What the hub calls itself in its answers (`pool`). */
  poolName: string;
  limits: Limits;
  networkJobsPerMinute: number;
  networkJobsPerDay: number;
  /**
   * Header a reverse proxy in front of the hub sets to the real client address
   * (`x-forwarded-for`, `cf-connecting-ip`, `x-real-ip`). Empty: the socket's
   * own address. Set it ONLY behind a proxy that overwrites it, or a client
   * chooses its own network and the per-network limits mean nothing.
   */
  clientIpHeader: string;
  maxUploadBytes: number;
  keepFinishedMs: number;
}

function int(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || String(n) !== raw.trim()) throw new Error(`${key} must be an integer, got ${JSON.stringify(raw)}`);
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const dataDir = resolve(env.DATA_DIR || "./data");
  const publicUrl = (env.PUBLIC_URL || "").trim().replace(/\/+$/, "");
  if (publicUrl && !/^https?:\/\/[^/]+$/.test(publicUrl)) {
    throw new Error(`PUBLIC_URL must be an origin like https://hub.example.org, got ${JSON.stringify(publicUrl)}`);
  }
  return {
    host: env.HOST || "0.0.0.0",
    port: int(env, "PORT", 8787),
    dataDir,
    dbPath: join(dataDir, "hub.sqlite"),
    filesDir: join(dataDir, "files"),
    publicUrl,
    adminToken: (env.ADMIN_TOKEN || "").trim(),
    poolName: (env.POOL_NAME || "selfhost").trim().slice(0, 64) || "selfhost",
    limits: {
      jobsPerMinute: int(env, "JOBS_PER_MINUTE", 20),
      jobsPerDay: int(env, "JOBS_PER_DAY", 1000),
      maxActiveJobs: int(env, "MAX_ACTIVE_JOBS", 4),
      requestsPerMinute: int(env, "REQUESTS_PER_MINUTE", 600),
    },
    networkJobsPerMinute: int(env, "NETWORK_JOBS_PER_MINUTE", -1),
    networkJobsPerDay: int(env, "NETWORK_JOBS_PER_DAY", -1),
    clientIpHeader: (env.CLIENT_IP_HEADER || "").trim().toLowerCase(),
    maxUploadBytes: int(env, "MAX_UPLOAD_MB", 4096) * 1024 * 1024,
    keepFinishedMs: int(env, "KEEP_FINISHED_DAYS", 7) * 86_400_000,
  };
}
