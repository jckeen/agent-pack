"use client";

import { useState, type FormEvent } from "react";

const ERRORS: Record<string, string> = {
  invalid_user_code:
    "That code is wrong, expired, or already used. Check it against your terminal, or run `agentpack login` again for a new one.",
  unauthorized: "Your sign-in has expired. Reload this page and sign in again.",
  rate_limited: "Too many attempts. Wait a minute, then try again.",
};
const FALLBACK_ERROR = "The registry could not approve this code. Try again in a moment.";

type State = { step: "enter"; error?: string } | { step: "sending" } | { step: "approved" };

async function approve(userCode: string): Promise<State> {
  try {
    // JSON, same-origin: what the route's CSRF guard requires.
    const res = await fetch("/api/cli/auth/approve", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userCode }),
    });
    if (res.ok) return { step: "approved" };
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    return { step: "enter", error: ERRORS[body?.error ?? ""] ?? FALLBACK_ERROR };
  } catch {
    return { step: "enter", error: FALLBACK_ERROR };
  }
}

export function ApproveForm() {
  const [code, setCode] = useState("");
  const [state, setState] = useState<State>({ step: "enter" });

  async function onSubmit(event: FormEvent): Promise<void> {
    event.preventDefault();
    setState({ step: "sending" });
    setState(await approve(code));
  }

  if (state.step === "approved") {
    return (
      <div
        role="status"
        className="card border-emerald-200 bg-emerald-50 text-sm text-emerald-700"
      >
        Approved. Go back to your terminal; it finishes signing in within a few seconds.
      </div>
    );
  }

  const error = state.step === "enter" ? state.error : undefined;
  return (
    <form onSubmit={onSubmit} className="card space-y-4">
      <div>
        <label htmlFor="user-code" className="block text-sm font-medium text-ink-700">
          Code from your terminal
        </label>
        <input
          id="user-code"
          value={code}
          onChange={(e) => setCode(e.target.value)}
          required
          autoFocus
          autoComplete="off"
          spellCheck={false}
          maxLength={40}
          placeholder="XXXX-XXXX-XXXX-XXXX"
          aria-invalid={error !== undefined}
          aria-describedby={error ? "user-code-error" : undefined}
          className="mt-1 block w-full rounded-md border border-ink-200 px-3 py-2 font-mono text-sm uppercase shadow-xs placeholder:normal-case focus:border-ink-400 focus:outline-hidden"
        />
      </div>
      {error ? (
        <p id="user-code-error" role="alert" className="text-sm text-red-700">
          {error}
        </p>
      ) : null}
      <button
        type="submit"
        disabled={state.step === "sending"}
        className="rounded-md bg-ink-900 px-4 py-2 text-sm font-semibold text-white shadow-soft hover:bg-ink-800 disabled:opacity-50"
      >
        {state.step === "sending" ? "Approving…" : "Approve"}
      </button>
    </form>
  );
}
