// `agentpack import --from claude-code` — I/O entry. Walks a Claude Code config
// directory (`~/.claude` or a project root with `.claude/` + CLAUDE.md) into a
// path→content map, then defers to the pure parse + build pipeline.
//
// Secret hygiene: `.credentials.json` and machine-specific runtime dirs are
// never read (see IGNORE). MCP `env` surfaces KEY NAMES only — never values.

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { stringify } from "yaml";
import { parseClaudeCode } from "./parseClaudeCode.js";
import {
  buildClaudeCodeManifest,
  type BuildClaudeCodeManifestOptions,
} from "./buildClaudeCodeManifest.js";
import type { ImportResult } from "./index.js";
import type { ClaudeCodeWarning } from "./parseClaudeCode.js";
import { ContainedReader, isInsideRoot } from "./containedReader.js";

export { parseClaudeCode } from "./parseClaudeCode.js";
export {
  buildClaudeCodeManifest,
  type BuildClaudeCodeManifestOptions,
  type BuildClaudeCodeManifestResult,
} from "./buildClaudeCodeManifest.js";
export type {
  ParsedClaudeCode,
  ClaudeCodeSkill,
  ClaudeCodeMcpServer,
  ClaudeCodeHook,
  ClaudeCodeSubagent,
  ClaudeCodeCommand,
  ClaudeCodeWarning,
} from "./parseClaudeCode.js";

export type ImportClaudeCodeOptions = BuildClaudeCodeManifestOptions;

// A Claude Code config dir (~/.claude) also holds huge, irrelevant trees:
// `plugins/` marketplace clones, `projects/` session transcripts, caches, and
// the `.credentials.json` token store. Rather than walk the whole thing (and
// risk packaging a secret or blowing the file cap), we read ONLY the surfaces a
// config importer maps — by name. Everything else is never even opened.
const CONFIG_FILES = ["CLAUDE.md", "settings.json", "settings.local.json", ".mcp.json"];
const CONFIG_DIRS = ["skills", "agents", "commands"];

/**
 * Real directories a symlink in the import source may resolve into, beyond the
 * source itself. The operator's own `~/.claude` is routinely symlinked into a
 * dotfiles repo or project checkouts elsewhere under `$HOME`, so links from
 * THAT tree may land anywhere in the home tree. Any other source — a project
 * root, a cloned third-party repo, even one that lives under `$HOME` or inside
 * `~/.claude` (a plugin marketplace clone, an installed skill) — gets no extra
 * roots: its symlinks must stay inside it (#216).
 */
async function trustedLinkRoots(realRoot: string): Promise<string[]> {
  const home = os.homedir();
  const ownConfig = await fs.realpath(path.join(home, ".claude")).catch(() => null);
  if (ownConfig === null || ownConfig !== realRoot) return [];
  const realHome = await fs.realpath(home).catch(() => null);
  return realHome === null ? [] : [realHome];
}

/** Where credentials live, relative to the home directory. */
const CREDENTIAL_STORE_RE =
  /^(\.(ssh|aws|azure|gnupg|kube|docker|password-store|netrc|npmrc|pypirc|pgpass|git-credentials)|\.config\/(gcloud|gh|op|hub)|\.local\/share\/keyrings|Library\/Keychains)(\/|$)/i;

/**
 * True for files that must never end up in a pack, whatever links to them. A
 * skill installed into `~/.claude` is somebody else's content, and one relative
 * link (`../../../.ssh/id_rsa`) would otherwise put a private key in the pack.
 */
function isCredentialStore(real: string, realHome: string): boolean {
  if (/^\.credentials\.json$/i.test(path.basename(real))) return true;
  return CREDENTIAL_STORE_RE.test(path.relative(realHome, real).split(path.sep).join("/"));
}

/**
 * Read a Claude Code config dir into a forward-slash relative path map. Targeted
 * (not a full tree walk): reads the known config files + the skills/agents/
 * commands subtrees, at both the root (`~/.claude` layout) and under `.claude/`
 * (project layout). `.credentials.json` and runtime caches are never touched.
 * Every read goes through `ContainedReader`: symlinks are followed only into
 * the source itself (plus the home tree for the operator's own `~/.claude`),
 * binary files are skipped, and the aggregate byte budget applies. The reader
 * is returned so hook-script bundling reads under the same rules and budget.
 */
async function readTree(root: string): Promise<{
  tree: Map<string, string>;
  warnings: ClaudeCodeWarning[];
  reader: ContainedReader;
}> {
  const realRoot = await fs.realpath(root);
  const tree = new Map<string, string>();
  const warnings: ClaudeCodeWarning[] = [];
  const extraRoots = await trustedLinkRoots(realRoot);
  const realHome = await fs.realpath(os.homedir()).catch(() => os.homedir());
  const reader = new ContainedReader(
    realRoot,
    (source, message) => warnings.push({ source, message }),
    {
      sourceLabel: "Claude Code source",
      rootLabel: "import root",
      escapeNote:
        extraRoots.length > 0
          ? " (links out of your home directory are not followed)"
          : " (links are followed outside the source only when importing your own ~/.claude)",
      extraRoots,
      isOffLimits: (real) => isCredentialStore(real, realHome),
      // Like a bundled hook script: what ships from elsewhere is named.
      onExternalLink: (source, real) =>
        warnings.push({
          source,
          message: `\`${source}\` links out of the import source to \`${real}\` — its contents will ship in the pack; review before publishing.`,
        }),
    },
  );

  // base = "" for the ~/.claude layout; base = ".claude" for a project layout.
  for (const base of ["", ".claude"]) {
    const absBase = base
      ? await reader.containedDir(path.join(realRoot, base), base)
      : realRoot;
    if (absBase === null) continue;
    const prefix = base ? `${base}/` : "";
    for (const f of CONFIG_FILES) {
      const content = await reader.read(path.join(absBase, f), `${prefix}${f}`);
      if (content !== null) tree.set(`${prefix}${f}`, content);
    }
    for (const d of CONFIG_DIRS) {
      const absDir = await reader.containedDir(path.join(absBase, d), `${prefix}${d}`);
      if (absDir !== null) await reader.walkInto(tree, absDir, `${prefix}${d}`);
    }
  }
  return { tree, warnings, reader };
}

/**
 * Import a Claude Code config directory into a full AgentPack file set
 * (manifest + atom files). `rootDir` may be `~/.claude` directly or a project
 * root containing `CLAUDE.md` + `.claude/`. The result mirrors `importClaudeMd`:
 * `files[0]` is the `AGENTPACK.yaml` manifest.
 */
/** Extensions we treat as a bundleable hook script (defense: don't slurp arbitrary files). */
const HOOK_SCRIPT_EXT_RE = /\.(sh|bash|zsh|ts|mts|cts|js|mjs|cjs|py|rb|pl)$/i;
/** Interpreters we'll re-invoke a bundled script with — direct runners, no eval wrappers. */
const SAFE_HOOK_INTERPRETERS = new Set([
  "bash",
  "sh",
  "zsh",
  "node",
  "bun",
  "deno",
  "python",
  "python3",
  "ruby",
  "perl",
  "php",
]);

/** Expand a leading `$HOME` / `~` in a path token to the home directory. */
function expandHome(p: string): string {
  if (p === "~" || p.startsWith("~/")) return path.join(os.homedir(), p.slice(1));
  if (p === "$HOME" || p.startsWith("$HOME/")) {
    return path.join(os.homedir(), p.slice("$HOME".length));
  }
  return p;
}

/** Derive a direct interpreter from a `#!` shebang line (env-prefix stripped). */
function interpreterFromShebang(content: string): string | undefined {
  const first = content.split("\n", 1)[0] ?? "";
  if (!first.startsWith("#!")) return undefined;
  const toks = first.slice(2).trim().split(/\s+/);
  let interp = path.basename(toks[0] ?? "");
  if (interp === "env" && toks[1]) interp = path.basename(toks[1]); // `#!/usr/bin/env bash`
  return interp || undefined;
}

/**
 * Pull the script path out of a hook command, plus the (optional) leading
 * interpreter and any trailing args. The script token is the first one with a
 * recognized script extension — so `node /usr/bin/foo $HOME/x.ts` picks `x.ts`,
 * not the interpreter path, and trailing args are preserved on the rewrite.
 */
function extractScriptRef(
  command: string,
): { interpreter?: string; rawPath: string; trailingArgs: string[] } | null {
  const toks = command.trim().split(/\s+/);
  const idx = toks.findIndex((t) => HOOK_SCRIPT_EXT_RE.test(t));
  if (idx === -1) return null; // no recognizable script token — nothing to bundle
  const prev = idx > 0 ? path.basename(toks[idx - 1]!) : undefined;
  const interpreter = prev && SAFE_HOOK_INTERPRETERS.has(prev) ? prev : undefined;
  return { interpreter, rawPath: toks[idx]!, trailingArgs: toks.slice(idx + 1) };
}

/**
 * Resolve a hook command to a bundled script body. Returns null (and may warn)
 * for a bare PATH binary, an unresolvable/relative path, a path OUTSIDE the
 * imported config tree / `~/.claude`, a missing/oversized/binary file, or a
 * script with no safe interpreter — in which case the importer keeps the
 * original command reference unchanged.
 *
 * The script is read through the import's own `ContainedReader`, so it obeys
 * the same rules as every other file: its real target must be inside the
 * import source (or, for the operator's own `~/.claude`, the home tree), it
 * counts against the same file and byte budgets, and it must be UTF-8 text. A
 * project or cloned repository therefore cannot bundle a script from
 * `~/.claude` or elsewhere in the home directory by naming it in a hook.
 */
async function resolveHookScript(
  command: string,
  rootDir: string,
  reader: ContainedReader,
  warn: (message: string) => void,
): Promise<{
  content: string;
  ext: string;
  interpreter: string;
  trailingArgs: string[];
  baseName: string;
} | null> {
  const ref = extractScriptRef(command);
  if (!ref) return null;
  const abs = expandHome(ref.rawPath);
  if (!path.isAbsolute(abs)) return null; // relative to an unknown base — skip
  if (!HOOK_SCRIPT_EXT_RE.test(abs)) return null; // only bundle things that look like scripts
  // Lexical guard: the declared command path must point inside the imported
  // tree or ~/.claude (blocks a `command: /etc/shadow.sh` outright).
  const lexicalRoots = [path.resolve(rootDir), path.join(os.homedir(), ".claude")];
  if (!lexicalRoots.some((root) => isInsideRoot(root, abs))) {
    warn(
      `Hook command \`${command}\` references \`${ref.rawPath}\`, outside the imported config tree and ~/.claude — not bundled (kept as a reference).`,
    );
    return null;
  }
  // Hook files are commonly symlinked to a dotfiles repo, so the link is
  // followed — but the REAL target must still be a script file (a link inside
  // the tree must not turn `x.sh` into a read of a non-script secret), and the
  // reader decides whether that target is inside an allowed root.
  // realpath ENOENT ⇒ the file doesn't exist.
  const real = await fs.realpath(abs).catch(() => null);
  if (real == null) {
    warn(
      `Hook command \`${command}\` references \`${ref.rawPath}\`, not found on this machine — keeping the command reference (the hook may not run elsewhere).`,
    );
    return null;
  }
  if (!HOOK_SCRIPT_EXT_RE.test(real)) {
    warn(
      `Hook command \`${command}\` resolves to \`${real}\` (via symlink), which is not a script — not bundled.`,
    );
    return null;
  }
  // The reader warns on its own for an escaping, oversized or non-text file.
  const content = await reader.read(abs, ref.rawPath);
  if (content === null) {
    warn(
      `Hook command \`${command}\`: the script \`${ref.rawPath}\` was not bundled — keeping the command reference (the hook may not run elsewhere).`,
    );
    return null;
  }
  const ext = path.extname(abs) || ".sh";
  const interpreter =
    ref.interpreter ??
    interpreterFromShebang(content) ??
    (/\.(sh|bash|zsh)$/i.test(ext) ? "bash" : undefined);
  if (!interpreter || !SAFE_HOOK_INTERPRETERS.has(interpreter)) {
    warn(`Hook script \`${ref.rawPath}\` has no recognizable interpreter — not bundled.`);
    return null;
  }
  // Positive notice: the full script body ships in the pack (secret hygiene).
  warn(
    `Bundled hook script \`${ref.rawPath}\` (${Buffer.byteLength(content)} bytes) into the pack — its full contents will ship; review before publishing.`,
  );
  return {
    content,
    ext,
    interpreter,
    trailingArgs: ref.trailingArgs,
    baseName: path.basename(abs, ext),
  };
}

export async function importClaudeCodeDir(
  rootDir: string,
  opts: ImportClaudeCodeOptions,
): Promise<ImportResult> {
  const { tree, warnings: readWarnings, reader } = await readTree(rootDir);
  const parsed = parseClaudeCode(tree);
  parsed.warnings.unshift(...readWarnings);
  // The reader keeps reporting into `readWarnings` while hook scripts are
  // bundled below; everything past this mark is appended afterwards.
  const treeWarningCount = readWarnings.length;
  // Resolve hook commands that point at real scripts and bundle their bodies, so
  // an installed hook runs on a fresh machine (#90). I/O lives here, not in the
  // pure parser; unresolvable commands keep their reference (warned).
  for (const hook of parsed.hooks) {
    const resolved = await resolveHookScript(hook.command, rootDir, reader, (message) =>
      parsed.warnings.push({ source: "settings.json hooks", message }),
    );
    if (resolved) {
      hook.scriptContent = resolved.content;
      hook.scriptExt = resolved.ext;
      hook.interpreter = resolved.interpreter;
      hook.trailingArgs = resolved.trailingArgs;
      hook.scriptBaseName = resolved.baseName;
    }
  }
  parsed.warnings.push(...readWarnings.slice(treeWarningCount));
  const { manifest, files, warnings } = buildClaudeCodeManifest(parsed, opts);
  const manifestYaml = stringify(manifest, { lineWidth: 0 });
  return {
    manifest,
    files: [{ relativePath: "AGENTPACK.yaml", content: manifestYaml }, ...files],
    warnings,
  };
}
