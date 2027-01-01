import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { exportPlugin } from "../src/exports/exportPlugin.js";
import { summarizePortability, portabilityFor } from "../src/portability.js";

const EXAMPLE = path.resolve(__dirname, "../../../examples/pr-quality");

async function tmp(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "agentpack-plugin-"));
}

async function read(dir: string, rel: string): Promise<string> {
  return fs.readFile(path.join(dir, rel), "utf8");
}

async function exists(dir: string, rel: string): Promise<boolean> {
  return fs.stat(path.join(dir, rel)).then(
    () => true,
    () => false,
  );
}

describe("exportPlugin guidance skill collision (#220)", () => {
  it("never overwrites an authored skill at the guidance path, even when suffixes are taken", async () => {
    const pack = await tmp();
    const out = await tmp();
    await fs.cp(EXAMPLE, pack, { recursive: true });
    const manifestPath = path.join(pack, "AGENTPACK.yaml");
    const slugs = ["pr-quality-guidance", "pr-quality-guidance-2"];
    const atoms = slugs
      .map(
        (slug) => `  - id: "skill:${slug}"
    type: skill
    name: "Authored ${slug}"
    description: "An authored skill named ${slug}."
    path: "atoms/skills/${slug}"
    skill_format: "agentskills"
    risk_level: low
    permissions: []
`,
      )
      .join("\n");
    const manifest = await fs.readFile(manifestPath, "utf8");
    await fs.writeFile(
      manifestPath,
      manifest.replace("\nexports:\n", `\n${atoms}\nexports:\n`),
    );
    for (const slug of slugs) {
      await fs.mkdir(path.join(pack, "atoms/skills", slug), { recursive: true });
      await fs.writeFile(
        path.join(pack, "atoms/skills", slug, "SKILL.md"),
        `---\nname: ${slug}\ndescription: Authored ${slug}.\n---\n\n# AUTHORED ${slug}\n`,
        "utf8",
      );
    }
    const result = await exportPlugin({ source: pack, profile: "full", outDir: out });
    expect(await read(out, "skills/pr-quality-guidance/SKILL.md")).toContain(
      "# AUTHORED pr-quality-guidance",
    );
    expect(await read(out, "skills/pr-quality-guidance-2/SKILL.md")).toContain(
      "# AUTHORED pr-quality-guidance-2",
    );
    const guidance = await read(out, "skills/pr-quality-guidance-3/SKILL.md");
    expect(guidance).toMatch(/^---\nname: pr-quality-guidance-3/);
    expect(guidance).toContain("ambient only in Claude Code");
    expect(result.plan.warnings.join("\n")).toMatch(/pr-quality-guidance-3/);
    await fs.rm(pack, { recursive: true, force: true });
    await fs.rm(out, { recursive: true, force: true });
  });
});

describe("exportPlugin", () => {
  it("emits a valid Claude Code plugin layout for the full profile", async () => {
    const out = await tmp();
    const result = await exportPlugin({
      source: EXAMPLE,
      profile: "full",
      outDir: out,
      marketplace: true,
    });
    expect(result.pluginName).toBe("pr-quality");

    // plugin.json — required `name`, kebab-case, with metadata.
    const plugin = JSON.parse(await read(out, ".claude-plugin/plugin.json"));
    expect(plugin.name).toBe("pr-quality");
    expect(plugin.version).toBe("0.1.0");
    expect(plugin.description).toBeTruthy();
    expect(plugin.author?.name).toBe("AgentPack");

    // Components relocated to plugin root (NOT under .claude/).
    expect(await exists(out, "skills/code-review/SKILL.md")).toBe(true);
    expect(await exists(out, "commands/pr-summary.md")).toBe(true);
    expect(await exists(out, "agents/security-reviewer.md")).toBe(true);
    expect(await exists(out, ".mcp.json")).toBe(true);
    expect(await exists(out, ".claude/skills/code-review/SKILL.md")).toBe(false);

    // Hooks extracted into hooks/hooks.json under a `hooks` key.
    const hooks = JSON.parse(await read(out, "hooks/hooks.json"));
    expect(hooks.hooks.PostToolUse).toBeDefined();

    // Instruction/rule content bundled as an on-invoke guidance skill.
    const guidance = await read(out, "skills/pr-quality-guidance/SKILL.md");
    expect(guidance).toMatch(/^---\nname: pr-quality-guidance/);
    expect(guidance).toContain("ambient only in Claude Code");

    await fs.rm(out, { recursive: true, force: true });
  });

  it("emits a one-plugin marketplace.json when requested", async () => {
    const out = await tmp();
    await exportPlugin({
      source: EXAMPLE,
      profile: "full",
      outDir: out,
      marketplace: true,
    });
    const mkt = JSON.parse(await read(out, ".claude-plugin/marketplace.json"));
    expect(mkt.name).toBe("pr-quality-marketplace");
    expect(mkt.owner?.name).toBeTruthy();
    expect(mkt.plugins).toHaveLength(1);
    expect(mkt.plugins[0].name).toBe("pr-quality");
    expect(mkt.plugins[0].source).toBe(".");
    await fs.rm(out, { recursive: true, force: true });
  });

  it("omits marketplace.json when marketplace:false", async () => {
    const out = await tmp();
    await exportPlugin({
      source: EXAMPLE,
      profile: "full",
      outDir: out,
      marketplace: false,
    });
    expect(await exists(out, ".claude-plugin/marketplace.json")).toBe(false);
    expect(await exists(out, ".claude-plugin/plugin.json")).toBe(true);
    await fs.rm(out, { recursive: true, force: true });
  });

  it("reports portability — universal skills/mcp, plugin hooks, terminal instructions", async () => {
    const out = await tmp();
    const result = await exportPlugin({ source: EXAMPLE, profile: "full", outDir: out });
    expect(result.portability.byCeiling.universal).toEqual(
      expect.arrayContaining(["skill", "mcp_server"]),
    );
    // Hooks are a Cowork-supported plugin component → plugin ceiling, not terminal.
    expect(result.portability.byCeiling.plugin).toEqual(expect.arrayContaining(["hook"]));
    // The whole pack's reach is still bounded by its instruction/rule atoms.
    expect(result.portability.overall).toBe("terminal");
    await fs.rm(out, { recursive: true, force: true });
  });

  it("a safe profile (skills/commands only) has no hooks but still bundles guidance", async () => {
    const out = await tmp();
    const result = await exportPlugin({ source: EXAMPLE, profile: "safe", outDir: out });
    expect(await exists(out, "hooks/hooks.json")).toBe(false);
    expect(await exists(out, "skills/pr-quality-guidance/SKILL.md")).toBe(true);
    // safe has instructions/rules → still terminal-bounded.
    expect(result.portability.overall).toBe("terminal");
    await fs.rm(out, { recursive: true, force: true });
  });
});

describe("exportPlugin hook script paths (#287)", () => {
  const SYNC_CHECK = path.resolve(__dirname, "../../../packs/sync-check");

  async function hookCommand(out: string): Promise<string> {
    const { hooks } = JSON.parse(await read(out, "hooks/hooks.json")) as {
      hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    };
    return hooks["SessionStart"]![0]!.hooks[0]!.command;
  }

  /** The sync-check pack with its hook command replaced, exported as a plugin. */
  async function exportWithCommand(command: string) {
    const pack = await tmp();
    const out = await tmp();
    await fs.cp(SYNC_CHECK, pack, { recursive: true });
    for (const rel of ["AGENTPACK.yaml", "atoms/hooks/sync-check.yaml"]) {
      const body = await read(pack, rel);
      const original = /"?sh \$\{CLAUDE_PROJECT_DIR\}\/\.claude\/hooks\/sync-check\.sh"?/;
      expect(body).toMatch(original);
      await fs.writeFile(
        path.join(pack, rel),
        body.replace(original, () => JSON.stringify(command)),
      );
    }
    const result = await exportPlugin({ source: pack, outDir: out });
    const emitted = await hookCommand(out);
    await fs.rm(pack, { recursive: true, force: true });
    await fs.rm(out, { recursive: true, force: true });
    return { emitted, warnings: result.plan.warnings.join("\n") };
  }

  it("runs the bundled script from the plugin, with no copy in the project", async () => {
    const pack = await tmp();
    // As under a home directory such as `C:/Users/Jo Doe`.
    const out = path.join(await tmp(), "a plugin");
    const project = await tmp();
    await fs.cp(SYNC_CHECK, pack, { recursive: true });
    await fs.writeFile(
      path.join(pack, "atoms/hooks/scripts/sync-check.sh"),
      "#!/bin/sh\necho HOOK_RAN\nexit 2\n",
    );
    await exportPlugin({ source: pack, outDir: out });

    const run = spawnSync("sh", ["-c", await hookCommand(out)], {
      cwd: project,
      encoding: "utf8",
      env: {
        PATH: process.env["PATH"],
        CLAUDE_PROJECT_DIR: project,
        CLAUDE_PLUGIN_ROOT: out,
      },
    });
    expect(run.stderr).toBe("");
    expect(run.stdout).toBe("HOOK_RAN\n");
    expect(run.status).toBe(2);
    for (const dir of [pack, path.dirname(out), project])
      await fs.rm(dir, { recursive: true, force: true });
  });

  it.each([
    [
      "sh $CLAUDE_PROJECT_DIR/.claude/hooks/sync-check.sh --quiet",
      'sh "${CLAUDE_PLUGIN_ROOT}"/hooks/sync-check.sh --quiet',
    ],
    [
      'sh "${CLAUDE_PROJECT_DIR}/.claude/hooks/sync-check.sh"',
      'sh "${CLAUDE_PLUGIN_ROOT}/hooks/sync-check.sh"',
    ],
    [
      'sh "$CLAUDE_PROJECT_DIR"/.claude/hooks/sync-check.sh',
      'sh "${CLAUDE_PLUGIN_ROOT}"/hooks/sync-check.sh',
    ],
    [
      "sh ${CLAUDE_PROJECT_DIR}/.claude/hooks/sync-check.sh --project ${CLAUDE_PROJECT_DIR}",
      'sh "${CLAUDE_PLUGIN_ROOT}"/hooks/sync-check.sh --project ${CLAUDE_PROJECT_DIR}',
    ],
    [
      `sh "$CLAUDE_PROJECT_DIR/.claude/hooks/sync-check.sh" $CLAUDE_PROJECT_DIR/.claude/hooks/sync-check.sh`,
      `sh "\${CLAUDE_PLUGIN_ROOT}/hooks/sync-check.sh" "\${CLAUDE_PLUGIN_ROOT}"/hooks/sync-check.sh`,
    ],
  ])("rewrites %s", async (command, expected) => {
    const { emitted, warnings } = await exportWithCommand(command);
    expect(emitted).toBe(expected);
    expect(warnings).not.toContain("does not include");
  });

  it("keeps and reports a project file the plugin does not ship", async () => {
    // `sync-check.sh.local` must not be mistaken for the bundled `sync-check.sh`.
    const command = "sh ${CLAUDE_PROJECT_DIR}/.claude/hooks/sync-check.sh.local";
    const { emitted, warnings } = await exportWithCommand(command);
    expect(emitted).toBe(command);
    expect(warnings).toContain("`.claude/hooks/sync-check.sh.local`");
    expect(warnings).not.toContain("names the bundled");
  });

  it.each([
    "sh .claude/hooks/sync-check.sh",
    "sh ${CLAUDE_PROJECT_DIR:-.}/.claude/hooks/sync-check.sh",
  ])("reports %s, which it can't point at the plugin", async (command) => {
    const { emitted, warnings } = await exportWithCommand(command);
    expect(emitted).toBe(command);
    expect(warnings).toContain("names the bundled `.claude/hooks/sync-check.sh`");
  });
});

describe("portability", () => {
  it("classifies each atom type with a ceiling, mechanism, and note", () => {
    expect(portabilityFor("skill").ceiling).toBe("universal");
    expect(portabilityFor("mcp_server").ceiling).toBe("universal");
    expect(portabilityFor("command").ceiling).toBe("plugin");
    expect(portabilityFor("subagent").ceiling).toBe("plugin");
    expect(portabilityFor("hook").ceiling).toBe("plugin");
    expect(portabilityFor("instruction").ceiling).toBe("terminal");
    expect(portabilityFor("workflow").ceiling).toBe("sdk");
    for (const t of ["skill", "hook", "command", "workflow"] as const) {
      expect(portabilityFor(t).mechanism).toBeTruthy();
      expect(portabilityFor(t).note).toBeTruthy();
    }
  });

  it("overall reach is the least-portable atom present", () => {
    expect(summarizePortability(["skill", "mcp_server"]).overall).toBe("universal");
    expect(summarizePortability(["skill", "command"]).overall).toBe("plugin");
    expect(summarizePortability(["skill", "workflow"]).overall).toBe("sdk");
    expect(summarizePortability(["skill", "hook"]).overall).toBe("plugin");
    expect(summarizePortability(["skill", "instruction"]).overall).toBe("terminal");
    expect(summarizePortability([]).overall).toBe("universal");
  });

  it("groups types by ceiling without duplicates", () => {
    const s = summarizePortability(["skill", "skill", "hook", "command", "instruction"]);
    expect(s.byCeiling.universal).toEqual(["skill"]);
    expect(s.byCeiling.plugin).toEqual(["hook", "command"]);
    expect(s.byCeiling.terminal).toEqual(["instruction"]);
  });
});
