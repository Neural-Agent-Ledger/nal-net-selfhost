/**
 * The hub speaks the worker half of the NAL NET protocol as the wan2gp agent's
 * `HubTransport` sends it. These tests replay that agent's requests -- same
 * paths, same query parameters, same bodies -- and assert the answers the
 * agent branches on. PROTOCOL.md is the prose of the same contract.
 */
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { unique, useHub } from "./helpers.ts";

const h = useHub();
afterEach(() => h.resetClock());

describe("a worker joins by hub url and pool key", () => {
  it("registers, claims a job, reports progress and completes it", async () => {
    const owner = await h.account();
    const caller = await h.account();
    const name = unique("gpu");
    assert.equal((await h.register(owner.key, name, ["flux-schnell"])).status, 200);
    assert.equal((await h.poll(owner.key, name, ["flux-schnell"])).status, 204);

    const submitted = await h.submit(caller.key, "flux-schnell", { prompt: "a fox" });
    assert.equal(submitted.status, 200);
    const job = (await submitted.json()) as { id: string; status: string; estimated_cost: number; pool: string };
    assert.equal(job.status, "queued");
    assert.equal(job.estimated_cost, 0);
    assert.equal(job.pool, "selfhost");

    const got = await h.poll(owner.key, name, ["flux-schnell"]);
    assert.equal(got.status, 200);
    const work = (await got.json()) as Record<string, unknown>;
    assert.deepEqual(
      { job_id: work.job_id, job_type: work.job_type, model: work.model, params: work.params },
      { job_id: job.id, job_type: "image_gen", model: "flux-schnell", params: { prompt: "a fox" } },
    );

    const q = `?worker_id=${name}`;
    const prog = await h.call("POST", `/api/jobs/${job.id}/progress${q}`, {
      token: owner.key,
      body: { job_id: job.id, progress: 0.5, step: 2, total_steps: 4 },
    });
    assert.equal(prog.status, 200);
    const mid = (await (await h.call("GET", `/api/jobs/${job.id}`, { token: caller.key })).json()) as Record<string, unknown>;
    assert.equal(mid.status, "running");
    assert.equal(mid.progress, 0.5);
    assert.equal(mid.worker_id, name);

    const done = await h.call("POST", `/api/jobs/${job.id}/complete${q}`, {
      token: owner.key,
      body: { result_text: "ok", metadata: { output_metrics: { images: 1 } } },
    });
    assert.equal(done.status, 200);
    // The agent reads `earned`; this hub pays nobody and says why.
    assert.deepEqual(await done.json(), { status: "completed", earned: 0, payable: false, payout_blocked_reason: "not_a_paying_pool" });

    const final = (await (await h.call("GET", `/api/jobs/${job.id}`, { token: caller.key })).json()) as Record<string, unknown>;
    assert.equal(final.status, "completed");
    assert.equal(final.result_text, "ok");
    assert.equal(final.progress, 1);
  });

  it("accepts the NAL NET hub's /v1/net prefix", async () => {
    const owner = await h.account();
    const res = await h.call("POST", "/v1/net/api/workers/register", {
      token: owner.key,
      body: { worker_name: unique("gpu"), available_models: ["m"] },
    });
    assert.equal(res.status, 200);
  });

  it("refuses a missing or unknown key with 401", async () => {
    assert.equal((await h.call("GET", "/api/account")).status, 401);
    assert.equal((await h.call("GET", "/api/account", { token: "nfp_not-a-key" })).status, 401);
    assert.equal((await h.call("GET", "/api/account", { token: "eyJhbGciOi.a.b" })).status, 401);
  });

  it("answers an unknown worker with the 404 the agent re-registers on", async () => {
    const owner = await h.account();
    const res = await h.poll(owner.key, unique("never-registered"), ["m"]);
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { detail: "Unknown worker" });
  });

  it("names the repair inside the bytes the agent keeps when capabilities drift", async () => {
    const owner = await h.account();
    const name = unique("gpu");
    await h.register(owner.key, name, ["a"]);
    const many = Array.from({ length: 80 }, (_, i) => `a-very-long-model-slug-number-${i}`);
    const res = await h.poll(owner.key, name, ["a", ...many]);
    assert.equal(res.status, 403);
    // transport.BODY_KEPT = 500; wants_reregistration looks for this word in it.
    assert.match((await res.text()).slice(0, 500), /available_models/);
  });

  it("refuses someone else's worker without offering the repair", async () => {
    const owner = await h.account();
    const stranger = await h.account();
    const name = unique("gpu");
    await h.register(owner.key, name, ["a"]);
    assert.equal((await h.register(stranger.key, name, ["a"])).status, 403);
    const res = await h.poll(stranger.key, name, ["a"]);
    assert.equal(res.status, 403);
    assert.doesNotMatch(await res.text(), /available_models/);
  });

  it("wakes a waiting poll the moment a job arrives", async () => {
    const owner = await h.account();
    const caller = await h.account();
    const name = unique("gpu");
    const model = unique("model");
    await h.register(owner.key, name, [model]);
    const started = Date.now();
    const waiting = h.poll(owner.key, name, [model], 10);
    await new Promise((r) => setTimeout(r, 100));
    await h.submit(caller.key, model);
    const res = await waiting;
    assert.equal(res.status, 200);
    assert.ok(Date.now() - started < 5_000, "the poll waited for its timeout instead of waking");
  });

  it("gives a job to one worker only", async () => {
    const owner = await h.account();
    const caller = await h.account();
    const model = unique("model");
    const a = unique("gpu");
    const b = unique("gpu");
    await h.register(owner.key, a, [model]);
    await h.register(owner.key, b, [model]);
    await h.submit(caller.key, model);
    const [ra, rb] = await Promise.all([h.poll(owner.key, a, [model]), h.poll(owner.key, b, [model])]);
    assert.deepEqual([ra.status, rb.status].sort(), [200, 204]);
  });

  it("does not hand work to a worker that declared itself not ready, and a restart clears it", async () => {
    const owner = await h.account();
    const caller = await h.account();
    const model = unique("model");
    const name = unique("gpu");
    await h.register(owner.key, name, [model]);
    const r = await h.call("POST", `/api/workers/${name}/readiness`, {
      token: owner.key,
      body: { ready: false, reason: "disk_full", evidence: {} },
    });
    assert.equal(r.status, 200);
    await h.submit(caller.key, model);
    assert.equal((await h.poll(owner.key, name, [model])).status, 204);
    // A restarted agent registers again and never says "ready" on its own.
    await h.register(owner.key, name, [model]);
    assert.equal((await h.poll(owner.key, name, [model])).status, 200);
  });

  it("requeues a job whose worker went silent, and fails it after the retries", async () => {
    const owner = await h.account();
    const caller = await h.account();
    const model = unique("model");
    const name = unique("gpu");
    await h.register(owner.key, name, [model]);
    const job = (await (await h.submit(caller.key, model)).json()) as { id: string };
    for (let attempt = 0; attempt < 3; attempt++) {
      h.resetClock();
      assert.equal((await h.poll(owner.key, name, [model])).status, 200);
      h.shiftClock(200_000 * (attempt + 1));
      h.running.hub.sweep();
    }
    h.resetClock();
    const final = (await (await h.call("GET", `/api/jobs/${job.id}`, { token: caller.key })).json()) as Record<string, unknown>;
    assert.equal(final.status, "failed");
    assert.equal(final.error_code, "worker:lease_expired");
  });

  it("puts a released job back for another worker", async () => {
    const owner = await h.account();
    const caller = await h.account();
    const model = unique("model");
    const a = unique("gpu");
    const b = unique("gpu");
    await h.register(owner.key, a, [model]);
    await h.register(owner.key, b, [model]);
    const job = (await (await h.submit(caller.key, model)).json()) as { id: string };
    assert.equal((await h.poll(owner.key, a, [model])).status, 200);
    const rel = await h.call("POST", `/api/jobs/${job.id}/release?worker_id=${a}`, { token: owner.key, body: { reason: "no key" } });
    assert.equal(rel.status, 200);
    const res = await h.poll(owner.key, b, [model]);
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { job_id: string }).job_id, job.id);
  });

  it("records a worker's failure as its own claim, never as a verdict on anyone else", async () => {
    const owner = await h.account();
    const caller = await h.account();
    const model = unique("model");
    const name = unique("gpu");
    await h.register(owner.key, name, [model]);
    const job = (await (await h.submit(caller.key, model)).json()) as { id: string };
    await h.poll(owner.key, name, [model]);
    await h.call("POST", `/api/jobs/${job.id}/fail?worker_id=${name}`, { token: owner.key, body: { error: "OOM", error_code: "oom" } });
    const final = (await (await h.call("GET", `/api/jobs/${job.id}`, { token: caller.key })).json()) as Record<string, unknown>;
    assert.equal(final.status, "failed");
    assert.equal(final.error_code, "worker:oom");
  });

  it("answers a late /complete on a cancelled job as already finalized", async () => {
    const owner = await h.account();
    const caller = await h.account();
    const model = unique("model");
    const name = unique("gpu");
    await h.register(owner.key, name, [model]);
    const job = (await (await h.submit(caller.key, model)).json()) as { id: string };
    await h.poll(owner.key, name, [model]);
    await h.call("POST", `/api/jobs/${job.id}/cancel`, { token: caller.key });
    const res = await h.call("POST", `/api/jobs/${job.id}/complete?worker_id=${name}`, { token: owner.key, body: { result_text: "late" } });
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { already_finalized: boolean }).already_finalized, true);
  });

  it("refuses a result from a worker that does not hold the claim", async () => {
    const owner = await h.account();
    const caller = await h.account();
    const model = unique("model");
    const a = unique("gpu");
    const b = unique("gpu");
    await h.register(owner.key, a, [model]);
    await h.register(owner.key, b, [model]);
    const job = (await (await h.submit(caller.key, model)).json()) as { id: string };
    await h.poll(owner.key, a, [model]);
    const res = await h.call("POST", `/api/jobs/${job.id}/complete?worker_id=${b}`, { token: owner.key, body: { result_text: "x" } });
    assert.equal(res.status, 403);
  });

  it("keeps diagnostics and reports exactly how many", async () => {
    const owner = await h.account();
    const name = unique("gpu");
    await h.register(owner.key, name, ["m"]);
    const res = await h.call("POST", `/api/workers/${name}/diagnostics`, {
      token: owner.key,
      body: { reports: [{ job_id: "a", error_code: "oom" }, { job_id: "b", error_code: "oom" }] },
    });
    assert.deepEqual(await res.json(), { stored: 2 });
  });

  it("does not show another account's job, even by id", async () => {
    const owner = await h.account();
    const other = await h.account();
    const job = (await (await h.submit(owner.key, unique("model"))).json()) as { id: string };
    assert.equal((await h.call("GET", `/api/jobs/${job.id}`, { token: other.key })).status, 404);
  });

  it("lists the owner's machines with online, and says nobody is paid", async () => {
    const owner = await h.account();
    const name = unique("gpu");
    await h.register(owner.key, name, ["m"]);
    const body = (await (await h.call("GET", "/api/workers/mine", { token: owner.key })).json()) as { workers: Record<string, unknown>[] };
    assert.equal(body.workers.length, 1);
    assert.equal(body.workers[0].online, true);
    assert.equal(body.workers[0].payable, false);
  });

  it("answers /health with no key", async () => {
    const res = await h.call("GET", "/health");
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.status, "ok");
    assert.equal(body.pool, "selfhost");
  });
});
