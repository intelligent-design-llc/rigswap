import path from "node:path";
import {
  copyFileEnsuringDir,
  ensureDir,
  missingAncestors,
  pathExists,
  readTextIfExists,
  sha256,
  writeText,
} from "../fsutil.js";
import { assertPathInsideRoot } from "../pathsafety.js";
import { targetCollidesWithProtected } from "../samefile.js";
import type { BackupManifest, MigrationPlan, RunManifest } from "../types.js";
import { STATE_DIR, VERSION } from "../version.js";
import { diffPlan } from "./diff.js";

export interface MigrateResult {
  backupId?: string;
  written: string[];
  unchanged: string[];
  dryRun: boolean;
  skippedSourceFiles?: string[];
}

export async function migratePlan(
  plan: MigrationPlan,
  options: { dryRun: boolean; skipGitignore?: boolean },
): Promise<MigrateResult> {
  assertPlanContained(plan);
  const diffs = await diffPlan(plan);
  const changing = diffs.filter((diff) => diff.status !== "unchanged");
  const skipped = plan.skippedSourceFiles ?? [];
  if (options.dryRun) {
    return {
      written: changing.map((diff) => diff.path),
      unchanged: diffs.filter((diff) => diff.status === "unchanged").map((diff) => diff.path),
      dryRun: true,
      ...(skipped.length > 0 ? { skippedSourceFiles: skipped } : {}),
    };
  }

  if (changing.length === 0) {
    return {
      written: [],
      unchanged: diffs.map((diff) => diff.path),
      dryRun: false,
      ...(skipped.length > 0 ? { skippedSourceFiles: skipped } : {}),
    };
  }

  const backupId = await allocateBackupId(plan.root);
  const backupRoot = path.join(plan.root, STATE_DIR, "backups", backupId);
  await ensureDir(backupRoot);

  const manifest: BackupManifest = {
    id: backupId,
    createdAt: new Date().toISOString(),
    root: plan.root,
    files: [],
    createdDirs: [],
  };

  const written: string[] = [];
  const createdDirs = new Set<string>();
  for (const file of plan.files) {
    const absolutePath = assertPathInsideRoot(plan.root, file.absolutePath, `write target ${file.path}`);
    if (plan.protectedPaths && (await targetCollidesWithProtected(absolutePath, plan.protectedPaths))) {
      continue;
    }
    const current = await readTextIfExists(absolutePath);
    if (current === file.content) {
      continue;
    }
    for (const dir of await missingAncestors(plan.root, absolutePath)) {
      createdDirs.add(path.relative(plan.root, dir));
    }
    const record: BackupManifest["files"][number] = {
      path: file.path,
      existed: current !== undefined,
    };
    if (current !== undefined) {
      const backupPath = path.join("files", file.path);
      const backupAbsolute = assertPathInsideRoot(backupRoot, path.join(backupRoot, backupPath), `backup path ${file.path}`);
      record.backupPath = backupPath;
      await writeText(backupAbsolute, current);
    }
    manifest.files.push(record);
    await writeText(absolutePath, file.content, file.mode);
    written.push(file.path);
  }

  await writeRunManifest(plan, backupId);
  if (!options.skipGitignore) {
    await recordAndUpdateGitignore(plan.root, backupRoot, manifest);
    await ensureLocalIgnore(plan);
  }
  manifest.createdDirs = [...createdDirs].sort();
  await writeText(path.join(backupRoot, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);

  return {
    backupId,
    written,
    unchanged: diffs.filter((diff) => diff.status === "unchanged").map((diff) => diff.path),
    dryRun: false,
    ...(skipped.length > 0 ? { skippedSourceFiles: skipped } : {}),
  };
}

async function writeRunManifest(plan: MigrationPlan, backupId: string): Promise<void> {
  const files: Record<string, string> = {};
  for (const file of plan.files) {
    files[file.path] = sha256(file.content);
  }
  const manifest: RunManifest = {
    version: VERSION,
    lastBackupId: backupId,
    files,
    updatedAt: new Date().toISOString(),
  };
  await writeText(
    path.join(plan.root, STATE_DIR, "manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
}

async function recordAndUpdateGitignore(
  root: string,
  backupRoot: string,
  manifest: BackupManifest,
): Promise<void> {
  const gitignorePath = path.join(root, ".gitignore");
  const current = await readTextIfExists(gitignorePath);
  const baseline = current ?? "";
  const needed = [".rigswap/", "AGENTS.local.md"];
  let next = baseline;
  for (const entry of needed) {
    if (!next.split(/\r?\n/).includes(entry)) {
      next = `${next}${next && !next.endsWith("\n") ? "\n" : ""}${entry}\n`;
    }
  }
  if (next === baseline) {
    return;
  }
  const record: BackupManifest["files"][number] = {
    path: ".gitignore",
    existed: current !== undefined,
  };
  if (current !== undefined) {
    const backupPath = path.join("files", ".gitignore");
    record.backupPath = backupPath;
    await writeText(path.join(backupRoot, backupPath), current);
  }
  manifest.files.push(record);
  await writeText(gitignorePath, next);
}

async function ensureLocalIgnore(plan: MigrationPlan): Promise<void> {
  if (!plan.files.some((file) => file.path.endsWith("AGENTS.local.md"))) {
    return;
  }
  const excludePath = path.join(plan.root, ".git", "info", "exclude");
  if (!(await pathExists(path.join(plan.root, ".git")))) {
    return;
  }
  await ensureDir(path.dirname(excludePath));
  const current = (await readTextIfExists(excludePath)) ?? "";
  if (!current.split(/\r?\n/).includes("AGENTS.local.md")) {
    await writeText(excludePath, `${current}${current && !current.endsWith("\n") ? "\n" : ""}AGENTS.local.md\n`);
  }
}

function timestampId(): string {
  const now = new Date();
  const pad = (value: number, width = 2) => String(value).padStart(width, "0");
  return `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}${pad(now.getUTCMilliseconds(), 3)}`;
}

async function allocateBackupId(root: string): Promise<string> {
  const base = timestampId();
  let candidate = base;
  let suffix = 1;
  while (await pathExists(path.join(root, STATE_DIR, "backups", candidate))) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}

export async function copyBackupFile(from: string, to: string): Promise<void> {
  await copyFileEnsuringDir(from, to);
}

function assertPlanContained(plan: MigrationPlan): void {
  for (const file of plan.files) {
    assertPathInsideRoot(plan.root, path.resolve(file.absolutePath), `planned file ${file.path}`);
  }
}
