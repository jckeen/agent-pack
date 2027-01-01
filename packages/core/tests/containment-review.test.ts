import { execFileSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { exportAgentPlugin } from "../src/exports/exportAgentPlugin.js";
import { exportChat } from "../src/exports/exportChat.js";
import { exportPlugin } from "../src/exports/exportPlugin.js";
import { prepareOutDir, writeContainedFile } from "../src/exports/outputSafety.js";
import { importClaudeCodeDir } from "../src/importer/importClaudeCode.js";

// Regressions from the independent review of the containment sweep (#216).

const EXAMPLE = path.resolve(__dirname, "../../../examples/pr-quality");
const OPTS = { id: "acme.imported", name: "Imported" };
const SECRET = "TOP-SECRET-DO-NOT-PACKAGE";
const SKILL = "---\nname: review\ndescription: Review code.\n---\n\nBody.\n";

let dir: string;
const originalHome = process.env["HOME"];

beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "agentpack-review-")));
});

afterEach(async () => {
  if (originalHome === undefined) delete process.env["HOME"];
  else process.env["HOME"] = originalHome;
  await fs.rm(dir, { recursive: true, force: true });
});

async function write(rel: string, content: string): Promise<string> {
  const abs = path.join(dir, rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content);
  return abs;
}

describe("exporters never delete what they did not write", () => {
  const exporters = { exportPlugin, exportChat, exportAgentPlugin };
  for (const [name, run] of Object.entries(exporters)) {
    it(`${name} refuses a directory that holds the user's own skills`, async () => {
      const mine = await write("skills/mine/SKILL.md", "mine\n");
      const readme = await write("README.md", "# My project\n");
      await expect(run({ source: EXAMPLE, profile: "safe", outDir: dir })).rejects.toThrow(
        /`skills`.*does not look like an earlier export/,
      );
      expect(await fs.readFile(mine, "utf8")).toBe("mine\n");
      expect(await fs.readFile(readme, "utf8")).toBe("# My project\n");
    });
  }

  it("exportPlugin keeps a project's own hooks/ directory", async () => {
    const hook = await write("hooks/useThing.ts", "export const useThing = 1;\n");
    await expect(
      exportPlugin({ source: EXAMPLE, profile: "safe", outDir: dir }),
    ).rejects.toThrow(/`hooks`/);
    expect(await fs.readFile(hook, "utf8")).toContain("useThing");
  });
});

describe("writeContainedFile on unusual existing entries", () => {
  it("does not write into a file shared through a hard link", async () => {
    const outside = await write("outside.txt", "precious\n");
    const { realOut } = await prepareOutDir(path.join(dir, "out"));
    await fs.link(outside, path.join(realOut, "CLAUDE.md"));
    await writeContainedFile(realOut, "CLAUDE.md", "exported\n");
    expect(await fs.readFile(outside, "utf8")).toBe("precious\n");
    expect(await fs.readFile(path.join(realOut, "CLAUDE.md"), "utf8")).toBe("exported\n");
  });

  it.skipIf(process.platform === "win32")("refuses a FIFO instead of hanging", async () => {
    const { realOut } = await prepareOutDir(path.join(dir, "out"));
    execFileSync("mkfifo", [path.join(realOut, "CLAUDE.md")]);
    await expect(writeContainedFile(realOut, "CLAUDE.md", "x")).rejects.toThrow(
      /not a regular file/,
    );
  });
});

describe("links out of ~/.claude", () => {
  beforeEach(() => {
    process.env["HOME"] = dir;
  });

  const importOwn = (rel = ".claude") => importClaudeCodeDir(path.join(dir, rel), OPTS);
  const content = (r: { files: Array<{ content: string }> }) =>
    r.files.map((f) => f.content).join("\n");
  const messages = (r: { warnings: Array<{ message: string }> }) =>
    r.warnings.map((w) => w.message).join("\n");

  for (const target of [
    ".ssh/id_rsa",
    ".aws/credentials",
    ".config/gh/hosts.yml",
    ".netrc",
    ".claude/.credentials.json",
  ]) {
    it(`does not put ~/${target} in the pack when an installed skill links to it`, async () => {
      await write(target, `${SECRET}\n`);
      await write(".claude/skills/review/SKILL.md", SKILL);
      await fs.symlink(
        path.join("../../..", target),
        path.join(dir, ".claude/skills/review/reference.md"),
      );
      const result = await importOwn();
      expect(content(result)).toContain("Body.");
      expect(content(result)).not.toContain(SECRET);
      expect(messages(result)).toMatch(/reference\.md.*credential store/);
    });
  }

  it("does not reach a credential store through a linked directory", async () => {
    await write(".ssh/id_rsa", `${SECRET}\n`);
    await write(".claude/skills/review/SKILL.md", SKILL);
    await fs.symlink("../../../.ssh", path.join(dir, ".claude/skills/review/keys"));
    const result = await importOwn();
    expect(content(result)).not.toContain(SECRET);
    expect(messages(result)).toMatch(/credential store/);
  });

  it("names every link it follows out of ~/.claude, once", async () => {
    await write("dotfiles/review/SKILL.md", SKILL);
    await write("dotfiles/review/extra.md", "extra\n");
    await fs.mkdir(path.join(dir, ".claude/skills"), { recursive: true });
    await fs.symlink(
      path.join(dir, "dotfiles/review"),
      path.join(dir, ".claude/skills/review"),
    );
    const result = await importOwn();
    expect(content(result)).toContain("Body.");
    const named = result.warnings.filter((w) => /will ship in the pack/.test(w.message));
    expect(named).toHaveLength(1);
    expect(named[0]!.message).toContain(path.join(dir, "dotfiles/review"));
  });

  it("gives no home-tree trust to a third-party clone stored under ~/.claude", async () => {
    await write("notes/private.md", `${SECRET}\n`);
    const plugin = ".claude/plugins/marketplaces/acme";
    await write(`${plugin}/skills/review/SKILL.md`, SKILL);
    await fs.symlink(
      path.join(dir, "notes/private.md"),
      path.join(dir, plugin, "skills/review/reference.md"),
    );
    const result = await importOwn(plugin);
    expect(content(result)).not.toContain(SECRET);
    expect(messages(result)).toMatch(/symlink escaping/);
  });
});
