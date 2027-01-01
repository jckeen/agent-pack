// Read-side containment shared by the directory importers. Extracted from the
// Agent Plugins importer (#215) so every sibling that walks an import source
// applies the same rules (#216): a symlink is followed only when its REAL
// target stays inside an allowed root, cycles are cut and link fan-out is
// capped, binary files are skipped rather than corrupted through UTF-8
// decoding, and a per-file plus an aggregate byte budget bound what the
// importer will hold in memory.

import { isUtf8 } from "node:buffer";
import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import { isInsideOrEqual } from "../exports/outputSafety.js";

export const MAX_IMPORT_FILES = 5000;
export const MAX_IMPORT_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_IMPORT_TOTAL_BYTES = 50 * 1024 * 1024;
/** Directory visits per import — bounds a symlink lattice that holds few files. */
export const MAX_IMPORT_DIRS = 10_000;
/**
 * Directory entries examined per import. Skipped files count here and nowhere
 * else, so this bounds links that lead back to the same skipped files.
 */
export const MAX_IMPORT_ENTRIES = 100_000;

const SUBTREE_IGNORE = new Set([
  ".git",
  "node_modules",
  ".DS_Store",
  "__pycache__",
  ".venv",
]);

export type ContainedReaderWarn = (source: string, message: string) => void;

export interface ContainedReaderOptions {
  /** Subject of the budget errors, e.g. `Agent Plugins source`. */
  sourceLabel: string;
  /** What the containment root is called in warnings, e.g. `plugin root`. */
  rootLabel: string;
  /** Appended to the symlink-escape warning (leading space included). */
  escapeNote?: string;
  /** Appended to the non-UTF-8 warning (leading space included). */
  binaryNote?: string;
  /**
   * Additional REAL directories a symlink may resolve into. Empty for
   * third-party input; an importer reading the operator's own config passes
   * the trees that config legitimately links to.
   */
  extraRoots?: readonly string[];
  /** REAL paths that are never read, even inside an allowed root (credential stores). */
  isOffLimits?: (real: string) => boolean;
  /** Told once about every link that is followed out of the source itself. */
  onExternalLink?: (rel: string, real: string) => void;
  /** Overrides `MAX_IMPORT_ENTRIES`. */
  maxEntries?: number;
}

/** True when `abs` is `root` or lexically inside it. */
export function isInsideRoot(root: string, abs: string): boolean {
  return isInsideOrEqual(root, abs);
}

/**
 * Tracks the aggregate byte budget for importers that keep their own walk
 * (they skip symlinks entirely, so only the memory bound is shared).
 */
export class ImportByteBudget {
  private totalBytes = 0;

  constructor(private readonly sourceLabel: string) {}

  /** Account for `bytes`; throws once the aggregate budget is exceeded. */
  add(bytes: number): void {
    this.totalBytes += bytes;
    if (this.totalBytes > MAX_IMPORT_TOTAL_BYTES) {
      throw new Error(
        `${this.sourceLabel} exceeds the ${MAX_IMPORT_TOTAL_BYTES}-byte total budget; refusing to import.`,
      );
    }
  }
}

/** Reader with the containment/budget/binary rules applied uniformly. */
export class ContainedReader {
  private count = 0;
  private totalBytes = 0;
  private dirCount = 0;
  private entryCount = 0;
  /** Real paths already found not to be text; another link does not re-read them. */
  private readonly binaryPaths = new Set<string>();
  private readonly allowedRoots: string[];
  private readonly externalLinks = new Set<string>();

  constructor(
    private readonly realRoot: string,
    private readonly warn: ContainedReaderWarn,
    private readonly options: ContainedReaderOptions,
  ) {
    this.allowedRoots = [realRoot, ...(options.extraRoots ?? [])];
  }

  private isAllowed(real: string): boolean {
    return this.allowedRoots.some((root) => isInsideRoot(root, real));
  }

  private warnEscape(rel: string): void {
    this.warn(
      rel,
      `\`${rel}\` is a symlink escaping the ${this.options.rootLabel} — not read${this.options.escapeNote ?? ""}.`,
    );
  }

  /**
   * Check the real target of `rel`: false (with a warning) when it may not be
   * read. `isLink` says that `rel` itself is the link that leads there.
   */
  private admit(rel: string, real: string, isLink: boolean): boolean {
    if (!this.isAllowed(real)) {
      this.warnEscape(rel);
      return false;
    }
    if (this.options.isOffLimits?.(real)) {
      this.warn(rel, `\`${rel}\` leads to \`${real}\`, a credential store — not read.`);
      return false;
    }
    if (isLink && !isInsideRoot(this.realRoot, real) && !this.externalLinks.has(rel)) {
      this.externalLinks.add(rel);
      this.options.onExternalLink?.(rel, real);
    }
    return true;
  }

  private warnBinary(rel: string): void {
    this.warn(
      rel,
      `\`${rel}\` is not UTF-8 text — skipped rather than corrupted${this.options.binaryNote ?? ""}.`,
    );
  }

  /**
   * Resolve a directory that may be a symlink: returns its real path when it
   * is a directory whose real target stays inside an allowed root; null (with
   * a warning for escapes) otherwise.
   */
  async containedDir(abs: string, rel: string): Promise<string | null> {
    const lstat = await fs.lstat(abs).catch(() => null);
    if (!lstat) return null;
    if (!lstat.isSymbolicLink() && !lstat.isDirectory()) return null;
    const real = await fs.realpath(abs).catch(() => null);
    if (real === null) return null;
    if (!this.admit(rel, real, lstat.isSymbolicLink())) return null;
    const stat = await fs.stat(real).catch(() => null);
    return stat?.isDirectory() ? real : null;
  }

  /**
   * Read one file if it passes every gate; null otherwise. Symlinks are
   * followed but the REAL target must stay inside an allowed root. The real
   * path is checked for every file, not only when the last path component is
   * a symlink, so a symlinked directory earlier in `abs` cannot slip through.
   */
  async read(abs: string, rel: string): Promise<string | null> {
    const lstat = await fs.lstat(abs).catch(() => null);
    if (!lstat) return null;
    const real = await fs.realpath(abs).catch(() => null);
    if (real === null) {
      this.warnEscape(rel);
      return null;
    }
    if (!this.admit(rel, real, lstat.isSymbolicLink())) return null;
    const target = real;
    const stat = await fs.stat(target).catch(() => null);
    if (!stat?.isFile()) return null;
    if (stat.size > MAX_IMPORT_FILE_BYTES) {
      this.warn(
        rel,
        `\`${rel}\` exceeds the ${MAX_IMPORT_FILE_BYTES}-byte per-file limit — skipped.`,
      );
      return null;
    }
    if (this.binaryPaths.has(target)) {
      this.warnBinary(rel);
      return null;
    }
    if (this.count + 1 > MAX_IMPORT_FILES) {
      throw new Error(
        `${this.options.sourceLabel} has more than ${MAX_IMPORT_FILES} files; refusing to import.`,
      );
    }
    if (this.totalBytes + stat.size > MAX_IMPORT_TOTAL_BYTES) {
      throw new Error(
        `${this.options.sourceLabel} exceeds the ${MAX_IMPORT_TOTAL_BYTES}-byte total budget; refusing to import.`,
      );
    }
    const buf = await this.readPinned(target);
    if (buf === null) {
      this.warn(
        rel,
        `\`${rel}\` changed while it was being read — not read${this.options.escapeNote ?? ""}.`,
      );
      return null;
    }
    // Re-check the budget against the bytes actually read — the pre-read
    // stat.size is advisory (the file may have grown in between).
    if (
      buf.length > MAX_IMPORT_FILE_BYTES ||
      this.totalBytes + buf.length > MAX_IMPORT_TOTAL_BYTES
    ) {
      throw new Error(
        `${this.options.sourceLabel} exceeds the ${MAX_IMPORT_TOTAL_BYTES}-byte total budget; refusing to import.`,
      );
    }
    // NUL check catches most binaries cheaply; isUtf8 catches the rest
    // (e.g. Latin-1) that UTF-8 decoding would corrupt via replacement chars.
    if (buf.includes(0) || !isUtf8(buf)) {
      this.binaryPaths.add(target);
      this.warnBinary(rel);
      return null;
    }
    this.count += 1;
    this.totalBytes += buf.length;
    return buf.toString("utf8");
  }

  /**
   * Read the bytes of `target` (a real, contained path) from ONE open handle,
   * after confirming the handle is the file that path names. The path was
   * validated a moment ago, but a path is not a file: if it, or a directory
   * above it, was replaced with a link in between, the handle points somewhere
   * else — its device/inode no longer match the path's — and nothing is read
   * from it. Returns null in that case.
   */
  private async readPinned(target: string): Promise<Buffer | null> {
    const handle = await fs
      .open(target, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW)
      .catch(() => null);
    if (handle === null) return null;
    try {
      const [opened, realNow, named] = await Promise.all([
        handle.stat(),
        fs.realpath(target).catch(() => null),
        fs.lstat(target).catch(() => null),
      ]);
      if (
        realNow !== target ||
        named === null ||
        !opened.isFile() ||
        named.dev !== opened.dev ||
        named.ino !== opened.ino
      ) {
        return null;
      }
      return await handle.readFile();
    } finally {
      await handle.close();
    }
  }

  /**
   * Walk `absDir` (already a real, contained path — callers resolve through
   * `containedDir`) into `tree` under `relDir`. A directory reached again
   * through a link is walked again at its new logical location, because two
   * locations can mean two different things (a skill's `reference/` link to
   * the `commands/` directory must not swallow the commands). Only a link back
   * to a directory currently being walked — a cycle — is skipped, and the
   * total number of directory visits and entries examined is capped.
   */
  async walkInto(tree: Map<string, string>, absDir: string, relDir: string): Promise<void> {
    await this.walk(tree, absDir, relDir, new Set());
  }

  private async walk(
    tree: Map<string, string>,
    absDir: string,
    relDir: string,
    ancestors: ReadonlySet<string>,
  ): Promise<void> {
    if (ancestors.has(absDir)) return;
    this.dirCount += 1;
    if (this.dirCount > MAX_IMPORT_DIRS) {
      throw new Error(
        `${this.options.sourceLabel} has more than ${MAX_IMPORT_DIRS} directories (counting each link to one); refusing to import.`,
      );
    }
    const chain = new Set(ancestors).add(absDir);
    const entries = await fs.readdir(absDir, { withFileTypes: true }).catch(() => []);
    const maxEntries = this.options.maxEntries ?? MAX_IMPORT_ENTRIES;
    for (const entry of entries) {
      this.entryCount += 1;
      if (this.entryCount > maxEntries) {
        throw new Error(
          `${this.options.sourceLabel} has more than ${maxEntries} entries (counting each link to one); refusing to import.`,
        );
      }
      if (SUBTREE_IGNORE.has(entry.name)) continue;
      const abs = path.join(absDir, entry.name);
      const rel = `${relDir}/${entry.name}`;
      const lstat = await fs.lstat(abs).catch(() => null);
      if (!lstat) continue;
      if (lstat.isSymbolicLink()) {
        const real = await fs.realpath(abs).catch(() => null);
        if (real === null) {
          this.warnEscape(rel);
          continue;
        }
        const realStat = await fs.stat(real).catch(() => null);
        if (realStat?.isDirectory()) {
          if (!this.admit(rel, real, true)) continue;
          await this.walk(tree, real, rel, chain);
          continue;
        }
        // A symlink to a file falls through to read() below, which checks it.
      } else if (lstat.isDirectory()) {
        // Normalize to the real path so the cycle check is canonical even
        // when an ancestor was reached through an internal symlink.
        const real = await fs.realpath(abs).catch(() => null);
        if (real !== null) await this.walk(tree, real, rel, chain);
        continue;
      }
      const content = await this.read(abs, rel);
      if (content !== null) tree.set(rel, content);
    }
  }
}
