import path from "node:path";
import { pathExists, readTextIfExists, sha256 } from "../fsutil.js";
import { loadHarness } from "../harness/load.js";
import { MANIFEST_FILENAME } from "../harness/manifest.js";
import { mergeExistingManagedMarkdown, planMigration } from "./plan.js";
import { readSyncState, scanFromManifest } from "./sync.js";
import { relocatePlanForGlobal } from "./global-paths.js";
import type { Workspace } from "./workspace.js";
import { resolveWorkspace } from "./workspace.js";

export type DriftStatus = "in-sync" | "modified" | "missing" | "stale";

export interface DriftFile {
  path: string;
  status: DriftStatus;
  expectedHash?: string;
  actualHash?: string;
}

export interface DriftResult {
  ok: boolean;
  manifest: boolean;
  files: DriftFile[];
}

export async function detectDrift(
  targetPath: string,
  options: { homeDir?: string; offline?: boolean; workspace?: Workspace } = {},
): Promise<DriftResult> {
  const workspace =
    options.workspace ?? resolveWorkspace(targetPath, { ...(options.homeDir ? { home: options.homeDir } : {}) });
  const manifestText = await readTextIfExists(workspace.manifestPath);
  if (manifestText === undefined) {
    return {
      ok: false,
      manifest: false,
      files: [{ path: workspace.manifestLabel || MANIFEST_FILENAME, status: "missing" }],
    };
  }
  const loaded = await loadHarness(workspace.manifestPath, {
    root: workspace.root,
    ...(options.offline ? { offline: true } : {}),
  });
  const state = await readSyncState(workspace.root);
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
  });
  plan = { ...plan, homeDir: workspace.homeDir };
  if (workspace.global) {
    plan = relocatePlanForGlobal(plan, workspace.homeDir);
    plan = { ...plan, files: await mergeExistingManagedMarkdown(plan.files) };
  }

  const expected = new Map(plan.files.map((file) => [file.path, sha256(file.content)]));
  const recorded = state?.files ?? {};
  const paths = new Set([...expected.keys(), ...Object.keys(recorded)]);
  const files: DriftFile[] = [];

  for (const relative of [...paths].sort()) {
    const planned = plan.files.find((file) => file.path === relative);
    const absolute = planned?.absolutePath ?? path.join(workspace.root, relative);
    const exists = await pathExists(absolute);
    const expectedHash = expected.get(relative);
    const recordedHash = recorded[relative];
    if (!exists) {
      files.push({
        path: relative,
        status: "missing",
        ...(expectedHash ? { expectedHash } : {}),
      });
      continue;
    }
    const actual = (await readTextIfExists(absolute)) ?? "";
    const actualHash = sha256(actual);
    if (recordedHash && actualHash !== recordedHash) {
      files.push({ path: relative, status: "modified", actualHash, ...(recordedHash ? { expectedHash: recordedHash } : {}) });
      continue;
    }
    if (expectedHash && actualHash !== expectedHash) {
      files.push({ path: relative, status: "stale", actualHash, expectedHash });
      continue;
    }
    if (!recordedHash && expectedHash) {
      files.push({ path: relative, status: "stale", actualHash, expectedHash });
      continue;
    }
    files.push({
      path: relative,
      status: "in-sync",
      actualHash,
      ...(expectedHash ? { expectedHash } : {}),
    });
  }

  if (state && state.manifestHash !== sha256(manifestText)) {
    for (const file of files) {
      if (file.status === "in-sync") {
        file.status = "stale";
      }
    }
  }

  const schemaErrors = loaded.findings.filter((finding) => finding.severity === "error");
  const ok = schemaErrors.length === 0 && files.every((file) => file.status === "in-sync");
  return { ok, manifest: true, files };
}

export function formatDrift(result: DriftResult): string {
  if (!result.manifest) {
    return "rigswap.yaml is missing. Run `rigswap init --yes`.\n";
  }
  const lines = ["rigswap drift", ""];
  for (const file of result.files) {
    lines.push(`  [${file.status}] ${file.path}`);
  }
  const drifted = result.files.filter((file) => file.status !== "in-sync").length;
  lines.push("", result.ok ? "All managed files are in sync." : `${drifted} file(s) drifted.`);
  return `${lines.join("\n")}\n`;
}
