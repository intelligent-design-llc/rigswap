import path from "node:path";
import { readdir } from "node:fs/promises";
import {
  pathExists,
  readTextIfExists,
  removeEmptyDir,
  removeIfExists,
  writeText,
} from "../fsutil.js";
import type { BackupManifest } from "../types.js";
import { STATE_DIR } from "../version.js";

export interface RollbackResult {
  backupId: string;
  restored: string[];
  removed: string[];
}

export async function rollbackMigration(root: string, backupId?: string): Promise<RollbackResult> {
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
  const restored: string[] = [];
  const removed: string[] = [];

  for (const file of [...manifest.files].reverse()) {
    const target = path.join(resolved, file.path);
    if (file.existed && file.backupPath) {
      const previous = await readTextIfExists(path.join(backupRoot, file.backupPath));
      if (previous === undefined) {
        throw new Error(`Backup ${id} is missing ${file.backupPath}.`);
      }
      await writeText(target, previous);
      restored.push(file.path);
    } else {
      await removeIfExists(target);
      removed.push(file.path);
    }
  }

  const dirs = [...(manifest.createdDirs ?? [])].sort((left, right) => right.length - left.length);
  for (const relative of dirs) {
    await removeEmptyDir(path.join(resolved, relative));
  }
  for (const file of removed) {
    await pruneEmptyParents(resolved, path.join(resolved, file));
  }

  await removeIfExists(backupRoot);
  await pruneRigswapState(resolved);

  return { backupId: id, restored, removed };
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
  await removeIfExists(backupsDir);
  await removeEmptyDir(stateDir);
  if (await pathExists(stateDir)) {
    const leftovers = await readdir(stateDir);
    if (leftovers.length === 0) {
      await removeIfExists(stateDir);
    }
  }
}

async function latestBackupId(root: string): Promise<string | undefined> {
  const backupsDir = path.join(root, STATE_DIR, "backups");
  if (!(await pathExists(backupsDir))) {
    return undefined;
  }
  const entries = await readdir(backupsDir, { withFileTypes: true });
  const ids = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  return ids.at(-1);
}
