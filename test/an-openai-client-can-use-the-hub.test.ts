/**
 * A text model served by any worker on the hub is reachable as an OpenAI
 * chat endpoint: the call waits for the worker and answers in OpenAI's shape.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { unique, useHub } from "./helpers.ts";

const h = useHub();

/** A worker that answers one text turn the way the agent does. */
async function answerOnce(key: string, name: string, model: string, answer: string): Promise<Record<string, unknown>> {
  const res = await h.poll(key, name, [model], 10);
  assert.equal(res.status, 200);
  const work = (await res.json()) as { job_id: string; params: Record<string, unknown> };
  await h.call("POST", `/api/jobs/${work.job_id}/complete?worker_id=${name}`, {
    token: key,
    body: { result_text: answer, metadata: { output_metrics: { token_in: 11, token_out: 3 } } },
  });
  return work.params;
}

describe("an OpenAI client can use the hub", () => {
  it("lists the text models workers serve, and answers a turn", async () => {
    const owner = await h.account();
    const caller = await h.account();
    const model = unique("qwen");
    const gpu = unique("gpu");
    await h.register(owner.key, gpu, [model, "flux-schnell"], [model]);

    const models = (await (await h.call("GET", "/v1/models", { token: caller.key })).json()) as { data: { id: string }[] };
    assert.deepEqual(models.data.map((m) => m.id), [model]);

    const worker = answerOnce(owner.key, gpu, model, "Paris.");
    const res = await h.call("POST", "/v1/chat/completions", {
      token: caller.key,
      body: { model, messages: [{ role: "user", content: "Capital of France?" }], max_tokens: 20 },
    });
    const params = await worker;
    assert.equal(res.status, 200);
    const body = (await res.json()) as { choices: { message: { content: string } }[]; usage: Record<string, number> };
    assert.equal(body.choices[0].message.content, "Paris.");
    assert.deepEqual(body.usage, { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 });
    assert.equal(params.max_tokens, 20);
  });

  it("says at once when nobody serves the model", async () => {
    const caller = await h.account();
    const res = await h.call("POST", "/v1/chat/completions", {
      token: caller.key,
      body: { model: unique("absent"), messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(res.status, 503);
    assert.equal(((await res.json()) as { error: { code: string } }).error.code, "no_worker");
  });

  it("refuses a stream instead of hanging the client", async () => {
    const caller = await h.account();
    const res = await h.call("POST", "/v1/chat/completions", {
      token: caller.key,
      body: { model: "m", stream: true, messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as { error: { code: string } }).error.code, "stream_unsupported");
  });

  it("applies the same text-turn checks on the async door", async () => {
    const caller = await h.account();
    const res = await h.submit(caller.key, "m", { messages: [{ role: "user", content: "hi" }], max_tokens: 10_000_000 }, "llm");
    assert.equal(res.status, 400);
  });
});
