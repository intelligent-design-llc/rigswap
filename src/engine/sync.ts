import os from "node:os";
import path from "node:path";
import { pathExists, readTextIfExists, sha256, writeText } from "../fsutil.js";
import {
  irFromManifest,
  MANIFEST_FILENAME,
  parseManifest,
  type HarnessManifest,
} from "../harness/manifest.js";
import { parseProject } from "../parsers/index.js";
import { collectSourcePaths } from "../parsers/merge.js";
import type { ScanResult } from "../types.js";
import { STATE_DIR, VERSION } from "../version.js";
import { lintProject, scoreCompatibility } from "../lint.js";
import { isManagedOutput } from "../managed.js";
import { migratePlan, type MigrateResult } from "./migrate.js";
import { planMigration } from "./plan.js";
import { parseFrom } from "./options.js";

export interface SyncState {
  version: string;
  updatedAt: string;
  manifestHash: string;
  files: Record<string, string>;
}

export interface SyncResult extends MigrateResult {
  statePath: string;
  planned: string[];
}

export async function syncHarness(
  targetPath: string,
  options: { dryRun?: boolean; homeDir?: string } = {},
): Promise<SyncResult> {
  const root = path.resolve(targetPath);
  const manifestPath = path.join(root, MANIFEST_FILENAME);
  const text = await readTextIfExists(manifestPath);
  if (text === undefined) {
    throw new Error(`No ${MANIFEST_FILENAME} found. Run \`rigswap init --yes\` first.`);
  }
  const manifest = parseManifest(text);
  const scan = await scanFromManifest(root, manifest, options.homeDir);
  const plan = await planMigration(scan, {
    preset: manifest.preset,
    backend: manifest.backend.id,
    target: manifest.targets.join(","),
    endpoint: manifest.backend.endpoint,
    modelOverrides: {
      "local-reasoning": manifest.models["local-reasoning"],
      "local-coder": manifest.models["local-coder"],
      "local-fast": manifest.models["local-fast"],
    },
  });
  const migrated = await migratePlan(plan, { dryRun: Boolean(options.dryRun) });
  if (!options.dryRun) {
    await writeSyncState(root, text, plan.files.map((file) => ({ path: file.path, content: file.content })));
  }
  return {
    ...migrated,
    statePath: `${STATE_DIR}/state.json`,
    planned: plan.files.map((file) => file.path),
  };
}

export async function scanFromManifest(
  root: string,
  manifest: HarnessManifest,
  homeDir = os.homedir(),
): Promise<ScanResult> {
  const ir = irFromManifest(manifest, root, homeDir);
  const live = await parseProject({
    root,
    scope: "repo",
    homeDir,
    from: parseFrom("auto"),
  });
  const protectedPaths = new Set<string>([path.join(root, MANIFEST_FILENAME)]);
  for (const filePath of live.ir.protectedPaths ?? collectSourcePaths(live.ir)) {
    const resolved = path.resolve(filePath);
    if (await isManagedOutput(root, resolved)) {
      continue;
    }
    protectedPaths.add(resolved);
  }
  ir.protectedPaths = [...protectedPaths];
  const findings = await lintProject(ir);
  return {
    root,
    scope: "repo",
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

async function writeSyncState(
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
