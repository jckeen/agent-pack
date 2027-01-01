/**
 * `/cli/auth` — the browser half of `agentpack login`.
 *
 * The code is never prefilled from the URL: having to copy it from your own
 * terminal is what makes a code sent by someone else stand out.
 */

import { eq } from "drizzle-orm";

import { auth, signIn } from "@/lib/auth";
import { getDb, users } from "@/lib/db";

import { ApproveForm } from "./ApproveForm";

// A build without DATABASE_URL would otherwise prerender the "not set up" page
// and serve it even once the database is configured.
export const dynamic = "force-dynamic";

async function signInAction(): Promise<void> {
  "use server";
  await signIn("github", { redirectTo: "/cli/auth" });
}

export default async function CliAuthPage() {
  const session = await auth();
  const db = getDb();

  if (!db) {
    return (
      <div className="container-page space-y-6">
        <h1 className="h1">Connect the CLI</h1>
        <p className="card border-amber-200 bg-amber-50 text-sm text-amber-800">
          Sign-in is not set up on this registry, so <code>agentpack login</code> can&apos;t
          be completed here.
        </p>
      </div>
    );
  }

  if (!session?.user?.id) {
    return (
      <div className="container-page space-y-6">
        <h1 className="h1">Connect the CLI</h1>
        <p className="text-ink-600">
          Sign in, then enter the code that <code>agentpack login</code> shows in your
          terminal.
        </p>
        <form action={signInAction}>
          <button
            type="submit"
            className="rounded-md bg-ink-900 px-4 py-2 text-sm font-semibold text-white shadow-soft hover:bg-ink-800"
          >
            Sign in with GitHub
          </button>
        </form>
      </div>
    );
  }

  const [user] = await db
    .select({ username: users.username })
    .from(users)
    .where(eq(users.id, session.user.id))
    .limit(1);
  const account = user?.username ?? session.user.name ?? session.user.email;

  return (
    <div className="container-page max-w-xl space-y-6">
      <header className="space-y-2">
        <h1 className="h1">Connect the CLI</h1>
        <p className="text-ink-600">
          Signed in as <span className="font-medium">{account}</span>. Approving lets that
          terminal read packs and publish packs as you, until you revoke it under{" "}
          <a className="underline" href="/tokens">
            API tokens
          </a>
          .
        </p>
      </header>
      <ApproveForm />
      <p className="text-sm text-ink-600">
        Only enter a code from a terminal where you just ran <code>agentpack login</code>.
        If someone sent you a code, don&apos;t enter it: they would be able to publish as
        you.
      </p>
    </div>
  );
}
