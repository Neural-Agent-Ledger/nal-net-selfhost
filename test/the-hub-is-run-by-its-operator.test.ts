/**
 * What the person running the hub does with it: start it with no settings,
 * issue keys from the command line, restart it without losing anyone, and
 * turn on per-network limits behind a proxy.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { loadConfig } from "../src/config.ts";
import { startHub } from "../src/server.ts";

function cli(dir: string, ...args: string[]): string {
  return execFileSync(process.execPath, ["src/cli.ts", ...args], {
    env: { ...process.env, DATA_DIR: dir, ADMIN_TOKEN: "" },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

describe("the hub is run by its operator", () => {
  it("generates an admin token on first start, keeps it across a restart, and keeps the accounts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nal-hub-op-"));
    try {
      const config = loadConfig({ DATA_DIR: dir, PORT: "0", HOST: "127.0.0.1" });
      let hub = await startHub(config);
      const tokenFile = join(dir, "admin-token");
      const token = readFileSync(tokenFile, "utf8").trim();
      assert.ok(token.length >= 40);
      if (process.platform !== "win32") assert.equal(statSync(tokenFile).mode & 0o777, 0o600);

      const created = await fetch(`${hub.url}/admin/accounts`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ name: "box" }),
      });
      const key = ((await created.json()) as { api_key: string }).api_key;
      const queued = await fetch(`${hub.url}/api/jobs`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "m", model_class: "image_gen" }),
      });
      const jobId = ((await queued.json()) as { id: string }).id;
      await hub.close();

      hub = await startHub(config);
      assert.equal(readFileSync(tokenFile, "utf8").trim(), token);
      const job = await fetch(`${hub.url}/api/jobs/${jobId}`, { headers: { authorization: `Bearer ${key}` } });
      assert.equal(job.status, 200);
      assert.equal(((await job.json()) as { status: string }).status, "queued");
      await hub.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("issues, lists, pauses and rotates keys from the command line", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nal-hub-cli-"));
    try {
      const added = JSON.parse(cli(dir, "add", "my gpu", "--priority", "1", "--jobs-per-day", "-1"));
      assert.match(added.api_key, /^nfp_/);
      assert.equal(added.priority, 1);
      const listed = JSON.parse(cli(dir, "list"));
      assert.equal(listed.accounts.length, 1);
      assert.equal(JSON.stringify(listed).includes(added.api_key), false, "a key is shown once, never listed");

      const hub = await startHub(loadConfig({ DATA_DIR: dir, PORT: "0", HOST: "127.0.0.1" }));
      try {
        const ok = await fetch(`${hub.url}/api/account`, { headers: { authorization: `Bearer ${added.api_key}` } });
        assert.equal(ok.status, 200);
        // While the server runs: the CLI shares the database file.
        cli(dir, "set", added.account_id, "--disabled", "true");
        const paused = await fetch(`${hub.url}/api/account`, { headers: { authorization: `Bearer ${added.api_key}` } });
        assert.equal(paused.status, 403);
        cli(dir, "set", added.account_id, "--disabled", "false");
        const rotated = JSON.parse(cli(dir, "rotate-key", added.account_id));
        assert.equal((await fetch(`${hub.url}/api/account`, { headers: { authorization: `Bearer ${added.api_key}` } })).status, 401);
        assert.equal((await fetch(`${hub.url}/api/account`, { headers: { authorization: `Bearer ${rotated.api_key}` } })).status, 200);
        assert.equal(cli(dir, "admin-token").trim(), readFileSync(join(dir, "admin-token"), "utf8").trim());
      } finally {
        await hub.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prints the exact command that joins a worker with the new key", () => {
    const dir = mkdtempSync(join(tmpdir(), "nal-hub-join-"));
    try {
      const run = (env: Record<string, string>) =>
        spawnSync(process.execPath, ["src/cli.ts", "add", "box"], {
          env: { ...process.env, DATA_DIR: dir, ADMIN_TOKEN: "", PUBLIC_URL: "", PORT: "", ...env },
          encoding: "utf8",
        });
      const behindProxy = run({ PUBLIC_URL: "https://hub.example.org" });
      assert.equal(behindProxy.status, 0, behindProxy.stderr);
      const key = (JSON.parse(behindProxy.stdout) as { api_key: string }).api_key;
      assert.match(behindProxy.stderr, new RegExp(`NAL_NET_FREE_POOL_URL=https://hub\\.example\\.org(\\s|$)`, "m"));
      assert.match(behindProxy.stderr, new RegExp(`NAL_NET_FREE_POOL_KEY=${key}(\\s|$)`, "m"));
      assert.match(behindProxy.stderr, /python -m worker_agent --free-only/);
      // Windows users get a line they can paste into PowerShell, too.
      assert.match(behindProxy.stderr, new RegExp(`\\$env:NAL_NET_FREE_POOL_KEY="${key}"`));

      const bare = run({ PORT: "9123" });
      assert.match(bare.stderr, /NAL_NET_FREE_POOL_URL=http:\/\/<this-machine>:9123(\s|$)/m, "no PUBLIC_URL: the port is real, the host is a placeholder");

      const list = spawnSync(process.execPath, ["src/cli.ts", "list"], { env: { ...process.env, DATA_DIR: dir }, encoding: "utf8" });
      assert.equal(list.stderr.includes("worker_agent"), false, "only a new key gets join instructions");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("limits one network behind a trusted proxy header, and ignores the header when not told to trust it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nal-hub-net-"));
    const post = (url: string, key: string, ip: string) =>
      fetch(`${url}/api/jobs`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "x-forwarded-for": ip },
        body: JSON.stringify({ model: "m", model_class: "image_gen" }),
      });
    try {
      const a = JSON.parse(cli(dir, "add", "a", "--max-active", "-1")).api_key as string;
      const b = JSON.parse(cli(dir, "add", "b", "--max-active", "-1")).api_key as string;
      const trusted = await startHub(
        loadConfig({ DATA_DIR: dir, PORT: "0", HOST: "127.0.0.1", NETWORK_JOBS_PER_MINUTE: "2", CLIENT_IP_HEADER: "x-forwarded-for" }),
      );
      try {
        assert.equal((await post(trusted.url, a, "2001:db8:1:2::5")).status, 200);
        assert.equal((await post(trusted.url, b, "2001:db8:1:2::9, 10.0.0.1")).status, 200);
        const third = await post(trusted.url, a, "2001:db8:1:2:abcd::1");
        assert.equal(third.status, 429, "same /64, another account");
        assert.equal(((await third.json()) as { error: { code: string } }).error.code, "network_jobs_per_minute");
        assert.equal((await post(trusted.url, a, "203.0.113.7")).status, 200, "another network");
      } finally {
        await trusted.close();
      }
      const naive = await startHub(loadConfig({ DATA_DIR: dir, PORT: "0", HOST: "127.0.0.1", NETWORK_JOBS_PER_MINUTE: "1" }));
      try {
        // Without CLIENT_IP_HEADER the socket decides: every forged header is still 127.0.0.1.
        assert.equal((await post(naive.url, a, "198.51.100.1")).status, 200);
        assert.equal((await post(naive.url, b, "198.51.100.2")).status, 429);
      } finally {
        await naive.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a malformed setting at start instead of running with a guess", () => {
    assert.throws(() => loadConfig({ JOBS_PER_DAY: "lots" }), /JOBS_PER_DAY/);
    assert.throws(() => loadConfig({ PUBLIC_URL: "hub.example.org/path" }), /PUBLIC_URL/);
  });
});
