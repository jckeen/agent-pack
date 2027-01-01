/**
 * Server actions behind the `/tokens` page. They must enforce what the
 * `/api/tokens` routes enforce: a form field is as forgeable as a JSON body.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const state: { inserted: unknown[] } = { inserted: [] };

vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`redirect:${to}`);
  },
}));
vi.mock("@/lib/auth", () => ({
  auth: async () => ({ user: { id: "u1" }, publisherSlugs: ["acme"] }),
}));
vi.mock("@/lib/db", () => ({
  getDb: () => ({
    insert: () => ({
      values: async (row: unknown) => {
        state.inserted.push(row);
      },
    }),
  }),
  apiTokens: {},
}));

import { createTokenAction } from "@/app/(authed)/tokens/actions";

function form(scopes: string[]): FormData {
  const data = new FormData();
  data.set("name", "ci");
  for (const scope of scopes) data.append("scopes", scope);
  return data;
}

beforeEach(() => {
  state.inserted = [];
});

describe("createTokenAction", () => {
  it("refuses a scope the user may not grant, and saves nothing", async () => {
    await expect(createTokenAction(form(["read:packs", "admin:registry"]))).rejects.toThrow(
      "redirect:/tokens?error=scope_not_grantable",
    );
    expect(state.inserted).toEqual([]);
  });

  it("creates a token with ordinary scopes", async () => {
    await expect(createTokenAction(form(["publish:packs"]))).rejects.toThrow(
      /^redirect:\/tokens\?created=agp_live_/,
    );
    expect(state.inserted).toMatchObject([{ userId: "u1", scopes: ["publish:packs"] }]);
  });
});
