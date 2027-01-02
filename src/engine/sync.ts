import path from "node:path";
import { pathExists, readTextIfExists, sha256, writeText } from "../fsutil.js";
import { loadHarness } from "../harness/load.js";
import {
  irFromManifest,
  MANIFEST_FILENAME,
  type HarnessManifest,
} from "../harness/manifest.js";
import { parseProject } from "../parsers/index.js";
import { collectSourcePaths } from "../parsers/merge.js";
import type { LintFinding, OpenCodeVersionRequest, ScanResult } from "../types.js";
import { STATE_DIR, VERSION } from "../version.js";
import { lintProject, scoreCompatibility } from "../lint.js";
import { isGeneratedHarnessOutput, isManagedOutput } from "../managed.js";
import { migratePlan, type MigrateResult } from "./migrate.js";
import { mergeExistingManagedMarkdown, planMigration } from "./plan.js";
import { parseFrom } from "./options.js";
import { relocatePlanForGlobal } from "./global-paths.js";
import { resolveHomeDir } from "../home.js";
import type { Workspace } from "./workspace.js";
import { resolveWorkspace } from "./workspace.js";

export interface SyncState {
  version: string;
  updatedAt: string;
  manifestHash: string;
  files: Record<string, string>;
}

export interface SyncResult extends MigrateResult {
  statePath: string;
  planned: string[];
  findings: LintFinding[];
  enforcement?: Array<{ rule: string; effect?: string; target: string; status: string; note: string; unblocked: string[] }>;
}

export interface HarnessCommandOptions {
  dryRun?: boolean;
  homeDir?: string;
  offline?: boolean;
  workspace?: Workspace;
  rewriteTools?: boolean;
  force?: boolean;
  opencodeVersion?: OpenCodeVersionRequest;
}

export async function syncHarness(
  targetPath: string,
  options: HarnessCommandOptions = {},
): Promise<SyncResult> {
  const workspace = await resolveSyncWorkspace(targetPath, options);
  const loaded = await loadHarness(workspace.manifestPath, {
    root: workspace.root,
    ...(options.offline ? { offline: true } : {}),
  });
  const errors = loaded.findings.filter((finding) => finding.severity === "error");
  if (errors.length > 0) {
    throw new Error(errors.map((finding) => `${finding.path}: ${finding.message}`).join("\n"));
  }
  const scan = await scanFromManifest(workspace.root, loaded.resolved, workspace.homeDir, {
    manifestPath: workspace.manifestPath,
    scope: workspace.global ? "global" : workspace.scanScope,
  });
  let plan = await planMigration(scan, {
    preset: loaded.resolved.preset,
    backend: loaded.resolved.backend.id,
    target: loaded.resolved.targets.join(","),
    endpoint: loaded.resolved.backend.endpoint,
    modelOverrides: {
      "local-reasoning": loaded.resolved.models["local-reasoning"],
      "local-coder": loaded.resolved.models["local-coder"],
      "local-fast": loaded.resolved.models["local-fast"],
    },
    rewriteTools: Boolean(options.rewriteTools),
    ...(options.opencodeVersion ? { opencodeVersion: options.opencodeVersion } : {}),
  });
  plan = { ...plan, homeDir: workspace.homeDir };
  if (workspace.global) {
    plan = relocatePlanForGlobal(plan, workspace.homeDir);
    plan = { ...plan, files: await mergeExistingManagedMarkdown(plan.files) };
  }
  const migrated = await migratePlan(plan, {
    dryRun: Boolean(options.dryRun),
    skipGitignore: workspace.global,
    force: Boolean(options.force),
  });
  if (!options.dryRun) {
    const nextFiles = plan.files.map((file) => ({ path: file.path, content: file.content }));
    const current = await readSyncState(workspace.root);
    const unchanged =
      current &&
      current.manifestHash === sha256(loaded.text) &&
      nextFiles.every((file) => current.files[file.path] === sha256(file.content)) &&
      Object.keys(current.files).length === nextFiles.length;
    if (!unchanged) {
      await writeSyncState(workspace.root, loaded.text, nextFiles);
    }
  }
  return {
    ...migrated,
    statePath: workspace.global ? `${STATE_DIR}/state.json` : `${STATE_DIR}/state.json`,
    planned: plan.files.map((file) => file.path),
    findings: [...loaded.findings, ...plan.findings],
    enforcement: plan.enforcement ?? [],
  };
}

async function resolveSyncWorkspace(targetPath: string, options: HarnessCommandOptions): Promise<Workspace> {
  const workspace = options.workspace ?? resolveWorkspace(targetPath, { ...(options.homeDir ? { home: options.homeDir } : {}) });
  if (!workspace.global || (await pathExists(workspace.manifestPath))) {
    return workspace;
  }
  const projectRoot = path.resolve(targetPath);
  const projectManifest = path.join(projectRoot, MANIFEST_FILENAME);
  if (await pathExists(projectManifest)) {
    return resolveWorkspace(projectRoot, { home: workspace.homeDir });
  }
  throw new Error(
    `No rigswap.yaml found at ${workspace.manifestPath}. Run \`rigswap init --global --yes\` for the user-level rig, or \`rigswap sync\` in the project that already has rigswap.yaml.`,
  );
}

export async function scanFromManifest(
  root: string,
  manifest: HarnessManifest,
  homeDir = resolveHomeDir(),
  options: { manifestPath?: string; scope?: ScanResult["scope"] } = {},
): Promise<ScanResult> {
  const ir = irFromManifest(manifest, root, homeDir, options);
  const liveScope = options.scope ?? "repo";
  const live = await parseProject({
    root: liveScope === "global" ? homeDir : root,
    scope: liveScope,
    homeDir,
    from: parseFrom("auto"),
  });
  ir.scope = liveScope;
  if (live.ir.repoPermissions) {
    ir.repoPermissions = live.ir.repoPermissions;
  }
  if (live.ir.globalPermissions) {
    ir.globalPermissions = live.ir.globalPermissions;
  }
  if (ir.permissions.allow.length + ir.permissions.ask.length + ir.permissions.deny.length === 0) {
    ir.permissions = {
      allow: [...live.ir.permissions.allow],
      ask: [...live.ir.permissions.ask],
      deny: [...live.ir.permissions.deny],
      ...(live.ir.permissions.defaultMode ? { defaultMode: live.ir.permissions.defaultMode } : {}),
    };
  }
  const protectedPaths = new Set<string>([options.manifestPath ?? path.join(root, MANIFEST_FILENAME)]);
  for (const filePath of live.ir.protectedPaths ?? collectSourcePaths(live.ir)) {
    const resolved = path.resolve(filePath);
    if (await isManagedOutput(root, resolved)) {
      continue;
    }
    if (isAgentsMdPath(resolved) || isGeneratedHarnessOutput(root, resolved)) {
      continue;
    }
    protectedPaths.add(resolved);
  }
  ir.protectedPaths = [...protectedPaths];
  const findings = await lintProject(ir, manifest.targets.length > 0 ? { targets: manifest.targets } : {});
  return {
    root: liveScope === "global" ? homeDir : root,
    scope: liveScope,
    ir,
    findings,
    score: scoreCompatibility(ir, findings),
    sources: manifest.sources.length > 0 ? manifest.sources : live.sources,
    from: "rigswap.yaml",
  };
}

export async function readSyncState(root: string): Promise<SyncState | undefined> {
  const statePath = path.join(root, STATE_DIR, "state.json");
  if (!(await pathExists(statePath))) {
    return undefined;
  }
  const text = await readTextIfExists(statePath);
  if (!text) {
    return undefined;
  }
  return JSON.parse(text) as SyncState;
}

export async function writeSyncState(
  root: string,
  manifestText: string,
  files: Array<{ path: string; content: string }>,
): Promise<void> {
  const hashes: Record<string, string> = {};
  for (const file of files) {
    hashes[file.path] = sha256(file.content);
  }
  const state: SyncState = {
    version: VERSION,
    updatedAt: new Date().toISOString(),
    manifestHash: sha256(manifestText),
    files: hashes,
  };
  await writeText(path.join(root, STATE_DIR, "state.json"), `${JSON.stringify(state, null, 2)}\n`);
}

function isAgentsMdPath(filePath: string): boolean {
  return path.basename(filePath) === "AGENTS.md";
}
