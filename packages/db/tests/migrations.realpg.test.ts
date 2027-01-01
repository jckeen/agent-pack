/**
 * Applies the migrations to a real PostgreSQL server (#300).
 *
 * The rest of this suite uses a fake client, so nothing else notices SQL that
 * Postgres refuses. Needs a server where the role may create databases; each
 * case gets its own scratch database, dropped afterwards:
 *
 *   AGENTPACK_TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres \
 *     pnpm --filter @agentpack/db test
 *
 * Skipped when the variable is unset. CI sets it in the `migrations` job.
 */

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";

import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { closeAllPools, getDb, type Database } from "../src/client.js";
import { listPacks } from "../src/index.js";
import { packs, publishers } from "../src/schema/index.js";

const SERVER_URL = process.env["AGENTPACK_TEST_DATABASE_URL"];
const REPO_ROOT = path.resolve(__dirname, "../../..");
const MIGRATIONS = path.resolve(__dirname, "../migrations");

describe.skipIf(!SERVER_URL)("migrations on a real PostgreSQL server", () => {
  let admin: postgres.Sql;
  const created: string[] = [];

  async function scratchDb(): Promise<{ db: Database; url: string }> {
    const name = `agentpack_migrations_${randomBytes(6).toString("hex")}`;
    await admin.unsafe(`CREATE DATABASE "${name}"`);
    created.push(name);
    const url = new URL(SERVER_URL!);
    url.pathname = `/${name}`;
    return { db: getDb(url.href)!, url: url.href };
  }

  beforeAll(() => {
    admin = postgres(SERVER_URL!, { max: 1, onnotice: () => {} });
  });

  afterEach(async () => {
    await closeAllPools();
    for (const name of created.splice(0)) await admin.unsafe(`DROP DATABASE "${name}"`);
  });

  afterAll(async () => {
    await admin.end();
  });

  async function expectSearchToWork(db: Database): Promise<void> {
    const [publisher] = await db
      .insert(publishers)
      .values({ slug: "acme", displayName: "Acme" })
      .returning({ id: publishers.id });
    const publisherId = publisher!.id;
    await db.insert(packs).values([
      {
        publisherId,
        slug: "tagged",
        name: "Alpha",
        description: "First",
        tags: ["Code Review", "testing", 'it\'s "quoted"', ""],
      },
      { publisherId, slug: "untagged", name: "Beta", description: "Second" },
    ]);

    const slugsFor = async (search: string): Promise<string[]> =>
      (await listPacks(db, { search })).packs.map((p) => p.slug);

    expect(await slugsFor("alpha")).toEqual(["tagged"]);
    expect(await slugsFor("second")).toEqual(["untagged"]);
    // Tags are lowercased and stemmed like the other fields.
    expect(await slugsFor("reviews")).toEqual(["tagged"]);
    expect(await slugsFor("tests")).toEqual(["tagged"]);
    expect(await slugsFor("quoted")).toEqual(["tagged"]);
    expect(await slugsFor("nothing")).toEqual([]);
  }

  it("applies the drizzle journal to an empty database", async () => {
    const { db } = await scratchDb();
    await migrate(db, { migrationsFolder: MIGRATIONS });
    await expectSearchToWork(db);
  });

  it("`pnpm seed:import` fills a migrated database, once", async () => {
    const { db, url } = await scratchDb();
    await migrate(db, { migrationsFolder: MIGRATIONS });
    const seedImport = async (): Promise<string> =>
      (
        await promisify(execFile)("pnpm", ["seed:import"], {
          cwd: REPO_ROOT,
          env: { ...process.env, DATABASE_URL: url },
        })
      ).stdout;

    expect(await seedImport()).toMatch(/seed-import: [1-9]\d* inserted, 0 skipped/);
    expect(await seedImport()).toMatch(/seed-import: 0 inserted, [1-9]\d* skipped/);
  }, 60_000);

  it("applies the hand-written files, then the later journal entries", async () => {
    const { db, url } = await scratchDb();
    const client = postgres(url, { max: 1, onnotice: () => {} });
    const files = (await fs.readdir(MIGRATIONS))
      .filter((f) => f.endsWith(".sql") && !f.startsWith("0003_")) // 0003 restates 0000 + 0002
      .sort();
    try {
      for (const file of files) {
        await client.unsafe(await fs.readFile(path.join(MIGRATIONS, file), "utf8"));
      }
    } finally {
      await client.end();
    }
    await expectSearchToWork(db);
  });
});
