import path from "node:path";
import { resolveTargets } from "./options.js";
import { scanProject } from "./scan.js";
import { pathExists, writeText } from "../fsutil.js";
import {
  MANIFEST_FILENAME,
  manifestFromIr,
  stringifyManifest,
  type HarnessManifest,
} from "../harness/manifest.js";
import type { BackendId, FromSelection, PresetId, Scope } from "../types.js";

export interface InitOptions {
  from?: string | FromSelection;
  scope?: Scope;
  backend?: BackendId;
  preset?: PresetId;
  target?: string;
  endpoint?: string;
  force?: boolean;
  homeDir?: string;
}

export interface InitResult {
  path: string;
  written: boolean;
  manifest: HarnessManifest;
  sources: string[];
}

export async function initHarness(targetPath: string, options: InitOptions = {}): Promise<InitResult> {
  const root = path.resolve(targetPath);
  const manifestPath = path.join(root, MANIFEST_FILENAME);
  if ((await pathExists(manifestPath)) && !options.force) {
    throw new Error(`${MANIFEST_FILENAME} already exists. Re-run with --force to overwrite.`);
  }
  const scan = await scanProject(root, options.scope ?? "repo", options.homeDir, options.from ?? "auto");
  const preset = options.preset ?? "portable-all";
  const backend = options.backend ?? "llama-swap";
  const targets = resolveTargets(preset, options.target);
  const manifest = manifestFromIr(scan.ir, {
    sources: scan.sources,
    backend,
    targets,
    preset,
    ...(options.endpoint ? { endpoint: options.endpoint } : {}),
  });
  await writeText(manifestPath, stringifyManifest(manifest));
  return {
    path: MANIFEST_FILENAME,
    written: true,
    manifest,
    sources: scan.sources,
  };
}
