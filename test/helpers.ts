/**
 * Every test talks to a real server over real HTTP, backed by a real SQLite
 * file in a temporary directory. Nothing is mocked: the tests prove what a
 * worker on another machine would see.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before } from "node:test";
import { type Config, loadConfig } from "../src/config.ts";
import { type RunningHub, startHub } from "../src/server.ts";

export const ADMIN = "test-admin-token";

export interface TestHub {
  running: RunningHub;
  dir: string;
  call(method: string, path: string, opts?: { token?: string; body?: unknown; headers?: Record<string, string>; raw?: BodyInit }): Promise<Response>;
  account(fields?: Record<string, number | null>, name?: string): Promise<{ id: string; key: string }>;
  register(key: string, name: string, models: string[], text?: string[]): Promise<Response>;
  poll(key: string, name: string, caps: string[], timeout?: number): Promise<Response>;
  submit(key: string, model: string, params?: Record<string, unknown>, modelClass?: string): Promise<Response>;
  /** Move the hub's clock forward from real time; `resetClock` undoes it. */
  shiftClock(ms: number): void;
  resetClock(): void;
}

/** Start one hub for the enclosing test file; env overrides go on top of the defaults. */
export function useHub(env: Record<string, string> = {}): TestHub {
  const t = {} as TestHub;
  before(async () => {
    const dir = mkdtempSync(join(tmpdir(), "nal-hub-"));
    const config: Config = loadConfig({ DATA_DIR: dir, PORT: "0", HOST: "127.0.0.1", ADMIN_TOKEN: ADMIN, ...env });
    const running = await startHub(config);
    t.running = running;
    t.dir = dir;
  });
  after(async () => {
    await t.running.close();
    rmSync(t.dir, { recursive: true, force: true });
  });

  t.call = async (method, path, opts = {}) => {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    let body: BodyInit | undefined = opts.raw;
    if (opts.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(opts.body);
    }
    return fetch(t.running.url + path, { method, headers, body, redirect: "manual" });
  };
  t.account = async (fields = {}, name = "tester") => {
    const res = await t.call("POST", "/admin/accounts", { token: ADMIN, body: { name, ...fields } });
    if (res.status !== 201) throw new Error(`account: ${res.status} ${await res.text()}`);
    const body = (await res.json()) as { account_id: string; api_key: string };
    return { id: body.account_id, key: body.api_key };
  };
  t.register = (key, name, models, text = []) =>
    t.call("POST", "/api/workers/register", {
      token: key,
      body: { worker_name: name, gpu_model: "RTX Test", vram_mb: 16311, available_models: models, text_models: text },
    });
  t.poll = (key, name, caps, timeout = 0) => {
    const q = new URLSearchParams({ worker_id: name, capabilities: caps.join(","), timeout: String(timeout) });
    return t.call("GET", `/api/workers/poll?${q}`, { token: key });
  };
  t.submit = (key, model, params = {}, modelClass = "image_gen") =>
    t.call("POST", "/api/jobs", { token: key, body: { model, params, model_class: modelClass } });
  t.shiftClock = (ms) => {
    t.running.hub.clock = () => Date.now() + ms;
  };
  t.resetClock = () => {
    t.running.hub.clock = () => Date.now();
  };
  return t;
}

let counter = 0;
export function unique(prefix: string): string {
  counter += 1;
  return `${prefix}-${counter}-${Math.random().toString(36).slice(2, 8)}`;
}
