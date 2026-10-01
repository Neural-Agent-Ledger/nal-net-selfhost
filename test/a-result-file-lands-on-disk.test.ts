/**
 * A video or an image is uploaded by the worker holding the claim to the URL
 * the hub hands it, streamed to disk, and read back by anyone with the link.
 * The agent streams with chunked encoding, so the length is often unknown.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { unique, useHub } from "./helpers.ts";

const h = useHub({ MAX_UPLOAD_MB: "1" });
afterEach(() => h.resetClock());

async function claimed(): Promise<{ owner: { key: string }; caller: { key: string }; gpu: string; jobId: string }> {
  const owner = await h.account();
  const caller = await h.account();
  const model = unique("m");
  const gpu = unique("gpu");
  await h.register(owner.key, gpu, [model]);
  const job = (await (await h.submit(caller.key, model)).json()) as { id: string };
  await h.poll(owner.key, gpu, [model]);
  return { owner, caller, gpu, jobId: job.id };
}

/** A raw PUT through a path `fetch` would normalise. */
function rawPut(path: string, body: string): Promise<number> {
  const url = new URL(h.running.url);
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: url.hostname, port: url.port, path, method: "PUT" }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end(body);
  });
}

describe("a result file lands on disk", () => {
  it("streams a chunked upload, hands back a link that serves it, and completes with it", async () => {
    const { owner, caller, gpu, jobId } = await claimed();
    const up = (await (await h.call("GET", `/api/jobs/${jobId}/upload-url?worker_id=${gpu}&filename=out.mp4`, { token: owner.key })).json()) as {
      upload_url: string;
      result_url: string;
    };
    assert.ok(up.upload_url.startsWith(h.running.url));
    const payload = Buffer.alloc(300_000, 7);
    const stream = new ReadableStream({
      start(c) {
        for (let i = 0; i < payload.length; i += 65_536) c.enqueue(payload.subarray(i, i + 65_536));
        c.close();
      },
    });
    const put = await fetch(up.upload_url, { method: "PUT", body: stream, headers: { "content-type": "video/mp4" }, duplex: "half" } as RequestInit);
    assert.equal(put.status, 200);

    await h.call("POST", `/api/jobs/${jobId}/complete?worker_id=${gpu}`, { token: owner.key, body: { result_url: up.result_url } });
    const result = await h.call("GET", `/api/jobs/${jobId}/result`, { token: caller.key });
    assert.equal(result.status, 302);
    const got = await fetch(result.headers.get("location") as string);
    assert.equal(got.status, 200);
    assert.equal(got.headers.get("content-type"), "video/mp4");
    assert.ok(Buffer.from(await got.arrayBuffer()).equals(payload));
  });

  it("refuses an upload with a wrong token, and after the job is finished", async () => {
    const { owner, gpu, jobId } = await claimed();
    const up = (await (await h.call("GET", `/api/jobs/${jobId}/upload-url?worker_id=${gpu}`, { token: owner.key })).json()) as { upload_url: string };
    const forged = up.upload_url.replace(/\/files\/([^/]+)\/[^/]+\//, "/files/$1/0000/");
    assert.equal((await fetch(forged, { method: "PUT", body: "x" })).status, 403);
    await h.call("POST", `/api/jobs/${jobId}/complete?worker_id=${gpu}`, { token: owner.key, body: { result_text: "done" } });
    assert.equal((await fetch(up.upload_url, { method: "PUT", body: "late" })).status, 403);
  });

  it("refuses a file over the cap, whether its length is declared or streamed, and keeps nothing", async () => {
    const { owner, gpu, jobId } = await claimed();
    const up = (await (await h.call("GET", `/api/jobs/${jobId}/upload-url?worker_id=${gpu}&filename=big.bin`, { token: owner.key })).json()) as { upload_url: string };
    const big = Buffer.alloc(1024 * 1024 + 10, 1);
    assert.equal((await fetch(up.upload_url, { method: "PUT", body: big })).status, 413);
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new Uint8Array(big));
        c.close();
      },
    });
    assert.equal((await fetch(up.upload_url, { method: "PUT", body: stream, duplex: "half" } as RequestInit)).status, 413);
    assert.equal((await fetch(up.upload_url)).status, 404);
  });

  it("never leaves the files directory, whatever the path says", async () => {
    const { owner, gpu, jobId } = await claimed();
    const up = (await (await h.call("GET", `/api/jobs/${jobId}/upload-url?worker_id=${gpu}&filename=../../hub.sqlite`, { token: owner.key })).json()) as { upload_url: string };
    assert.doesNotMatch(new URL(up.upload_url).pathname, /\.\./);
    const token = new URL(up.upload_url).pathname.split("/")[3];
    assert.equal(await rawPut(`/files/${jobId}/${token}/..%2F..%2Fhub.sqlite`, "x"), 404);
    assert.equal(await rawPut(`/files/${jobId}/${token}/../x`, "x"), 404);
    assert.equal((await fetch(`${h.running.url}/files/..%2F/x/hub.sqlite`)).status, 404);
  });

  it("deletes a finished job's files with its row", async () => {
    const { owner, gpu, jobId } = await claimed();
    const up = (await (await h.call("GET", `/api/jobs/${jobId}/upload-url?worker_id=${gpu}&filename=a.png`, { token: owner.key })).json()) as { upload_url: string; result_url: string };
    await fetch(up.upload_url, { method: "PUT", body: "png" });
    await h.call("POST", `/api/jobs/${jobId}/complete?worker_id=${gpu}`, { token: owner.key, body: { result_url: up.result_url } });
    assert.ok(existsSync(join(h.dir, "files", jobId)));
    h.shiftClock(8 * 86_400_000);
    h.running.hub.sweep();
    assert.equal(existsSync(join(h.dir, "files", jobId)), false);
    assert.equal((await fetch(up.result_url)).status, 404);
  });
});
