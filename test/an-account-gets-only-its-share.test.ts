/**
 * Each account's share is enforced where a job is admitted, and a refusal says
 * which limit, when to come back, and costs the caller nothing.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { ADMIN, unique, useHub } from "./helpers.ts";

const h = useHub();
afterEach(() => h.resetClock());

async function code(res: Response): Promise<string> {
  return ((await res.json()) as { error: { code: string } }).error.code;
}

describe("an account gets only its share of the hub", () => {
  it("refuses the job over the per-minute limit with the limit's name and a retry time", async () => {
    const me = await h.account({ jobs_per_minute: 2, max_active: -1 });
    const model = unique("m");
    assert.equal((await h.submit(me.key, model)).status, 200);
    const second = await h.submit(me.key, model);
    assert.equal(second.status, 200);
    assert.equal(second.headers.get("x-ratelimit-remaining-requests"), "0");

    const third = await h.submit(me.key, model);
    assert.equal(third.status, 429);
    const retry = Number(third.headers.get("retry-after"));
    assert.ok(retry >= 1 && retry <= 60, `retry-after ${retry}`);
    assert.equal(await code(third), "jobs_per_minute");
  });

  it("opens again in the next minute", async () => {
    const me = await h.account({ jobs_per_minute: 1, max_active: -1 });
    const model = unique("m");
    assert.equal((await h.submit(me.key, model)).status, 200);
    assert.equal((await h.submit(me.key, model)).status, 429);
    h.shiftClock(61_000);
    assert.equal((await h.submit(me.key, model)).status, 200);
  });

  it("does not count refused requests against the quota", async () => {
    const me = await h.account({ jobs_per_minute: 1, jobs_per_day: 2, max_active: -1 });
    const model = unique("m");
    assert.equal((await h.submit(me.key, model)).status, 200);
    for (let i = 0; i < 5; i++) assert.equal((await h.submit(me.key, model)).status, 429);
    h.shiftClock(61_000);
    // The day limit is 2; five refusals must not have used it up.
    assert.equal((await h.submit(me.key, model)).status, 200);
  });

  it("caps jobs in flight, and frees the slot when one finishes", async () => {
    const me = await h.account({ jobs_per_minute: -1, jobs_per_day: -1, max_active: 1 });
    const owner = await h.account();
    const model = unique("m");
    const gpu = unique("gpu");
    await h.register(owner.key, gpu, [model]);
    const first = (await (await h.submit(me.key, model)).json()) as { id: string };
    const blocked = await h.submit(me.key, model);
    assert.equal(blocked.status, 429);
    assert.equal(await code(blocked), "max_active_jobs");
    await h.poll(owner.key, gpu, [model]);
    await h.call("POST", `/api/jobs/${first.id}/complete?worker_id=${gpu}`, { token: owner.key, body: { result_text: "x" } });
    assert.equal((await h.submit(me.key, model)).status, 200);
  });

  it("takes the hub default when the account has none, and zero means none at all", async () => {
    const defaults = await h.account();
    const view = (await (await h.call("GET", "/api/account", { token: defaults.key })).json()) as { limits: Record<string, number> };
    assert.deepEqual(view.limits, { jobs_per_minute: 20, jobs_per_day: 1000, max_active_jobs: 4, requests_per_minute: 600 });
    const none = await h.account({ jobs_per_day: 0 });
    assert.equal((await h.submit(none.key, unique("m"))).status, 429);
  });

  it("lets an admin change an account's limit and pause it", async () => {
    const me = await h.account({ jobs_per_minute: 1, max_active: -1 });
    const model = unique("m");
    await h.submit(me.key, model);
    assert.equal((await h.submit(me.key, model)).status, 429);
    const patch = await h.call("PATCH", `/admin/accounts/${encodeURIComponent(me.id)}`, { token: ADMIN, body: { jobs_per_minute: 5 } });
    assert.equal(patch.status, 200);
    assert.equal((await h.submit(me.key, model)).status, 200);
    await h.call("PATCH", `/admin/accounts/${encodeURIComponent(me.id)}`, { token: ADMIN, body: { disabled: true } });
    assert.equal((await h.submit(me.key, model)).status, 403);
  });

  it("refuses a setting outside the closed list by name, and never writes it", async () => {
    const me = await h.account();
    const bad = await h.call("PATCH", `/admin/accounts/${encodeURIComponent(me.id)}`, { token: ADMIN, body: { priority: 42 } });
    assert.equal(bad.status, 422);
    const odd = await h.call("PATCH", `/admin/accounts/${encodeURIComponent(me.id)}`, { token: ADMIN, body: { "key_hash = NULL --": 1 } });
    assert.equal(odd.status, 200);
    assert.equal((await h.call("GET", "/api/account", { token: me.key })).status, 200, "the key still works");
  });

  it("throttles raw requests too, so polling a job cannot drown the hub", async () => {
    const me = await h.account({ requests_per_minute: 3 });
    for (let i = 0; i < 3; i++) assert.equal((await h.call("GET", "/api/account", { token: me.key })).status, 200);
    const res = await h.call("GET", "/api/account", { token: me.key });
    assert.equal(res.status, 429);
    assert.equal(await code(res), "requests_per_minute");
  });

  it("claims a priority account's job first, oldest first within a priority", async () => {
    const owner = await h.account();
    const guest = await h.account({}, "guest");
    const mine = await h.account({ priority: 1 }, "me");
    const model = unique("m");
    const gpu = unique("gpu");
    await h.register(owner.key, gpu, [model]);
    const g = (await (await h.submit(guest.key, model)).json()) as { id: string };
    const m = (await (await h.submit(mine.key, model)).json()) as { id: string };
    const first = (await (await h.poll(owner.key, gpu, [model])).json()) as { job_id: string };
    assert.equal(first.job_id, m.id);
    await h.call("POST", `/api/jobs/${m.id}/complete?worker_id=${gpu}`, { token: owner.key, body: { result_text: "x" } });
    const second = (await (await h.poll(owner.key, gpu, [model])).json()) as { job_id: string };
    assert.equal(second.job_id, g.id);
  });

  it("refuses the admin API without the admin token", async () => {
    assert.equal((await h.call("GET", "/admin/accounts")).status, 401);
    assert.equal((await h.call("GET", "/admin/accounts", { token: "wrong" })).status, 401);
    assert.equal((await h.call("GET", "/admin/accounts", { token: ADMIN })).status, 200);
  });

  it("stores the key's hash, never the key", async () => {
    const me = await h.account();
    const raw = readFileSync(join(h.dir, "hub.sqlite"));
    const wal = (() => {
      try {
        return readFileSync(join(h.dir, "hub.sqlite-wal"));
      } catch {
        return Buffer.alloc(0);
      }
    })();
    assert.ok(raw.length > 0);
    assert.equal(Buffer.concat([raw, wal]).includes(me.key), false);
    assert.equal(Buffer.concat([raw, wal]).includes(me.id), true, "the check reads the right file");
  });
});
