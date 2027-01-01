/**
 * Maps a GitHub profile onto the `users` table. The adapter inserts what this
 * returns on a first sign-in, and `github_id` and `username` are NOT NULL, so
 * the provider's default mapping (name, email, image) can't create a user.
 */

import type { users } from "@agentpack/db/schema";

export interface GithubProfile {
  id: number;
  login: string;
  name?: string | null;
  email?: string | null;
  avatar_url?: string | null;
}

type UserColumns = Omit<typeof users.$inferInsert, "id" | "createdAt">;

export function githubProfileToUser(profile: GithubProfile): UserColumns & { id: string } {
  const githubId = String(profile.id);
  return {
    // Auth.js stores this as the account's provider id; the row gets its own uuid.
    id: githubId,
    githubId,
    username: profile.login,
    name: profile.name ?? null,
    email: profile.email ?? null,
    avatarUrl: profile.avatar_url ?? null,
  };
}
