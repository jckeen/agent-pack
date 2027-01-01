import { describe, it, expect } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { exportPack } from "../src/exports/exportPack.js";
import { exportPlugin } from "../src/exports/exportPlugin.js";
import { exportChat } from "../src/exports/exportChat.js";
import { exportMcpb } from "../src/exports/exportMcpb.js";
import {
  assertNoPathConflicts,
  prepareOutDir,
  writeContainedFile,
} from "../src/exports/outputSafety.js";
import { foldImportInto, importClaudeMd, writeImport } from "../src/importer/index.js";
import { loadManifest } from "../src/parser/loadManifest.js";

// Issue #216: the symlink-containment and stale-outDir defects fixed in the
// Agent Plugins exporter also existed in every sibling that writes into a
// caller-chosen directory. One block per sibling.

const EXAMPLE = path.resolve(__dirname, "../../../examples/pr-quality");

async function tmp(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "agentpack-out-safety-"));
}

async function exists(dir: string, rel: string): Promise<boolean> {
  return fs.lstat(path.join(dir, rel)).then(
    () => true,
    () => false,
  );
}

/** Every file under `dir`, as sorted forward-slash relative paths. */
async function listFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(abs: string, rel: string): Promise<void> {
    for (const entry of await fs.readdir(abs, { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(path.join(abs, entry.name), childRel);
      else out.push(childRel);
    }
  }
  await walk(dir, "");
  return out.sort();
}

describe("exportPack outDir safety", () => {
  it("refuses to write through a symlinked directory in outDir", async () => {
    const out = await tmp();
    const elsewhere = await tmp();
    await fs.symlink(elsewhere, path.join(out, ".claude"));
    await expect(
      exportPack({ source: EXAMPLE, target: "claude-code", profile: "safe", outDir: out }),
    ).rejects.toThrow(/symlink/i);
    expect(await listFiles(elsewhere)).toEqual([]);
    await fs.rm(out, { recursive: true, force: true });
    await fs.rm(elsewhere, { recursive: true, force: true });
  });

  it("refuses to overwrite the target of a symlink sitting at an output file path", async () => {
    const out = await tmp();
    const elsewhere = await tmp();
    const victim = path.join(elsewhere, "victim.md");
    await fs.writeFile(victim, "untouched\n");
    await fs.symlink(victim, path.join(out, "CLAUDE.md"));
    await expect(
      exportPack({ source: EXAMPLE, target: "claude-code", profile: "safe", outDir: out }),
    ).rejects.toThrow(/symlink/i);
    expect(await fs.readFile(victim, "utf8")).toBe("untouched\n");
    await fs.rm(out, { recursive: true, force: true });
    await fs.rm(elsewhere, { recursive: true, force: true });
  });

  it("reports files a wider profile left behind instead of silently keeping them", async () => {
    const out = await tmp();
    await exportPack({
      source: EXAMPLE,
      target: "claude-code",
      profile: "full",
      outDir: out,
    });
    expect(await exists(out, ".claude/settings.json")).toBe(true);
    await fs.writeFile(path.join(out, "NOTES.md"), "mine\n");

    const result = await exportPack({
      source: EXAMPLE,
      target: "claude-code",
      profile: "safe",
      outDir: out,
    });
    expect(result.staleFiles).toContain(".claude/settings.json");
    // Only paths this pack emits are reported — never an unrelated file.
    expect(result.staleFiles).not.toContain("NOTES.md");
    expect(result.plan.warnings.join("\n")).toMatch(/\.claude\/settings\.json/);
    // A generic export target may be a live project: nothing is deleted.
    expect(await exists(out, ".claude/settings.json")).toBe(true);
    expect(await exists(out, "NOTES.md")).toBe(true);
    await fs.rm(out, { recursive: true, force: true });
  });

  it("reports nothing stale for a fresh directory", async () => {
    const out = await tmp();
    const result = await exportPack({
      source: EXAMPLE,
      target: "claude-code",
      profile: "safe",
      outDir: out,
    });
    expect(result.staleFiles).toEqual([]);
    await fs.rm(out, { recursive: true, force: true });
  });
});

describe("exportPlugin outDir safety", () => {
  it("refuses to write through a symlinked component path in outDir", async () => {
    const out = await tmp();
    const elsewhere = await tmp();
    await fs.symlink(elsewhere, path.join(out, "skills"));
    await expect(
      exportPlugin({ source: EXAMPLE, profile: "full", outDir: out }),
    ).rejects.toThrow(/symlink/i);
    expect(await listFiles(elsewhere)).toEqual([]);
    await fs.rm(out, { recursive: true, force: true });
    await fs.rm(elsewhere, { recursive: true, force: true });
  });

  it("replaces managed paths so a safe re-export cannot retain full-profile hooks", async () => {
    const fresh = await tmp();
    await exportPlugin({ source: EXAMPLE, profile: "safe", outDir: fresh });

    const reused = await tmp();
    await exportPlugin({
      source: EXAMPLE,
      profile: "full",
      outDir: reused,
      marketplace: true,
    });
    expect(await exists(reused, "hooks/hooks.json")).toBe(true);
    await fs.writeFile(path.join(reused, "NOTES.md"), "mine\n");
    await exportPlugin({ source: EXAMPLE, profile: "safe", outDir: reused });

    expect(await exists(reused, "hooks/hooks.json")).toBe(false);
    expect(await exists(reused, ".mcp.json")).toBe(false);
    // Unmanaged files in the directory are left alone.
    expect(await listFiles(reused)).toEqual(
      [...(await listFiles(fresh)), "NOTES.md"].sort(),
    );
    await fs.rm(fresh, { recursive: true, force: true });
    await fs.rm(reused, { recursive: true, force: true });
  });
});

describe("exportChat outDir safety", () => {
  it("refuses to write skill ZIPs through a symlinked skills/ directory", async () => {
    const out = await tmp();
    const elsewhere = await tmp();
    await fs.symlink(elsewhere, path.join(out, "skills"));
    await expect(
      exportChat({ source: EXAMPLE, profile: "full", outDir: out }),
    ).rejects.toThrow(/symlink/i);
    expect(await listFiles(elsewhere)).toEqual([]);
    await fs.rm(out, { recursive: true, force: true });
    await fs.rm(elsewhere, { recursive: true, force: true });
  });

  it("leaves a reused directory identical to a fresh export of the same selection", async () => {
    const reused = await tmp();
    const full = await exportChat({ source: EXAMPLE, profile: "full", outDir: reused });
    // Narrow to one skill: every other skill ZIP (and connectors.json) the
    // full export wrote must be gone afterwards.
    const onlyAtoms = [full.skills[0]!.atomId];
    const fresh = await tmp();
    await exportChat({ source: EXAMPLE, profile: "full", outDir: fresh, onlyAtoms });
    // Guard the premise: the full export really does write more.
    expect(full.writtenFiles.length).toBeGreaterThan((await listFiles(fresh)).length);

    await exportChat({ source: EXAMPLE, profile: "full", outDir: reused, onlyAtoms });
    expect(await listFiles(reused)).toEqual(await listFiles(fresh));
    await fs.rm(fresh, { recursive: true, force: true });
    await fs.rm(reused, { recursive: true, force: true });
  });
});

describe("exportMcpb outDir safety", () => {
  it("refuses to overwrite the target of a symlink sitting at the bundle path", async () => {
    const probe = await tmp();
    const { bundlePath } = await exportMcpb({
      source: EXAMPLE,
      profile: "full",
      outDir: probe,
    });
    const bundleName = path.basename(bundlePath);

    const out = await tmp();
    const elsewhere = await tmp();
    const victim = path.join(elsewhere, "victim.bin");
    await fs.writeFile(victim, "untouched\n");
    await fs.symlink(victim, path.join(out, bundleName));
    await expect(
      exportMcpb({ source: EXAMPLE, profile: "full", outDir: out }),
    ).rejects.toThrow(/symlink/i);
    expect(await fs.readFile(victim, "utf8")).toBe("untouched\n");
    for (const dir of [probe, out, elsewhere]) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("import write containment", () => {
  const imported = () =>
    importClaudeMd("# T\n\n## Working Style\n\nBe concise.\n", {
      id: "acme.notes",
      name: "Notes",
    });

  it("writeImport refuses to write atom files through a symlinked atoms/ directory", async () => {
    const out = await tmp();
    const elsewhere = await tmp();
    await fs.symlink(elsewhere, path.join(out, "atoms"));
    await expect(writeImport(imported(), out)).rejects.toThrow(/symlink/i);
    expect(await listFiles(elsewhere)).toEqual([]);
    await fs.rm(out, { recursive: true, force: true });
    await fs.rm(elsewhere, { recursive: true, force: true });
  });

  it("foldImportInto never deletes files reached through a symlinked atoms/ directory", async () => {
    const pack = await tmp();
    await writeImport(imported(), pack);
    const { manifest: existing } = await loadManifest(pack);

    // Swap atoms/ for a symlink to a directory holding an unrelated file: the
    // stale sweep sees it as an atom file the fresh import no longer emits.
    const elsewhere = await tmp();
    const victim = path.join(elsewhere, "keep-me.md");
    await fs.writeFile(victim, "untouched\n");
    await fs.rm(path.join(pack, "atoms"), { recursive: true, force: true });
    await fs.symlink(elsewhere, path.join(pack, "atoms"));

    await expect(
      foldImportInto({ result: imported(), existing, packDir: pack, apply: true }),
    ).rejects.toThrow(/symlink/i);
    expect(await fs.readFile(victim, "utf8")).toBe("untouched\n");
    await fs.rm(pack, { recursive: true, force: true });
    await fs.rm(elsewhere, { recursive: true, force: true });
  });
});

describe("assertNoPathConflicts", () => {
  it("rejects a plan where one output is both a file and a directory", () => {
    expect(() => assertNoPathConflicts(["skills/a", "skills/a/SKILL.md"])).toThrow(
      /planned as a file/,
    );
  });

  it("accepts siblings that only share a name prefix", () => {
    expect(() =>
      assertNoPathConflicts(["skills/a/SKILL.md", "skills/ab/SKILL.md", "skills.md"]),
    ).not.toThrow();
  });
});

// Gate findings on the first version of this sweep: the cleanup the exporters
// gained must never cost the operator files it was not asked to replace.

/** A copy of the example pack whose skill lives at `skills/` (a managed path). */
async function packWithRootSkills(): Promise<string> {
  const pack = await tmp();
  await fs.cp(EXAMPLE, pack, { recursive: true });
  await fs.rename(path.join(pack, "atoms/skills"), path.join(pack, "skills"));
  const manifestPath = path.join(pack, "AGENTPACK.yaml");
  const yaml = await fs.readFile(manifestPath, "utf8");
  expect(yaml).toContain("atoms/skills/code-review");
  await fs.writeFile(
    manifestPath,
    yaml.replace("atoms/skills/code-review", "skills/code-review"),
  );
  return pack;
}

/** Every entry under `dir`, directories included (empty ones too). */
async function listEntries(dir: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(abs: string, rel: string): Promise<void> {
    for (const entry of await fs.readdir(abs, { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      out.push(childRel);
      if (entry.isDirectory()) await walk(path.join(abs, entry.name), childRel);
    }
  }
  await walk(dir, "");
  return out.sort();
}

describe("export cleanup never deletes the pack's own source", () => {
  it("exportPlugin refuses an outDir whose managed path holds a source atom", async () => {
    const pack = await packWithRootSkills();
    const before = await listFiles(pack);
    await expect(
      exportPlugin({
        source: pack,
        profile: "safe",
        outDir: pack,
        onlyAtoms: ["instruction:pr-review-standards"],
      }),
    ).rejects.toThrow(/own source/);
    expect(await listFiles(pack)).toEqual(before);
    await fs.rm(pack, { recursive: true, force: true });
  });

  it("exportChat refuses an outDir whose managed path holds a source atom", async () => {
    const pack = await packWithRootSkills();
    const before = await listFiles(pack);
    await expect(
      exportChat({ source: pack, profile: "safe", outDir: pack }),
    ).rejects.toThrow(/own source/);
    expect(await listFiles(pack)).toEqual(before);
    await fs.rm(pack, { recursive: true, force: true });
  });

  it("still exports into a subdirectory of the pack that holds no source", async () => {
    const pack = await packWithRootSkills();
    const out = path.join(pack, "dist/plugin");
    await exportPlugin({ source: pack, profile: "safe", outDir: out });
    await exportPlugin({ source: pack, profile: "safe", outDir: out });
    expect(await exists(out, ".claude-plugin/plugin.json")).toBe(true);
    expect(await exists(pack, "skills/code-review/SKILL.md")).toBe(true);
    await fs.rm(pack, { recursive: true, force: true });
  });
});

describe("a refused or failed export leaves the previous output intact", () => {
  it("exportChat checks every managed path before deleting any", async () => {
    const out = await tmp();
    await exportChat({ source: EXAMPLE, profile: "full", outDir: out });
    const elsewhere = await tmp();
    await fs.rm(path.join(out, "connectors.json"), { force: true });
    await fs.symlink(path.join(elsewhere, "x.json"), path.join(out, "connectors.json"));
    const before = await listFiles(out);
    expect(before.some((f) => f.startsWith("skills/"))).toBe(true);

    await expect(
      exportChat({ source: EXAMPLE, profile: "full", outDir: out }),
    ).rejects.toThrow(/symlink/i);
    expect(await listFiles(out)).toEqual(before);
    await fs.rm(out, { recursive: true, force: true });
    await fs.rm(elsewhere, { recursive: true, force: true });
  });

  it("exportPlugin checks every managed path before deleting any", async () => {
    const out = await tmp();
    await exportPlugin({ source: EXAMPLE, profile: "full", outDir: out });
    const elsewhere = await tmp();
    await fs.rm(path.join(out, "skills"), { recursive: true, force: true });
    await fs.symlink(elsewhere, path.join(out, "skills"));
    const before = await listFiles(out);
    expect(before).toContain(".claude-plugin/plugin.json");

    await expect(
      exportPlugin({ source: EXAMPLE, profile: "full", outDir: out }),
    ).rejects.toThrow(/symlink/i);
    expect(await listFiles(out)).toEqual(before);
    await fs.rm(out, { recursive: true, force: true });
    await fs.rm(elsewhere, { recursive: true, force: true });
  });

  it("exportChat does not erase the previous bundle when a source fails to compile", async () => {
    const pack = await tmp();
    await fs.cp(EXAMPLE, pack, { recursive: true });
    const out = await tmp();
    await exportChat({ source: pack, profile: "safe", outDir: out });
    const before = await listFiles(out);
    expect(before.length).toBeGreaterThan(0);

    // The instruction source now links out of the pack: compiling it throws.
    const outside = await tmp();
    await fs.writeFile(path.join(outside, "x.md"), "outside\n");
    const instruction = path.join(pack, "atoms/instructions/pr-review-standards.md");
    await fs.rm(instruction);
    await fs.symlink(path.join(outside, "x.md"), instruction);

    await expect(
      exportChat({ source: pack, profile: "safe", outDir: out }),
    ).rejects.toThrow();
    expect(await listFiles(out)).toEqual(before);
    for (const dir of [pack, out, outside])
      await fs.rm(dir, { recursive: true, force: true });
  });
});

describe("writeContainedFile", () => {
  it("creates no directory on the far side of a symlink before refusing", async () => {
    const { realOut } = await prepareOutDir(await tmp());
    const elsewhere = await tmp();
    await fs.symlink(elsewhere, path.join(realOut, "link"));
    await expect(
      writeContainedFile(realOut, "link/new/deep/file.txt", "x"),
    ).rejects.toThrow(/symlink/i);
    expect(await listEntries(elsewhere)).toEqual([]);
    await fs.rm(realOut, { recursive: true, force: true });
    await fs.rm(elsewhere, { recursive: true, force: true });
  });

  it("writes through a link that stays inside outDir, even into a `..`-prefixed name", async () => {
    const { realOut } = await prepareOutDir(await tmp());
    await fs.mkdir(path.join(realOut, "..data"));
    await fs.symlink(path.join(realOut, "..data"), path.join(realOut, "atoms"));
    await writeContainedFile(realOut, "atoms/test.md", "hello\n");
    expect(await fs.readFile(path.join(realOut, "..data/test.md"), "utf8")).toBe("hello\n");
    await fs.rm(realOut, { recursive: true, force: true });
  });

  it.skipIf(path.sep !== "/")(
    "treats a backslash as part of a name, not as a way up",
    async () => {
      const parent = await tmp();
      const { realOut } = await prepareOutDir(path.join(parent, "a/b/out"));
      const rel = "skills/demo/x\\..\\..\\..\\..\\escaped/pwn.txt";
      await writeContainedFile(realOut, rel, "x");
      expect(await listEntries(parent)).toEqual(expect.arrayContaining([`a/b/out/${rel}`]));
      expect((await listEntries(parent)).every((e) => e.startsWith("a"))).toBe(true);
      await fs.rm(parent, { recursive: true, force: true });
    },
  );

  it("replaces an existing file's content completely", async () => {
    const { realOut } = await prepareOutDir(await tmp());
    await writeContainedFile(realOut, "a/b.txt", "a much longer first version\n");
    await writeContainedFile(realOut, "a/b.txt", "short\n");
    expect(await fs.readFile(path.join(realOut, "a/b.txt"), "utf8")).toBe("short\n");
    await fs.rm(realOut, { recursive: true, force: true });
  });

  it("refuses a path whose parent is an existing file", async () => {
    const { realOut } = await prepareOutDir(await tmp());
    await fs.writeFile(path.join(realOut, "a"), "file\n");
    await expect(writeContainedFile(realOut, "a/b.txt", "x")).rejects.toThrow(
      /not a directory/,
    );
    await fs.rm(realOut, { recursive: true, force: true });
  });
});

describe("exportPack stale-file scan", () => {
  it("still reports a subset export's files when another atom of the profile cannot be planned", async () => {
    const pack = await tmp();
    await fs.cp(EXAMPLE, pack, { recursive: true });
    const out = await tmp();
    const first = await exportPack({
      source: pack,
      target: "claude-code",
      profile: "safe",
      outDir: out,
      onlyAtoms: ["skill:code-review"],
    });
    expect(first.writtenFiles.length).toBeGreaterThan(0);

    const outside = await tmp();
    await fs.writeFile(path.join(outside, "x.md"), "outside\n");
    const instruction = path.join(pack, "atoms/instructions/pr-review-standards.md");
    await fs.rm(instruction);
    await fs.symlink(path.join(outside, "x.md"), instruction);

    const second = await exportPack({
      source: pack,
      target: "claude-code",
      profile: "safe",
      outDir: out,
      onlyAtoms: ["rule:security-review-required"],
    });
    expect(second.staleFiles).toEqual(
      expect.arrayContaining(first.writtenFiles.filter((f) => f.includes("code-review"))),
    );
    expect(second.staleFiles.length).toBeGreaterThan(0);
    expect(second.plan.warnings.join("\n")).toMatch(
      /incomplete.*instruction:pr-review-standards/s,
    );
    for (const dir of [pack, out, outside])
      await fs.rm(dir, { recursive: true, force: true });
  });
});
