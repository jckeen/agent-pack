import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";

import { claimUserCode } from "@/lib/cli-auth-store";
import { apiTokens, getDb, publisherMembers, publishers, users } from "@/lib/db";
import { generateToken } from "@/lib/tokens";
import { auth } from "@/lib/auth";
import { csrfGuard } from "@/lib/csrf";
import { hit, tooManyRequests } from "@/lib/rate-limit";

export async function POST(req: Request): Promise<Response> {
  // Approving binds a publish-capable token to the caller's account — the
  // highest-value target for a forged request on this surface.
  const csrf = csrfGuard(req);
  if (csrf) return csrf;

  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  // Throttle approve attempts per user — a guessed userCode lets an attacker
  // bind their token to a victim's CLI session, so slow enumeration velocity.
  // Best-effort and per-instance on serverless (see lib/rate-limit.ts); the
  // userCode's own entropy + short TTL is the primary guard.
  const rl = hit(`approve:${session.user.id}`, 10, 60_000);
  if (!rl.allowed) return tooManyRequests(rl);
  const body = (await req.json().catch(() => null)) as { userCode?: unknown } | null;
  if (typeof body?.userCode !== "string" || !body.userCode) {
    return NextResponse.json({ error: "missing_user_code" }, { status: 400 });
  }
  const db = getDb();
  if (!db) {
    return NextResponse.json({ error: "db_unconfigured" }, { status: 503 });
  }

  const { token, prefix, sha256 } = generateToken();

  const u = await db.select().from(users).where(eq(users.id, session.user.id)).limit(1);
  const memberships = await db
    .select({ slug: publishers.slug })
    .from(publisherMembers)
    .innerJoin(publishers, eq(publisherMembers.publisherId, publishers.id))
    .where(eq(publisherMembers.userId, session.user.id));

  // Claim the code BEFORE saving a token. A bad (or guessed) userCode must NOT
  // leave a live, never-delivered token behind: minting before validating
  // accumulated one orphan publish-capable credential per failed approve.
  // (backend-architect H2 / security-reviewer device-auth)
  const claim = claimUserCode(body.userCode);
  if (!claim) {
    return NextResponse.json({ error: "invalid_user_code" }, { status: 404 });
  }

  try {
    await db.insert(apiTokens).values({
      userId: session.user.id,
      name: "agentpack-cli",
      tokenPrefix: prefix,
      tokenSha256: sha256,
      scopes: ["read:packs", "publish:packs"],
    });
  } catch (err) {
    claim.release();
    throw err;
  }
  claim.complete(token, {
    userId: session.user.id,
    username: u[0]?.username ?? session.user.name ?? "user",
    publisherSlugs: memberships.map((m) => m.slug),
  });

  return new Response(null, { status: 204 });
}
