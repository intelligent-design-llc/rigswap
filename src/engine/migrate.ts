import path from "node:path";
import {
  copyFileEnsuringDir,
  ensureDir,
  missingAncestors,
  normalizeText,
  pathExists,
  plannedFileBytes,
  readBytesIfExists,
  readTextIfExists,
  sha256,
  writeBytes,
  writePlannedFile,
  writeText,
} from "../fsutil.js";
import { assertPathInsideRoot, assertRealPathInsideRoot, isPathInsideRoot } from "../pathsafety.js";
import { targetCollidesWithProtected } from "../samefile.js";
import type { BackupManifest, MigrationPlan, RunManifest } from "../types.js";
import { STATE_DIR, VERSION } from "../version.js";
import { writeManagedState, type ManagedState } from "./managed-state.js";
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
  options: { dryRun: boolean; skipGitignore?: boolean; force?: boolean },
): Promise<MigrateResult> {
  await assertPlanContained(plan);
  const diffs = await diffPlan(plan);
  const changing = diffs.filter((diff) => diff.status !== "unchanged");
  const skipped = plan.skippedSourceFiles ?? [];
  if (options.dryRun) {
    const written = changing.map((diff) => diff.path);
    if (!options.skipGitignore && (await gitignoreWouldChange(plan.root))) {
      written.push(".gitignore");
    }
    return {
      written,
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

  if (!options.force) {
    await assertNoEditedOutputs(plan);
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
    ...(plan.homeDir ? { homeDir: plan.homeDir } : {}),
  };

  const written: string[] = [];
  const createdDirs = new Set<string>();
  for (const file of plan.files) {
    const absolutePath = await assertPlanPath(plan, file.absolutePath, `write target ${file.path}`);
    if (plan.protectedPaths && (await targetCollidesWithProtected(absolutePath, plan.protectedPaths))) {
      continue;
    }
    const currentBytes = await readBytesIfExists(absolutePath);
    const nextBytes = plannedFileBytes(file);
    if (currentBytes && currentBytes.equals(nextBytes)) {
      continue;
    }
    const ancestorRoot = ancestorRootFor(plan, absolutePath);
    for (const dir of await missingAncestors(ancestorRoot, absolutePath)) {
      createdDirs.add(relativeCreatedDir(plan, ancestorRoot, dir));
    }
    const record: BackupManifest["files"][number] = {
      path: file.path,
      existed: currentBytes !== undefined,
      generatedHash: sha256(nextBytes),
    };
    if (currentBytes) {
      const backupPath = path.join("files", backupKey(file.path));
      const backupAbsolute = assertPathInsideRoot(backupRoot, path.join(backupRoot, backupPath), `backup path ${file.path}`);
      record.backupPath = backupPath;
      await writeBytes(backupAbsolute, currentBytes);
    }
    manifest.files.push(record);
    await writePlannedFile(absolutePath, file, file.mode);
    written.push(file.path);
  }

  await writeRunManifest(plan, backupId);
  await writeManagedState(plan.root, plan.managed ?? managedStateFromPlan(plan));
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
    files[file.path] = sha256(plannedFileBytes(file));
  }
  const manifest: RunManifest = {
    version: VERSION,
    lastBackupId: backupId,
    files,
    updatedAt: new Date().toISOString(),
    ...(plan.enforcement ? { enforcement: plan.enforcement } : {}),
    targets: plan.targets,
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

async function assertPlanContained(plan: MigrationPlan): Promise<void> {
  for (const file of plan.files) {
    await assertPlanPath(plan, path.resolve(file.absolutePath), `planned file ${file.path}`);
  }
}

async function assertPlanPath(plan: MigrationPlan, target: string, label: string): Promise<string> {
  const resolved = path.resolve(target);
  if (isPathInsideRoot(plan.root, resolved)) {
    return assertRealPathInsideRoot(plan.root, resolved, label);
  }
  if (plan.homeDir && isPathInsideRoot(plan.homeDir, resolved)) {
    return assertRealPathInsideRoot(plan.homeDir, resolved, label);
  }
  return assertPathInsideRoot(plan.root, resolved, label);
}

async function gitignoreWouldChange(root: string): Promise<boolean> {
  const current = (await readTextIfExists(path.join(root, ".gitignore"))) ?? "";
  return !current.split(/\r?\n/).includes(".rigswap/");
}

function ancestorRootFor(plan: MigrationPlan, absolutePath: string): string {
  if (plan.homeDir && isPathInsideRoot(plan.homeDir, absolutePath) && !isPathInsideRoot(plan.root, absolutePath)) {
    return plan.homeDir;
  }
  return plan.root;
}

function relativeCreatedDir(plan: MigrationPlan, ancestorRoot: string, dir: string): string {
  const relative = path.relative(ancestorRoot, dir);
  if (plan.homeDir && ancestorRoot === plan.homeDir && ancestorRoot !== plan.root) {
    return `~/${relative.split(path.sep).join("/")}`;
  }
  return relative;
}

function backupKey(filePath: string): string {
  return filePath.replace(/^~[\\/]/, "home/").split(path.sep).join("/");
}

async function assertNoEditedOutputs(plan: MigrationPlan): Promise<void> {
  for (const file of plan.files) {
    const currentBytes = await readBytesIfExists(file.absolutePath);
    const nextBytes = plannedFileBytes(file);
    if (!currentBytes || currentBytes.equals(nextBytes)) {
      continue;
    }
    const recorded = await recordedGeneratedHash(plan.root, file.path);
    if (recorded && sha256(currentBytes) !== recorded) {
      throw new Error(
        `Refusing to overwrite ${file.path} because it was edited after the last rigswap write. Re-run with --force to discard those edits.`,
      );
    }
  }
}

function managedStateFromPlan(plan: MigrationPlan): ManagedState {
  const opencode = plan.files.find((file) => path.basename(file.path) === "opencode.json");
  const codex = plan.files.find((file) => file.path.endsWith("config.toml") && file.path.includes(".codex"));
  const mcpServers = new Set<string>();
  const permissions: unknown[] = [];
  if (opencode) {
    try {
      const parsed = JSON.parse(opencode.content) as { mcp?: { servers?: Record<string, unknown> }; permissions?: unknown[] };
      for (const id of Object.keys(parsed.mcp?.servers ?? {})) mcpServers.add(id);
      if (Array.isArray(parsed.permissions)) permissions.push(...parsed.permissions);
    } catch {
      // Planned JSON is generated by rigswap; ignore parse failures here.
    }
  }
  if (codex) {
    for (const match of codex.content.matchAll(/\[mcp_servers\.([^\]]+)\]/g)) {
      if (match[1]) mcpServers.add(match[1]);
    }
  }
  return { mcpServers: [...mcpServers], permissions };
}

async function recordedGeneratedHash(root: string, filePath: string): Promise<string | undefined> {
  const text = await readTextIfExists(path.join(root, ".rigswap", "manifest.json"));
  if (!text) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(text) as { files?: Record<string, string> };
    return parsed.files?.[filePath];
  } catch {
    return undefined;
  }
}
