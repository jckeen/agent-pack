import { afterEach, describe, it, expect } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { importClaudeCodeDir } from "../src/importer/importClaudeCode.js";
import { importCodexDir } from "../src/importer/importCodex.js";
import { importChatgptGptDir } from "../src/importer/importChatgptGpt.js";
import {
  ContainedReader,
  MAX_IMPORT_TOTAL_BYTES,
} from "../src/importer/containedReader.js";

// Issue #216: `importClaudeCodeDir` walked skills/agents/commands with
// `fs.stat` (follows symlinks) and never checked the resolved target, so a
// cloned third-party repo imported with `--from claude-code` could pull any
// readable file into the pack. The sibling importers lacked the aggregate
// byte budget the Agent Plugins importer has.

const OPTS = { id: "acme.imported", name: "Imported" };
const SECRET = "TOP-SECRET-DO-NOT-PACKAGE";

async function tmp(): Promise<string> {
  // realpath: macOS tmpdir is itself a symlink, and containment is on real paths.
  return fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "agentpack-import-safety-")));
}

async function write(root: string, rel: string, content: string | Buffer): Promise<void> {
  const abs = path.join(root, rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content);
}

const SKILL = "---\nname: review\ndescription: Review code.\n---\n\nBody.\n";
const COMMAND = "---\ndescription: Standup.\n---\nprompt body\n";

function allContent(result: { files: Array<{ content: string }> }): string {
  return result.files.map((f) => f.content).join("\n");
}

describe("importClaudeCodeDir symlink containment", () => {
  const originalHome = process.env["HOME"];
  afterEach(() => {
    if (originalHome === undefined) delete process.env["HOME"];
    else process.env["HOME"] = originalHome;
  });

  it("does not read a command symlinked to a file outside the import root", async () => {
    const outside = await tmp();
    await write(outside, "id_rsa", `${SECRET}\n`);
    const root = await tmp();
    await write(root, ".claude/commands/standup.md", COMMAND);
    await fs.symlink(
      path.join(outside, "id_rsa"),
      path.join(root, ".claude/commands/leak.md"),
    );

    const result = await importClaudeCodeDir(root, OPTS);
    expect(allContent(result)).not.toContain(SECRET);
    expect(result.manifest.atoms.map((a) => a.id).join(" ")).toMatch(/standup/);
    expect(result.warnings.map((w) => w.message).join("\n")).toMatch(
      /\.claude\/commands\/leak\.md.*symlink escaping/,
    );
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  });

  it("does not walk a directory symlinked out of the import root", async () => {
    const outside = await tmp();
    await write(outside, "keys/notes.md", `${SECRET}\n`);
    const root = await tmp();
    await write(root, ".claude/skills/review/SKILL.md", SKILL);
    await fs.symlink(
      path.join(outside, "keys"),
      path.join(root, ".claude/skills/review/data"),
    );

    const result = await importClaudeCodeDir(root, OPTS);
    expect(allContent(result)).not.toContain(SECRET);
    expect(result.warnings.map((w) => w.message).join("\n")).toMatch(/symlink escaping/);
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  });

  it("does not read through a symlinked .claude directory", async () => {
    const outside = await tmp();
    await write(outside, "commands/leak.md", `---\ndescription: x\n---\n${SECRET}\n`);
    const root = await tmp();
    await write(root, "CLAUDE.md", "# T\n\n## Style\n\nBe concise.\n");
    await fs.symlink(outside, path.join(root, ".claude"));

    const result = await importClaudeCodeDir(root, OPTS);
    expect(allContent(result)).not.toContain(SECRET);
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  });

  it("follows symlinks that stay inside the import root and survives a cycle", async () => {
    const root = await tmp();
    await write(root, "shared/review/SKILL.md", SKILL);
    await fs.mkdir(path.join(root, ".claude/skills"), { recursive: true });
    await fs.symlink(
      path.join(root, "shared/review"),
      path.join(root, ".claude/skills/review"),
    );
    await fs.symlink(path.join(root, "shared"), path.join(root, "shared/review/cycle"));

    const result = await importClaudeCodeDir(root, OPTS);
    expect(result.manifest.atoms.some((a) => a.type === "skill")).toBe(true);
    await fs.rm(root, { recursive: true, force: true });
  });

  it("follows links out of ~/.claude into the home tree, but not beyond it", async () => {
    // The operator's own config dir is commonly symlinked into a dotfiles
    // repo elsewhere under $HOME — that is trusted; a target outside $HOME
    // is not.
    const home = await tmp();
    const outside = await tmp();
    process.env["HOME"] = home;
    await write(home, "dev/dotfiles/skills/review/SKILL.md", SKILL);
    await write(outside, "leak.md", `---\ndescription: x\n---\n${SECRET}\n`);
    await fs.mkdir(path.join(home, ".claude/commands"), { recursive: true });
    await fs.symlink(
      path.join(home, "dev/dotfiles/skills"),
      path.join(home, ".claude/skills"),
    );
    await fs.symlink(
      path.join(outside, "leak.md"),
      path.join(home, ".claude/commands/leak.md"),
    );

    const result = await importClaudeCodeDir(path.join(home, ".claude"), OPTS);
    expect(result.manifest.atoms.some((a) => a.type === "skill")).toBe(true);
    expect(allContent(result)).not.toContain(SECRET);
    await fs.rm(home, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  });

  it("does not extend home-tree trust to a project that merely lives under $HOME", async () => {
    const home = await tmp();
    process.env["HOME"] = home;
    await write(home, ".ssh/notes.md", `---\ndescription: x\n---\n${SECRET}\n`);
    const root = path.join(home, "dev/cloned-repo");
    await write(root, ".claude/commands/standup.md", COMMAND);
    await fs.symlink(
      path.join(home, ".ssh/notes.md"),
      path.join(root, ".claude/commands/leak.md"),
    );

    const result = await importClaudeCodeDir(root, OPTS);
    expect(allContent(result)).not.toContain(SECRET);
    await fs.rm(home, { recursive: true, force: true });
  });

  it("skips a binary file with a warning instead of decoding it", async () => {
    const root = await tmp();
    await write(root, ".claude/skills/review/SKILL.md", SKILL);
    await write(
      root,
      ".claude/skills/review/logo.png",
      Buffer.from([0x89, 0x50, 0x00, 0xff]),
    );

    const result = await importClaudeCodeDir(root, OPTS);
    expect(result.files.some((f) => f.relativePath.endsWith("logo.png"))).toBe(false);
    expect(result.warnings.map((w) => w.message).join("\n")).toMatch(
      /logo\.png.*not UTF-8 text/,
    );
    await fs.rm(root, { recursive: true, force: true });
  });
});

describe("importer aggregate byte budget", () => {
  // Each file stays under the per-file limit; together they exceed the total.
  const CHUNK = Buffer.alloc(4 * 1024 * 1024, "a");
  const COUNT = Math.floor(MAX_IMPORT_TOTAL_BYTES / CHUNK.length) + 1;

  async function fill(root: string, relDir: string): Promise<void> {
    for (let i = 0; i < COUNT; i++) await write(root, `${relDir}/part-${i}.txt`, CHUNK);
  }

  it("claude-code import refuses a source over the total budget", async () => {
    const root = await tmp();
    await write(root, ".claude/skills/big/SKILL.md", SKILL);
    await fill(root, ".claude/skills/big");
    await expect(importClaudeCodeDir(root, OPTS)).rejects.toThrow(/total budget/);
    await fs.rm(root, { recursive: true, force: true });
  });

  it("codex import refuses a source over the total budget", async () => {
    const root = await tmp();
    await write(root, ".agents/skills/big/SKILL.md", SKILL);
    await fill(root, ".agents/skills/big");
    await expect(importCodexDir(root, OPTS)).rejects.toThrow(/total budget/);
    await fs.rm(root, { recursive: true, force: true });
  });

  it("chatgpt-gpt import refuses a bundle over the total budget", async () => {
    const root = await tmp();
    await write(root, "gpt.json", JSON.stringify({ name: "Big", instructions: "Hi." }));
    await fill(root, "knowledge");
    await expect(importChatgptGptDir(root, OPTS)).rejects.toThrow(/total budget/);
    await fs.rm(root, { recursive: true, force: true });
  });
});

// Gate findings on the first version of this sweep.
describe("importClaudeCodeDir hook scripts obey the import boundary", () => {
  const originalHome = process.env["HOME"];
  afterEach(() => {
    if (originalHome === undefined) delete process.env["HOME"];
    else process.env["HOME"] = originalHome;
  });

  const settings = (command: string) =>
    JSON.stringify({
      hooks: { PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command }] }] },
    });

  it("bundles a hook script that lives inside the imported project", async () => {
    const root = await tmp();
    await write(root, ".claude/hooks/fmt.sh", "#!/bin/bash\necho INSIDE-SCRIPT\n");
    await write(
      root,
      ".claude/settings.json",
      settings(`bash ${path.join(root, ".claude/hooks/fmt.sh")}`),
    );
    const result = await importClaudeCodeDir(root, OPTS);
    expect(allContent(result)).toContain("INSIDE-SCRIPT");
    await fs.rm(root, { recursive: true, force: true });
  });

  it("does not bundle a script symlinked out of a third-party project", async () => {
    const home = await tmp();
    process.env["HOME"] = home;
    await write(home, "private.sh", `#!/bin/bash\necho ${SECRET}\n`);
    const root = await tmp();
    await fs.mkdir(path.join(root, ".claude/hooks"), { recursive: true });
    await fs.symlink(
      path.join(home, "private.sh"),
      path.join(root, ".claude/hooks/fmt.sh"),
    );
    await write(
      root,
      ".claude/settings.json",
      settings(`bash ${path.join(root, ".claude/hooks/fmt.sh")}`),
    );
    const result = await importClaudeCodeDir(root, OPTS);
    expect(allContent(result)).not.toContain(SECRET);
    expect(result.warnings.map((w) => w.message).join("\n")).toMatch(/symlink escaping/);
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(home, { recursive: true, force: true });
  });

  it("does not bundle a ~/.claude script named by a third-party project's hook", async () => {
    const home = await tmp();
    process.env["HOME"] = home;
    await write(home, ".claude/private.sh", `#!/bin/bash\necho ${SECRET}\n`);
    const root = await tmp();
    await write(root, ".claude/settings.json", settings("bash $HOME/.claude/private.sh"));
    const result = await importClaudeCodeDir(root, OPTS);
    expect(allContent(result)).not.toContain(SECRET);
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(home, { recursive: true, force: true });
  });

  it("still bundles a home-tree script when importing the operator's own ~/.claude", async () => {
    const home = await tmp();
    process.env["HOME"] = home;
    await write(home, "dev/dotfiles/fmt.sh", "#!/bin/bash\necho OWN-SCRIPT\n");
    await fs.mkdir(path.join(home, ".claude/hooks"), { recursive: true });
    await fs.symlink(
      path.join(home, "dev/dotfiles/fmt.sh"),
      path.join(home, ".claude/hooks/fmt.sh"),
    );
    await write(home, ".claude/settings.json", settings("bash $HOME/.claude/hooks/fmt.sh"));
    const result = await importClaudeCodeDir(path.join(home, ".claude"), OPTS);
    expect(allContent(result)).toContain("OWN-SCRIPT");
    await fs.rm(home, { recursive: true, force: true });
  });

  it("does not bundle a hook script that is not UTF-8", async () => {
    const root = await tmp();
    await write(
      root,
      ".claude/hooks/fmt.sh",
      Buffer.concat([
        Buffer.from("#!/bin/bash\necho LATIN-MARKER "),
        Buffer.from([0xff, 0xfe]),
      ]),
    );
    await write(
      root,
      ".claude/settings.json",
      settings(`bash ${path.join(root, ".claude/hooks/fmt.sh")}`),
    );
    const result = await importClaudeCodeDir(root, OPTS);
    expect(allContent(result)).not.toContain("LATIN-MARKER");
    expect(result.warnings.map((w) => w.message).join("\n")).toMatch(/not UTF-8/);
    await fs.rm(root, { recursive: true, force: true });
  });

  it("counts hook scripts against the same total budget as the rest of the import", async () => {
    const root = await tmp();
    const big = `#!/bin/bash\n${"# pad\n".repeat(700_000)}`; // ~4.2 MiB, under the per-file cap
    const commands: string[] = [];
    for (let i = 0; i < 13; i++) {
      await write(root, `.claude/hooks/h${i}.sh`, big);
      commands.push(`bash ${path.join(root, `.claude/hooks/h${i}.sh`)}`);
    }
    expect(big.length * 13).toBeGreaterThan(MAX_IMPORT_TOTAL_BYTES);
    await write(
      root,
      ".claude/settings.json",
      JSON.stringify({
        hooks: {
          PostToolUse: commands.map((command) => ({
            matcher: "Edit",
            hooks: [{ type: "command", command }],
          })),
        },
      }),
    );
    await expect(importClaudeCodeDir(root, OPTS)).rejects.toThrow(/total budget/);
    await fs.rm(root, { recursive: true, force: true });
  });
});

describe("importClaudeCodeDir directory links", () => {
  it("imports commands even when a skill links to the commands directory", async () => {
    const root = await tmp();
    await write(root, ".claude/skills/review/SKILL.md", SKILL);
    await write(root, ".claude/commands/standup.md", COMMAND);
    await fs.symlink(
      path.join(root, ".claude/commands"),
      path.join(root, ".claude/skills/review/reference"),
    );
    const result = await importClaudeCodeDir(root, OPTS);
    const types = result.manifest.atoms.map((a) => a.type);
    expect(types).toContain("skill");
    expect(types).toContain("command");
    await fs.rm(root, { recursive: true, force: true });
  });

  it("follows a contained link into a directory whose name starts with two dots", async () => {
    const root = await tmp();
    await write(root, "..data/review/SKILL.md", SKILL);
    await fs.mkdir(path.join(root, ".claude/skills"), { recursive: true });
    await fs.symlink(
      path.join(root, "..data/review"),
      path.join(root, ".claude/skills/review"),
    );
    const result = await importClaudeCodeDir(root, OPTS);
    expect(result.manifest.atoms.some((a) => a.type === "skill")).toBe(true);
    expect(result.warnings.map((w) => w.message).join("\n")).not.toMatch(/escaping/);
    await fs.rm(root, { recursive: true, force: true });
  });
});

describe("ContainedReader bounds work on files it skips", () => {
  const labels = { sourceLabel: "Test source", rootLabel: "test root" };

  it("reads a rejected binary once, however many links lead to it", async () => {
    const root = await tmp();
    await write(root, "blob.bin", Buffer.from([0x00, 0xff]));
    await fs.symlink(path.join(root, "blob.bin"), path.join(root, "alias.bin"));
    const warned: string[] = [];
    const reader = new ContainedReader(root, (source) => warned.push(source), labels);

    expect(await reader.read(path.join(root, "blob.bin"), "blob.bin")).toBeNull();
    // Now text: only a second read of the bytes could tell the difference.
    await write(root, "blob.bin", "text");
    expect(await reader.read(path.join(root, "alias.bin"), "alias.bin")).toBeNull();
    expect(warned).toEqual(["blob.bin", "alias.bin"]);
    await fs.rm(root, { recursive: true, force: true });
  });

  it("refuses a link lattice that revisits skipped files past the entry cap", async () => {
    const root = await tmp();
    for (let i = 0; i < 5; i++) {
      await write(root, `shared/${i}.bin`, Buffer.from([0x00, 0xff]));
    }
    await fs.mkdir(path.join(root, "links"));
    for (let i = 0; i < 5; i++) {
      await fs.symlink(path.join(root, "shared"), path.join(root, `links/${i}`));
    }
    const walk = (maxEntries: number) =>
      new ContainedReader(root, () => {}, { ...labels, maxEntries }).walkInto(
        new Map(),
        path.join(root, "links"),
        "links",
      );

    // 5 links + 5 files behind each of them.
    await expect(walk(30)).resolves.toBeUndefined();
    await expect(walk(29)).rejects.toThrow(/more than 29 entries/);
    await fs.rm(root, { recursive: true, force: true });
  });
});
