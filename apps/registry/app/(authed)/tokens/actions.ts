"use server";

import { redirect } from "next/navigation";
import { and, eq } from "drizzle-orm";

import { TOKEN_SCOPES } from "@agentpack/core";

import { auth } from "@/lib/auth";
import { apiTokens, getDb } from "@/lib/db";
import { evictBearerTokenBySha, findUngrantableScope, generateToken } from "@/lib/tokens";

export async function createTokenAction(formData: FormData): Promise<void> {
  const session = await auth();
  if (!session?.user?.id) {
    redirect("/tokens?error=unauthorized");
  }
  const db = getDb();
  if (!db) {
    redirect("/tokens?error=db_unconfigured");
  }
  const name = String(formData.get("name") ?? "").trim();
  if (!name) {
    redirect("/tokens?error=name_required");
  }
  const scopes = formData
    .getAll("scopes")
    .map((s) => String(s))
    .filter((s) => (TOKEN_SCOPES as readonly string[]).includes(s));
  if (scopes.length === 0) {
    redirect("/tokens?error=scopes_required");
  }
  // Same gate as POST /api/tokens: a listed scope is not always a grantable one.
  if (findUngrantableScope(scopes, session.publisherSlugs ?? [])) {
    redirect("/tokens?error=scope_not_grantable");
  }
  const { token, prefix, sha256 } = generateToken();
  await db.insert(apiTokens).values({
    userId: session.user.id,
    publisherId: null,
    name,
    tokenPrefix: prefix,
    tokenSha256: sha256,
    scopes,
  });
  // Plaintext token included in redirect URL — acceptable for MVP since this
  // is the user's own session and they're instructed to copy immediately.
  // The token has 128 bits of entropy and is shown ONCE; refreshing the page
  // drops it.
  redirect(
    `/tokens?created=${encodeURIComponent(token)}&prefix=${encodeURIComponent(prefix)}`,
  );
}

export async function revokeTokenAction(formData: FormData): Promise<void> {
  const session = await auth();
  if (!session?.user?.id) {
    redirect("/tokens?error=unauthorized");
  }
  const db = getDb();
  if (!db) {
    redirect("/tokens?error=db_unconfigured");
  }
  const id = String(formData.get("id") ?? "").trim();
  if (!id) {
    redirect("/tokens?error=id_required");
  }
  const [revoked] = await db
    .update(apiTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(apiTokens.id, id), eq(apiTokens.userId, session.user.id)))
    .returning({ tokenSha256: apiTokens.tokenSha256 });
  if (revoked) evictBearerTokenBySha(revoked.tokenSha256);
  redirect("/tokens?revoked=1");
}
