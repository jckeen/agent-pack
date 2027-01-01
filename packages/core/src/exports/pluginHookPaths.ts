/** `$CLAUDE_PROJECT_DIR/.claude/`, braced or not, with an optional quote before the slash. */
const PROJECT_CONFIG_REF =
  /\$(?:\{CLAUDE_PROJECT_DIR\}|CLAUDE_PROJECT_DIR)(["']?)\/\.claude\//g;

const COMMAND_KEYS = ["command", "commandWindows"] as const;

/**
 * Point hook commands at the files the plugin ships (#287).
 *
 * The claude-code adapter emits hook commands for a project install, as
 * `${CLAUDE_PROJECT_DIR}/.claude/hooks/<script>`. A plugin install writes
 * nothing under the project, so that path does not exist there, and Claude Code
 * treats "No such file" as a non-blocking error: a guard hook stops guarding.
 *
 * A reference is rewritten only when its file is in the plugin. Any other
 * `.claude/` reference may be a file the project itself owns, so it is kept and
 * reported.
 *
 * @param pluginPaths plugin-relative paths relocated from `.claude/`.
 */
export function rewriteHookPathsForPlugin(
  hooks: Record<string, unknown>,
  pluginPaths: Iterable<string>,
  warnings: string[],
): Record<string, unknown> {
  // Longest first, so `hooks/a b.sh` wins over `hooks/a`.
  const shipped = [...pluginPaths].sort((a, b) => b.length - a.length);

  const rewriteCommand = (command: string): string =>
    command.replace(PROJECT_CONFIG_REF, (match, quote: string, offset: number) => {
      const rest = command.slice(offset + match.length);
      const file = shipped.find((p) => rest.startsWith(p) && endsToken(rest[p.length]));
      if (file !== undefined) return `\${CLAUDE_PLUGIN_ROOT}${quote}/`;
      warnings.push(
        `Hook command \`${command}\` uses \`.claude/${/^[^\s"']*/.exec(rest)![0]}\` in the project, which this plugin does not include. The hook fails wherever that file is missing. Bundle the script with \`handler.script_path\`.`,
      );
      return match;
    });

  const visit = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(visit);
    if (value === null || typeof value !== "object") return value;
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      out[key] =
        typeof child === "string" && (COMMAND_KEYS as readonly string[]).includes(key)
          ? rewriteCommand(child)
          : visit(child);
    }
    return out;
  };

  return visit(hooks) as Record<string, unknown>;
}

function endsToken(char: string | undefined): boolean {
  return char === undefined || /[\s"';&|<>()]/.test(char);
}
