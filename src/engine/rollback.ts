import path from "node:path";
import { readdir } from "node:fs/promises";
import {
  pathExists,
  readBytesIfExists,
  readTextIfExists,
  removeEmptyDir,
  removeIfExists,
  sha256,
  writeBytes,
  writeText,
} from "../fsutil.js";
import { MANIFEST_FILENAME } from "../harness/manifest.js";
import { assertPathInsideRoot, isPathInsideRoot } from "../pathsafety.js";
import type { BackupManifest } from "../types.js";
import { STATE_DIR } from "../version.js";

export interface RollbackResult {
  backupId: string;
  restored: string[];
  removed: string[];
}

export interface RollbackAllResult {
  backups: RollbackResult[];
  removedManifest: boolean;
  prunedState: boolean;
}

export async function rollbackMigration(root: string, backupId?: string, homeDir?: string, force = false): Promise<RollbackResult> {
  const resolved = path.resolve(root);
  const id = backupId ?? (await latestBackupId(resolved));
  if (!id) {
    throw new Error("No rigswap backups found in .rigswap/backups/.");
  }
  const backupRoot = path.join(resolved, STATE_DIR, "backups", id);
  const manifestText = await readTextIfExists(path.join(backupRoot, "manifest.json"));
  if (!manifestText) {
    throw new Error(`Backup ${id} is missing manifest.json.`);
  }
  const manifest = JSON.parse(manifestText) as BackupManifest;
  const resolvedHome = homeDir ?? manifest.homeDir;
  const restored: string[] = [];
  const removed: string[] = [];
  const drifted: string[] = [];
  for (const file of manifest.files) {
    if (!file.generatedHash) {
      continue;
    }
    const target = resolveRollbackTarget(resolved, file.path, resolvedHome);
    const current = await readBytesIfExists(target);
    const latest = await latestRecordedHash(resolved, file.path);
    const matchesLatest = current !== undefined && latest !== undefined && sha256(current) === latest;
    if (
      current !== undefined &&
      !matchesLatest &&
      sha256(current) !== file.generatedHash &&
      sha256(normalizeMaybe(current)) !== file.generatedHash
    ) {
      drifted.push(file.path);
    }
  }
  if (drifted.length > 0 && !force) {
    throw new Error(
      `Refusing rollback because generated files were edited after migration: ${drifted.join(", ")}. Re-run with --force to discard those edits. The backup was kept.`,
    );
  }

  for (const file of [...manifest.files].reverse()) {
    const target = resolveRollbackTarget(resolved, file.path, resolvedHome);
    if (file.existed && file.backupPath) {
      const backupFile = assertPathInsideRoot(
        backupRoot,
        path.resolve(backupRoot, file.backupPath),
        `rollback backup ${file.backupPath}`,
      );
      const previous = await readBytesIfExists(backupFile);
      if (previous === undefined) {
        throw new Error(`Backup ${id} is missing ${file.backupPath}.`);
      }
      await writeBytes(target, previous);
      restored.push(file.path);
    } else {
      await removeIfExists(target);
      removed.push(file.path);
    }
  }

  const dirs = [...(manifest.createdDirs ?? [])].sort((left, right) => right.length - left.length);
  for (const relative of dirs) {
    const dir = resolveRollbackTarget(resolved, relative, resolvedHome, `rollback directory ${relative}`);
    await removeEmptyDir(dir);
  }
  for (const file of removed) {
    const target = resolveRollbackTarget(resolved, file, resolvedHome);
    const pruneRoot = resolvedHome && isPathInsideRoot(resolvedHome, target) && !isPathInsideRoot(resolved, target)
      ? resolvedHome
      : resolved;
    await pruneEmptyParents(pruneRoot, target);
  }

  await removeIfExists(backupRoot);
  await pruneRigswapState(resolved);

  return { backupId: id, restored, removed };
}

export async function rollbackAll(
  root: string,
  options: { removeManifest?: boolean; manifestPath?: string; homeDir?: string; force?: boolean } = {},
): Promise<RollbackAllResult> {
  const resolved = path.resolve(root);
  if (!options.force) {
    await assertRollbackAllSafe(resolved, options.homeDir);
  }
  const backups: RollbackResult[] = [];
  while (await latestBackupId(resolved)) {
    backups.push(await rollbackMigration(resolved, undefined, options.homeDir, Boolean(options.force)));
  }
  if (backups.length === 0 && !options.removeManifest) {
    throw new Error("No rigswap backups found in .rigswap/backups/.");
  }

  let removedManifest = false;
  if (options.removeManifest) {
    const manifestPath = options.manifestPath ?? path.join(resolved, MANIFEST_FILENAME);
    if (await pathExists(manifestPath)) {
      await removeIfExists(manifestPath);
      removedManifest = true;
    }
    await pruneRigswapState(resolved);
    const stateDir = path.join(resolved, STATE_DIR);
    if (await pathExists(stateDir)) {
      const leftovers = await readdir(stateDir);
      if (leftovers.length === 0) {
        await removeIfExists(stateDir);
      }
    }
  }

  return {
    backups,
    removedManifest,
    prunedState: !(await pathExists(path.join(resolved, STATE_DIR))),
  };
}

function resolveRollbackTarget(root: string, filePath: string, homeDir?: string, label = `rollback target ${filePath}`): string {
  if (filePath.startsWith("~/") || filePath.startsWith("~\\")) {
    if (!homeDir) {
      throw new Error(`Backup refers to ${filePath} but no home directory is available.`);
    }
    return assertPathInsideRoot(homeDir, path.join(homeDir, filePath.slice(2)), label);
  }
  const resolved = path.isAbsolute(filePath) ? path.resolve(filePath) : path.resolve(root, filePath);
  if (isPathInsideRoot(root, resolved)) {
    return resolved;
  }
  if (homeDir && isPathInsideRoot(homeDir, resolved)) {
    return resolved;
  }
  return assertPathInsideRoot(root, resolved, label);
}

async function pruneEmptyParents(root: string, filePath: string): Promise<void> {
  let current = path.dirname(filePath);
  while (current.startsWith(root) && current !== root) {
    const removed = await removeEmptyDir(current);
    if (!removed) {
      break;
    }
    current = path.dirname(current);
  }
}

async function pruneRigswapState(root: string): Promise<void> {
  const stateDir = path.join(root, STATE_DIR);
  const backupsDir = path.join(stateDir, "backups");
  await removeEmptyDir(backupsDir);
  const remaining = (await pathExists(backupsDir))
    ? (await readdir(backupsDir, { withFileTypes: true })).filter((entry) => entry.isDirectory())
    : [];
  if (remaining.length > 0) {
    return;
  }
  await removeIfExists(path.join(stateDir, "manifest.json"));
  await removeIfExists(path.join(stateDir, "state.json"));
  await removeIfExists(path.join(stateDir, "managed.json"));
  await removeIfExists(backupsDir);
  await removeEmptyDir(stateDir);
  if (await pathExists(stateDir)) {
    const leftovers = await readdir(stateDir);
    if (leftovers.length === 0) {
      await removeIfExists(stateDir);
    }
  }
}

function normalizeMaybe(content: Buffer): string {
  return content.toString("utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

async function assertRollbackAllSafe(root: string, homeDir?: string): Promise<void> {
  const backupsDir = path.join(root, STATE_DIR, "backups");
  if (!(await pathExists(backupsDir))) {
    return;
  }
  const ids = [];
  for (const entry of (await readdir(backupsDir, { withFileTypes: true })).filter((item) => item.isDirectory())) {
    if (await pathExists(path.join(backupsDir, entry.name, "manifest.json"))) {
      ids.push(entry.name);
    }
  }
  ids.sort().reverse();
  const virtual = new Map<string, Buffer | undefined>();
  for (const id of ids) {
    const backupRoot = path.join(backupsDir, id);
    const manifestText = await readTextIfExists(path.join(backupRoot, "manifest.json"));
    if (!manifestText) {
      throw new Error(`Backup ${id} is missing manifest.json.`);
    }
    const manifest = JSON.parse(manifestText) as BackupManifest;
    const resolvedHome = homeDir ?? manifest.homeDir;
    const drifted: string[] = [];
    for (const file of manifest.files) {
      if (!file.generatedHash) {
        continue;
      }
      const target = resolveRollbackTarget(root, file.path, resolvedHome);
      const current = virtual.has(target) ? virtual.get(target) : await readBytesIfExists(target);
      const latest = await latestRecordedHash(root, file.path);
      const matchesLatest = current !== undefined && latest !== undefined && sha256(current) === latest;
      if (
        current !== undefined &&
        !matchesLatest &&
        sha256(current) !== file.generatedHash &&
        sha256(normalizeMaybe(current)) !== file.generatedHash
      ) {
        drifted.push(file.path);
      }
    }
    if (drifted.length > 0) {
      throw new Error(
        `Refusing rollback because generated files were edited after migration: ${drifted.join(", ")}. Re-run with --force to discard those edits. The backup was kept.`,
      );
    }
    for (const file of [...manifest.files].reverse()) {
      const target = resolveRollbackTarget(root, file.path, resolvedHome);
      if (file.existed && file.backupPath) {
        const backupFile = path.join(backupRoot, file.backupPath);
        virtual.set(target, await readBytesIfExists(backupFile));
      } else {
        virtual.set(target, undefined);
      }
    }
  }
}

async function latestBackupId(root: string): Promise<string | undefined> {
  const backupsDir = path.join(root, STATE_DIR, "backups");
  if (!(await pathExists(backupsDir))) {
    return undefined;
  }
  const entries = await readdir(backupsDir, { withFileTypes: true });
  const ids = [];
  for (const entry of entries.filter((item) => item.isDirectory()).map((item) => item.name).sort()) {
    if (await pathExists(path.join(backupsDir, entry, "manifest.json"))) {
      ids.push(entry);
    }
  }
  return ids.at(-1);
}

async function latestRecordedHash(root: string, filePath: string): Promise<string | undefined> {
  const text = await readTextIfExists(path.join(root, STATE_DIR, "manifest.json"));
  if (!text) return undefined;
  try {
    const parsed = JSON.parse(text) as { files?: Record<string, string> };
    return parsed.files?.[filePath];
  } catch {
    return undefined;
  }
}
