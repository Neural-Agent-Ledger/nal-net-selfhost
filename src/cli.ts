/**
 * Accounts from the command line, on the same database the server uses, with
 * no HTTP and no admin token: whoever can read DATA_DIR already owns the hub.
 *
 *     node src/cli.ts add "Artem's box" [--priority 1] [--jobs-per-day -1] ...
 *     node src/cli.ts list
 *     node src/cli.ts set <account_id> [--disabled true] [--max-active 8] ...
 *     node src/cli.ts rotate-key <account_id>
 *     node src/cli.ts admin-token
 *
 * In Docker: `docker compose exec hub node src/cli.ts add "my gpu"`.
 */

import { loadConfig } from "./config.ts";
import { Hub, HttpError } from "./hub.ts";
import { resolveAdminToken } from "./server.ts";
import { openSql } from "./store.ts";

const FLAGS: Record<string, string> = {
  "--jobs-per-minute": "jobs_per_minute",
  "--jobs-per-day": "jobs_per_day",
  "--max-active": "max_active",
  "--requests-per-minute": "requests_per_minute",
  "--priority": "priority",
  "--disabled": "disabled",
};

const USAGE = `usage:
  node src/cli.ts add <name> [--priority 0-9] [--jobs-per-minute N] [--jobs-per-day N] [--max-active N] [--requests-per-minute N]
  node src/cli.ts list
  node src/cli.ts set <account_id> [same flags] [--disabled true|false]
  node src/cli.ts rotate-key <account_id>
  node src/cli.ts admin-token
A negative limit is unlimited; "default" puts a limit back to the hub default.`;

function parseFlags(args: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (let i = 0; i < args.length; i += 2) {
    const field = FLAGS[args[i]];
    const raw = args[i + 1];
    if (!field || raw === undefined) throw new Error(`unknown or incomplete flag: ${args[i]}\n\n${USAGE}`);
    if (field === "disabled") out.disabled = raw === "true";
    else if (raw === "default") out[field] = null;
    else {
      const n = Number.parseInt(raw, 10);
      if (String(n) !== raw) throw new Error(`${args[i]} takes an integer, got ${raw}`);
      out[field] = n;
    }
  }
  return out;
}

/**
 * What the operator pastes on the GPU machine. Without PUBLIC_URL the hub does
 * not know the name other machines reach it by, so the host is a visible
 * placeholder rather than a guess like localhost, which would be wrong on
 * every machine but this one.
 */
export function joinInstructions(publicUrl: string, port: number, key: string): string {
  const url = publicUrl || `http://<this-machine>:${port}`;
  return [
    "",
    "The pool key above is shown once. To join a worker to this hub, run on the GPU machine:",
    "",
    "  Linux / macOS shell:",
    `    NAL_NET_FREE_POOL_URL=${url} NAL_NET_FREE_POOL_KEY=${key} python launcher.py start-earn`,
    "",
    "  Windows PowerShell:",
    `    $env:NAL_NET_FREE_POOL_URL="${url}"; $env:NAL_NET_FREE_POOL_KEY="${key}"; python launcher.py start-earn`,
    "",
    "Run it in the worker's folder (github.com/Neural-Agent-Ledger/nal-net-worker, after `python launcher.py install`).",
    "It starts the engine and the agent together. A worker that is also logged in to NAL NET serves both.",
    publicUrl ? "" : "Replace <this-machine> with the address the GPU machine reaches this hub by, or set PUBLIC_URL.",
  ].join("\n");
}

function main(argv: string[]): number {
  const [command, ...rest] = argv;
  const config = loadConfig();
  if (command === "admin-token") {
    console.log(resolveAdminToken(config).token);
    return 0;
  }
  const sql = openSql(config.dbPath);
  try {
    const hub = new Hub(sql, config, null);
    let out: unknown;
    if (command === "add" && rest[0]) out = hub.createAccount({ name: rest[0], ...parseFlags(rest.slice(1)) });
    else if (command === "list") out = hub.listAccounts();
    else if (command === "set" && rest[0]) out = hub.updateAccount(rest[0], parseFlags(rest.slice(1)));
    else if (command === "rotate-key" && rest[0]) out = hub.rotateKey(rest[0]);
    else {
      console.error(USAGE);
      return 2;
    }
    console.log(JSON.stringify(out, null, 2));
    if (out && typeof out === "object" && "api_key" in out && typeof out.api_key === "string") {
      console.error(joinInstructions(config.publicUrl, config.port, out.api_key));
    }
    return 0;
  } catch (err) {
    if (err instanceof HttpError) console.error(JSON.stringify(err.body));
    else console.error(err instanceof Error ? err.message : err);
    return 1;
  } finally {
    sql.close();
  }
}

process.exitCode = main(process.argv.slice(2));
