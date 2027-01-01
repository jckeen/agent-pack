import { describe, expect, it } from "vitest";

import { getTableColumns } from "drizzle-orm";

import { users } from "@agentpack/db/schema";

import { githubProfileToUser } from "@/lib/github-profile";

describe("githubProfileToUser", () => {
  it("fills every users column the database requires", () => {
    const user: Record<string, unknown> = githubProfileToUser({ id: 4242, login: "octo" });
    const required = Object.entries(getTableColumns(users))
      .filter(([, column]) => column.notNull && !column.hasDefault)
      .map(([name]) => name);
    expect(required).toContain("githubId");
    for (const name of required) expect(user[name], name).toBeTruthy();
    expect(user).toMatchObject({ githubId: "4242", username: "octo", email: null });
  });
});
