/**
 * In-memory device-code store for `agentpack login`. Phase 3 uses a Map keyed
 * by device code with a 15-minute TTL. Phase 6 will swap this for a Redis-
 * backed store so multi-instance deployments share state.
 */

import { randomBytes } from "node:crypto";

const TTL_MS = 15 * 60 * 1000;

interface ApprovingUser {
  userId: string;
  username: string;
  publisherSlugs: string[];
}

interface DeviceCodeEntry {
  deviceCode: string;
  userCode: string;
  expiresAt: number;
  approvedTokenForUser?: ApprovingUser & { token: string };
}

const byDeviceCode = new Map<string, DeviceCodeEntry>();
const byUserCode = new Map<string, string>(); // userCode → deviceCode

function gc(): void {
  const now = Date.now();
  for (const [code, entry] of byDeviceCode) {
    if (entry.expiresAt < now) {
      byDeviceCode.delete(code);
      byUserCode.delete(entry.userCode);
    }
  }
}

export function createDeviceCode(): DeviceCodeEntry {
  gc();
  const deviceCode = randomBytes(16).toString("hex");
  // 64 bits of entropy (was 32). The device-code approve endpoint binds the
  // APPROVER's identity to whoever holds the matching userCode, so a guessable
  // code lets an attacker fixate a victim's CLI session onto the attacker's
  // token. Entropy + the approve-route rate limiter together make enumeration
  // infeasible (backend-architect HIGH #3). Grouped for human readability.
  const raw = randomBytes(8).toString("hex").toUpperCase();
  const userCode = `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}`;
  const entry: DeviceCodeEntry = {
    deviceCode,
    userCode,
    expiresAt: Date.now() + TTL_MS,
  };
  byDeviceCode.set(deviceCode, entry);
  byUserCode.set(userCode, deviceCode);
  return entry;
}

/**
 * Canonical form of a typed user code, or null if it can't be one. People type
 * the code by hand, so case, spaces and dashes don't matter.
 */
function normalizeUserCode(input: string): string | null {
  const hex = input.replace(/[\s-]/g, "").toUpperCase();
  if (!/^[0-9A-F]{16}$/.test(hex)) return null;
  return hex.match(/.{4}/g)!.join("-");
}

export interface UserCodeClaim {
  /** Hand the token to the waiting CLI. */
  complete(token: string, user: ApprovingUser): void;
  /** Undo the claim so the code can be approved again. */
  release(): void;
}

/**
 * Take a pending user code out of circulation. Each code can be claimed once:
 * a second approval, from the same account or another, gets null. Claiming
 * before the token is saved means the CLI never receives a token that failed to
 * save, and a wrong code never creates one.
 */
export function claimUserCode(input: string): UserCodeClaim | null {
  gc();
  const userCode = normalizeUserCode(input);
  const deviceCode = userCode && byUserCode.get(userCode);
  const entry = deviceCode && byDeviceCode.get(deviceCode);
  if (!entry) return null;
  byUserCode.delete(entry.userCode);
  return {
    complete(token, user) {
      entry.approvedTokenForUser = { token, ...user };
    },
    release() {
      byUserCode.set(entry.userCode, entry.deviceCode);
    },
  };
}

export function pollDeviceCode(deviceCode: string):
  | { status: "pending" }
  | {
      status: "complete";
      token: string;
      user: { id: string; username: string; publisherSlugs: string[] };
    }
  | { status: "expired" } {
  gc();
  const entry = byDeviceCode.get(deviceCode);
  if (!entry) return { status: "expired" };
  if (entry.expiresAt < Date.now()) {
    byDeviceCode.delete(deviceCode);
    byUserCode.delete(entry.userCode);
    return { status: "expired" };
  }
  if (!entry.approvedTokenForUser) {
    return { status: "pending" };
  }
  // One-shot: consume the approval.
  byDeviceCode.delete(deviceCode);
  byUserCode.delete(entry.userCode);
  return {
    status: "complete",
    token: entry.approvedTokenForUser.token,
    user: {
      id: entry.approvedTokenForUser.userId,
      username: entry.approvedTokenForUser.username,
      publisherSlugs: entry.approvedTokenForUser.publisherSlugs,
    },
  };
}
