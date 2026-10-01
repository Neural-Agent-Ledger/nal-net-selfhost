/**
 * Who is asking. A self-hosted hub knows one kind of caller: the holder of a
 * pool key (`nfp_...`) its admin issued. Only the key's SHA-256 is stored; the
 * key itself is shown once, when it is created, and never again.
 *
 * There is no account service behind this hub and no call goes anywhere: the
 * key table in the hub's own database is the whole of authentication.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const KEY_PREFIX = "nfp_";

export type Identity = { accountId: string; via: "pool_key" };

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function newPoolKey(): string {
  return KEY_PREFIX + randomBytes(32).toString("base64url");
}

export function newAdminToken(): string {
  return randomBytes(32).toString("base64url");
}

export function bearerOf(header: string | null | undefined): string | null {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header || "");
  return match ? match[1] : null;
}

/** Constant-time for equal lengths; the length itself is not a secret here. */
export function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}
