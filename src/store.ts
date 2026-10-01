/**
 * Where the hub keeps things: one SQLite file for the queue, the workers and
 * the accounts, and a directory for result files.
 *
 * Both are synchronous on purpose where it matters. Node runs the hub on one
 * thread, and `node:sqlite` answers without yielding, so a claim (SELECT the
 * oldest queued job, UPDATE it to running) cannot interleave with another
 * worker's claim. That is the whole locking story, and it is why this hub is a
 * single process: two processes on one database would each believe they hold
 * the only thread.
 */

import { createReadStream, createWriteStream, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export type SqlValue = string | number | null;
export type Row = Record<string, SqlValue>;

/** The three questions the hub asks its database. */
export interface Sql {
  /** Run one statement, or several separated by `;` when there are no arguments. */
  run(query: string, ...args: SqlValue[]): void;
  one<T = Row>(query: string, ...args: SqlValue[]): T | null;
  all<T = Row>(query: string, ...args: SqlValue[]): T[];
}

export function openSql(path: string): Sql & { close(): void } {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  // WAL lets the admin CLI read and write while the server is running.
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
  const cache = new Map<string, ReturnType<DatabaseSync["prepare"]>>();
  const prepared = (query: string) => {
    let stmt = cache.get(query);
    if (!stmt) {
      stmt = db.prepare(query);
      cache.set(query, stmt);
    }
    return stmt;
  };
  return {
    run(query, ...args) {
      if (args.length === 0 && query.includes(";")) db.exec(query);
      else prepared(query).run(...args);
    },
    one<T>(query: string, ...args: SqlValue[]): T | null {
      return (prepared(query).get(...args) as T | undefined) ?? null;
    },
    all<T>(query: string, ...args: SqlValue[]): T[] {
      return prepared(query).all(...args) as T[];
    },
    close() {
      db.close();
    },
  };
}

/** Raised when an upload passes the size cap; the server answers 413. */
export class TooLarge extends Error {}

export interface StoredFile {
  size: number;
  contentType: string;
  stream(): Readable;
}

/**
 * Result files on local disk, under `<root>/<job_id>/<upload_token>/<name>`.
 * The key arrives from the URL, so every segment is checked against a closed
 * alphabet before it touches the filesystem: no `..`, no separators.
 */
export class FileStore {
  readonly root: string;

  constructor(root: string) {
    this.root = root;
    mkdirSync(root, { recursive: true });
  }

  static validSegment(segment: string): boolean {
    return /^[A-Za-z0-9._-]{1,128}$/.test(segment) && segment !== "." && segment !== "..";
  }

  private pathOf(jobId: string, token: string, name: string): string {
    for (const s of [jobId, token, name]) {
      if (!FileStore.validSegment(s)) throw new Error(`invalid file key segment: ${JSON.stringify(s)}`);
    }
    return join(this.root, jobId, token, name);
  }

  /** Stream `body` to disk, refusing past `maxBytes`. A refused or broken upload leaves nothing behind. */
  async put(jobId: string, token: string, name: string, body: Readable, contentType: string, maxBytes: number): Promise<number> {
    const path = this.pathOf(jobId, token, name);
    mkdirSync(dirname(path), { recursive: true });
    const partial = `${path}.part`;
    let total = 0;
    const cap = new Transform({
      transform(chunk: Buffer, _enc, done) {
        total += chunk.length;
        if (total > maxBytes) done(new TooLarge());
        else done(null, chunk);
      },
    });
    try {
      await pipeline(body, cap, createWriteStream(partial));
    } catch (err) {
      rmSync(partial, { force: true });
      throw err;
    }
    // Rename only a finished file into place, so a reader never sees half of one.
    renameSync(partial, path);
    writeFileSync(`${path}.meta.json`, JSON.stringify({ contentType }));
    return total;
  }

  get(jobId: string, token: string, name: string): StoredFile | null {
    let path: string;
    try {
      path = this.pathOf(jobId, token, name);
    } catch {
      return null;
    }
    let size: number;
    try {
      const st = statSync(path);
      if (!st.isFile()) return null;
      size = st.size;
    } catch {
      return null;
    }
    let contentType = "application/octet-stream";
    try {
      contentType = JSON.parse(readFileSync(`${path}.meta.json`, "utf8")).contentType || contentType;
    } catch {
      // A file without its sidecar is still the file.
    }
    return { size, contentType, stream: () => createReadStream(path) };
  }

  /** Everything stored for one job; the sweep calls this when the job's row goes. */
  deleteJob(jobId: string): void {
    if (!FileStore.validSegment(jobId)) return;
    rmSync(join(this.root, jobId), { recursive: true, force: true });
  }
}
