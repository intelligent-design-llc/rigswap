import path from "node:path";
import { pathExists, readTextIfExists, sha256 } from "../fsutil.js";
import { MANIFEST_FILENAME, parseManifest } from "../harness/manifest.js";
import { planMigration } from "./plan.js";
import { readSyncState, scanFromManifest } from "./sync.js";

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

export async function detectDrift(targetPath: string): Promise<DriftResult> {
  const root = path.resolve(targetPath);
  const manifestPath = path.join(root, MANIFEST_FILENAME);
  const manifestText = await readTextIfExists(manifestPath);
  if (manifestText === undefined) {
    return {
      ok: false,
      manifest: false,
      files: [{ path: MANIFEST_FILENAME, status: "missing" }],
    };
  }
  const manifest = parseManifest(manifestText);
  const state = await readSyncState(root);
  const scan = await scanFromManifest(root, manifest);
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

  const expected = new Map(plan.files.map((file) => [file.path, sha256(file.content)]));
  const recorded = state?.files ?? {};
  const paths = new Set([...expected.keys(), ...Object.keys(recorded)]);
  const files: DriftFile[] = [];

  for (const relative of [...paths].sort()) {
    const absolute = path.join(root, relative);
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

  const ok = files.every((file) => file.status === "in-sync");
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
