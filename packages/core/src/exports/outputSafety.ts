// Shared write-side containment for everything that materializes files into a
// caller-chosen output directory (exporters, `writeImport`). A lexical
// `path.relative` check alone is not containment: a symlink already sitting in
// the output directory redirects the write wherever it points. Every write
// here is checked against the REAL directory it lands in.

import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import type { AgentPackManifest } from "../schema/types.js";

/**
 * True when the relative path `rel` (from `path.relative`) climbs out of its
 * base. Only the exact parent component counts: a name that merely begins
 * with two dots (`..data`) is an ordinary entry.
 */
export function relEscapes(rel: string): boolean {
  return (
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    rel.startsWith("../") ||
    path.isAbsolute(rel)
  );
}

/** True when `child` is strictly inside `parent` (lexical). */
export function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== "" && !relEscapes(rel);
}

/** True when `child` is `parent` or lexically inside it. */
export function isInsideOrEqual(parent: string, child: string): boolean {
  return !relEscapes(path.relative(parent, child));
}

/**
 * Create `outDir` if needed and return both its resolved path (what callers
 * report back) and its real path (what every write is contained against).
 */
export async function prepareOutDir(
  outDir: string,
): Promise<{ outDir: string; realOut: string }> {
  const resolved = path.resolve(outDir);
  await fs.mkdir(resolved, { recursive: true });
  return { outDir: resolved, realOut: await fs.realpath(resolved) };
}

/**
 * Refuse a planned file set in which one path is also a directory prefix of
 * another (`a` and `a/b`). Checked before the first write so the conflict
 * cannot leave a half-written output directory behind.
 */
export function assertNoPathConflicts(relPaths: readonly string[]): void {
  const normalized = relPaths.map((p) =>
    p
      .split(/[\\/]+/)
      .filter(Boolean)
      .join("/"),
  );
  const files = new Set(normalized);
  for (const p of normalized) {
    const segments = p.split("/");
    for (let i = 1; i < segments.length; i++) {
      const ancestor = segments.slice(0, i).join("/");
      if (files.has(ancestor)) {
        throw new Error(
          `Refusing to export: \`${ancestor}\` is planned as a file but \`${p}\` needs it to be a directory.`,
        );
      }
    }
  }
}

/**
 * Real paths of everything a pack is compiled FROM: the manifest plus each
 * atom's default and per-target variant source. A destructive cleanup must
 * never reach these (see `removeManagedPaths`). Sources that do not exist are
 * left out — there is nothing there to lose.
 */
export async function packSourceRealPaths(loaded: {
  manifest: AgentPackManifest;
  packRoot: string;
  manifestPath: string;
}): Promise<string[]> {
  const declared = [loaded.manifestPath];
  for (const atom of loaded.manifest.atoms) {
    if (atom.path !== undefined) declared.push(path.resolve(loaded.packRoot, atom.path));
    for (const variant of Object.values(atom.variants ?? {})) {
      if (variant?.path !== undefined) {
        declared.push(path.resolve(loaded.packRoot, variant.path));
      }
    }
  }
  const real: string[] = [];
  for (const abs of declared) {
    const resolved = await fs.realpath(abs).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT" || err.code === "ENOTDIR") return null;
      throw err;
    });
    if (resolved !== null) real.push(resolved);
  }
  return real;
}

/**
 * Remove the paths an exporter owns before it writes, so re-exporting a
 * narrower profile into a reused directory cannot retain the wider profile's
 * hooks/commands (a later import of the "safe" output would resurrect them).
 *
 * The whole set is validated before anything is deleted, so a refusal leaves
 * the previous output intact:
 *  - a symlink at a managed path is refused rather than removed or followed
 *    (it would redirect the write outside outDir);
 *  - a managed path that contains, or sits inside, one of `sourcePaths` is
 *    refused — exporting into the pack's own directory must not delete the
 *    atoms the pack is built from;
 *  - managed paths are only replaced when `isPreviousExport` recognizes the
 *    directory as an earlier export. Names like `hooks/` or `README.md` are
 *    just as likely to be the user's own, and those must not be deleted.
 */
export async function removeManagedPaths(
  realOut: string,
  managedPaths: readonly string[],
  sourcePaths: readonly string[],
  isPreviousExport: (realOut: string) => Promise<boolean>,
): Promise<void> {
  const doomed: string[] = [];
  const present: string[] = [];
  for (const rel of managedPaths) {
    const abs = path.join(realOut, rel);
    const lstat = await fs.lstat(abs).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return null;
      throw err;
    });
    if (!lstat) continue;
    if (lstat.isSymbolicLink()) {
      throw new Error(
        `Refusing to export: \`${rel}\` in the output directory is a symlink — writes through it could land outside outDir. Remove it and re-run.`,
      );
    }
    const overlap = sourcePaths.find(
      (source) => isInsideOrEqual(abs, source) || isInsideOrEqual(source, abs),
    );
    if (overlap !== undefined) {
      throw new Error(
        `Refusing to export: \`${rel}\` in the output directory holds this pack's own source (${overlap}), and this export replaces that path. Choose an output directory outside the pack's source files.`,
      );
    }
    doomed.push(abs);
    present.push(`\`${rel}\``);
  }
  if (doomed.length > 0 && !(await isPreviousExport(realOut))) {
    throw new Error(
      `Refusing to export: this export replaces ${present.join(", ")} in the output directory, which does not look like an earlier export of the same kind. Choose an empty output directory, or move those paths away first.`,
    );
  }
  for (const abs of doomed) {
    await fs.rm(abs, { recursive: true, force: true });
  }
}

/** True when `rel` under `realOut` is a regular file whose text satisfies `test`. */
export async function hasFile(
  realOut: string,
  rel: string,
  test: (text: string) => boolean = () => true,
): Promise<boolean> {
  const abs = path.join(realOut, rel);
  const lstat = await fs.lstat(abs).catch(() => null);
  return lstat?.isFile() === true && test(await fs.readFile(abs, "utf8"));
}

/**
 * Walk from `realOut` down to the directory that will hold `relDir`, creating
 * what is missing ONE component at a time. Each component is validated before
 * anything is created beneath it, so a symlink in the output directory that
 * points elsewhere is refused before a single directory is made on the other
 * side (a recursive mkdir would create them first). Returns the real path of
 * the directory.
 */
async function ensureContainedDir(
  realOut: string,
  relDir: string,
  relPath: string,
): Promise<string> {
  let current = realOut;
  // Split on the platform separator only: on POSIX a backslash is an ordinary
  // filename character, and splitting on it would turn the single name
  // `x\..\..` into parent steps.
  for (const segment of relDir.split(path.sep).filter((s) => s !== "" && s !== ".")) {
    if (segment === "..") {
      throw new Error(`Refusing to write outside outDir: ${relPath}`);
    }
    const next = path.join(current, segment);
    let lstat = await fs.lstat(next).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return null;
      throw err;
    });
    if (lstat === null) {
      await fs.mkdir(next).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== "EEXIST") throw err;
      });
      lstat = await fs.lstat(next);
    }
    if (lstat.isSymbolicLink()) {
      const real = await fs.realpath(next);
      if (!isInside(realOut, real)) {
        throw new Error(`Refusing to write through a symlink outside outDir: ${relPath}`);
      }
      current = real;
    } else {
      current = next;
    }
    if (!(await fs.stat(current)).isDirectory()) {
      throw new Error(
        `Refusing to write ${relPath}: \`${segment}\` in the output directory is not a directory.`,
      );
    }
  }
  return current;
}

/**
 * Write one file under `realOut` (which must already be a real path). Returns
 * the path relative to `realOut`.
 *
 * Checks, in order: the path is lexically inside `realOut`; every directory
 * on the way really is inside it (see `ensureContainedDir`); the target is not
 * a symlink. The file is then opened WITHOUT truncation and with O_NOFOLLOW,
 * and the open handle is compared with what the checked path names before any
 * byte is changed — so if the directory was swapped for a link between the
 * check and the open, the file reached through it is closed untouched instead
 * of being overwritten.
 */
export async function writeContainedFile(
  realOut: string,
  relPath: string,
  content: string | Uint8Array,
): Promise<string> {
  const absPath = path.resolve(realOut, relPath);
  if (!isInside(realOut, absPath)) {
    throw new Error(`Refusing to write outside outDir: ${relPath}`);
  }
  const relDir = path.relative(realOut, path.dirname(absPath));
  const realDir = await ensureContainedDir(realOut, relDir, relPath);
  const target = path.join(realDir, path.basename(absPath));
  const existing = await fs.lstat(target).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });
  if (existing?.isSymbolicLink()) {
    throw new Error(`Refusing to write through a symlink at ${relPath}`);
  }
  // Opening a FIFO for writing would wait forever for a reader.
  if (existing && !existing.isFile()) {
    throw new Error(`Refusing to write ${relPath}: it exists and is not a regular file.`);
  }
  // A hard link shares its content with a file that may be outside outDir:
  // replace the entry rather than the content.
  if (existing && existing.nlink > 1) await fs.unlink(target);
  // O_NOFOLLOW refuses a symlink that appears at the file path after the
  // lstat. No O_TRUNC: nothing is modified until the handle is verified.
  const handle = await fs.open(
    target,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_NOFOLLOW,
  );
  try {
    await assertHandleIsPath(handle, realDir, target, relPath);
    await handle.truncate(0);
    await handle.writeFile(content);
  } finally {
    await handle.close();
  }
  return path.relative(realOut, absPath);
}

/**
 * Confirm an open handle is the file the checked path names: the directory
 * still resolves to itself (no component became a symlink) and the path's
 * device/inode match the handle's. A handle opened through a swapped
 * directory points at a different file and fails here.
 */
async function assertHandleIsPath(
  handle: fs.FileHandle,
  realDir: string,
  target: string,
  relPath: string,
): Promise<void> {
  const [opened, dirNow, named] = await Promise.all([
    handle.stat(),
    fs.realpath(realDir).catch(() => null),
    fs.lstat(target).catch(() => null),
  ]);
  if (
    dirNow !== realDir ||
    named === null ||
    !named.isFile() ||
    named.dev !== opened.dev ||
    named.ino !== opened.ino
  ) {
    throw new Error(
      `Refusing to write ${relPath}: the output directory changed while it was being written.`,
    );
  }
}
