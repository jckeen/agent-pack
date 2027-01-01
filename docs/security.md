# Security Model

AgentPacks can alter agent behavior, expose data, run commands, install hooks, call APIs, access secrets, and write files. Treat them like software supply-chain artifacts.

## Principles

1. **Default to safe profiles.** `exports.default_profile: safe` is recommended.
2. **Never hide permissions.** The plan output names every category and the atoms that requested it.
3. **Warn loudly** on hooks, shell execution, secrets, network, repo write, package install.
4. **Honest about platforms** — adapter outputs for evolving platform surfaces (ChatGPT Apps SDK, Codex hooks) are marked conservative/experimental.
5. **No silent capability escalation.** Pack-level `permissions:` declarations describe the _possible_ surface; the **active** surface is determined by the resolved atom subset.
6. **Reversibility is a feature.** Every install writes a WAL-protected install manifest at `.agentpack/installed/<packId>.json` with per-file SHA-256 + backup paths, so `agentpack uninstall <packId>` restores the project to its pre-install state. The hash-chained `.agentpack/history.jsonl` lets `agentpack rollback` walk back through multiple installs.

## Permission categories

`filesystem.read`, `filesystem.write`, `shell.execution`, `network.access`, `secrets.env`, `mcp.server`, `external_api.access`, `browser.access`, `repo.modification`, `git.operations`, `package.installation`, `user_data.access`, `private_context.access`, `model_provider_key.access`.

Each category has a default risk level (`filesystem.read: low`, `shell.execution: high`, `package.installation: critical`, etc.). Atom-declared permissions are unioned across the included atom set.

## Implicit per-atom-type escalations

- `hook` atoms always imply `shell.execution + filesystem.write`.
- `mcp_server` atoms always imply `mcp.server`; with `env:` they also imply `secrets.env`.

## Risk computation

`computeRisk` returns the **max** over:

- Each included atom's declared `risk_level`.
- The implicit risk of each requested permission (`shell.execution → high`, `secrets.env → high`, `package.installation → critical`, …).
- The presence of high-risk atom types (`hook` → `high`).
- The presence of secrets-bearing MCP servers (`high`).
- Pack-level `permissions.package_installation: true` → `critical`.
- Pack-level `permissions.model_provider_key_access: true` → `critical`.
- The combo `shell + secrets + network + filesystem.write` (any source) → `critical`.

The result is `low | medium | high | critical`, with a human-readable `reasons[]` array surfaced in CLI warnings and the registry UI.

## Profiles and safety

| Profile      | Allowed                                                            | Disallowed                                                |
| ------------ | ------------------------------------------------------------------ | --------------------------------------------------------- |
| `safe`       | instructions, rules, skills (no scripts), templates, evals         | hooks, MCP-with-secrets, install scripts, shell execution |
| `standard`   | + commands, subagents (no privileged tools)                        | hooks, MCP-with-secrets                                   |
| `full`       | hooks, MCP, scripts, automation (warnings required)                | —                                                         |
| `enterprise` | `full` + policy requirements (signature, lockfile, admin approval) | —                                                         |

The convention is enforced by the pack author in `profiles:` blocks. The validator surfaces wildcard mismatches and unresolved references.

## Secrets

`permissions.secrets.required` lists secrets the pack may need at runtime. Each secret may declare `required_for: [ "<atom_id>" | "<type>:*" ]`. The permission-summary engine only surfaces a secret when an atom it is required for is in the resolved set.

## Future security work (Phase 4+)

- Sigstore/cosign-style signing on published versions
- Verified-publisher status in the registry
- Automated security scans, malicious-package reports, quarantine
- Lockfiles with atom-level checksums
- Enterprise policy-as-code (allowlists, blocklists, admin approval flows)

## Anti-features in MVP

- The CLI **never writes outside `--out`** during `pack export`, `pack plugin`, `pack agent-plugin`, `pack chat`, `pack mcpb`, or `import`. Containment is checked on the real path of every write, one directory at a time, so a symlink already sitting in the output directory is refused instead of followed — before anything is created on the far side of it.
- `pack plugin`, `pack agent-plugin`, and `pack chat` replace their own component paths in `--out`. They check every such path first and **refuse to delete a path that holds the pack's own source files**, and `pack chat` compiles the whole bundle before it removes anything. They also refuse a directory that holds such a path but is not an earlier export of the same kind, so your own `hooks/`, `commands/`, `skills/`, or `README.md` is never deleted.
- **What these checks do not cover:** another process rewriting the output or import directory _while_ the command runs. A file is opened without following a final symlink and is compared with the checked path before it is read, truncated, or written, so a directory swapped for a link mid-run does not expose or overwrite the file behind it. Deleting (the component-path cleanup above, and `import --into` removing a stale atom file) works on a path that was checked a moment earlier and has no such second check, and a swapped directory can still receive a new empty file. Do not point `--out`, `--into`, or an import source at a directory that an untrusted process can write to.
- Directory importers **never follow a symlink out of the import source**. The one exception is `import --from claude-code` on your own `~/.claude`, whose links may resolve elsewhere under your home directory (the usual dotfiles layout); a project or cloned repository gets no such allowance, even when it lives under `$HOME` or inside `~/.claude` (a plugin clone, for example). Every link followed that way is named in a warning, because what it leads to ships in the pack, and common credential stores (`~/.ssh`, `~/.aws`, `~/.config/gh`, `.credentials.json`, and similar) are never read through a link. Hook scripts bundled by that importer follow the same rule and the same size budget.
- The ChatGPT adapter **never claims** automatic installation; output is a skeleton that must be reviewed and registered manually.
- No adapter silently drops dangerous atoms — they appear in `warnings[]` and `unsupportedAtoms[]` on the install plan.
