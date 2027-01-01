import { NextResponse } from "next/server";

import { createDeviceCode } from "@/lib/cli-auth-store";
import { clientKey, hit, tooManyRequests } from "@/lib/rate-limit";

export async function POST(req: Request): Promise<Response> {
  // Throttle device-code minting per IP. Best-effort and per-instance on
  // serverless (see lib/rate-limit.ts) — narrows, not eliminates, flooding.
  const rl = hit(clientKey(req, "auth-init"), 20, 60_000);
  if (!rl.allowed) return tooManyRequests(rl);
  const entry = createDeviceCode();
  // Without NEXT_PUBLIC_REGISTRY_URL only the path: the CLI knows the host.
  const base = process.env.NEXT_PUBLIC_REGISTRY_URL?.replace(/\/+$/, "") ?? "";
  return NextResponse.json({
    deviceCode: entry.deviceCode,
    userCode: entry.userCode,
    verificationUrl: `${base}/cli/auth`,
    expiresAt: new Date(entry.expiresAt).toISOString(),
    interval: 5,
  });
}
