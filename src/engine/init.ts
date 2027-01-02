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
import type { Workspace } from "./workspace.js";
import { resolveWorkspace } from "./workspace.js";

export interface InitOptions {
  from?: string | FromSelection;
  scope?: Scope;
  backend?: BackendId;
  preset?: PresetId;
  target?: string;
  endpoint?: string;
  force?: boolean;
  homeDir?: string;
  workspace?: Workspace;
}

export interface InitResult {
  path: string;
  written: boolean;
  manifest: HarnessManifest;
  sources: string[];
}

export async function initHarness(targetPath: string, options: InitOptions = {}): Promise<InitResult> {
  const workspace =
    options.workspace ??
    resolveWorkspace(targetPath, {
      ...(options.homeDir ? { home: options.homeDir } : {}),
    });
  const root = workspace.global ? workspace.homeDir : path.resolve(targetPath);
  const manifestPath = workspace.manifestPath;
  if ((await pathExists(manifestPath)) && !options.force) {
    throw new Error(`${workspace.manifestLabel} already exists. Re-run with --force to overwrite.`);
  }
  const scanRoot = workspace.global ? workspace.homeDir : root;
  const scan = await scanProject(
    scanRoot,
    workspace.global ? "global" : (options.scope ?? "repo"),
    workspace.homeDir,
    options.from ?? "auto",
  );
  const parseErrors = scan.findings.filter((finding) => finding.severity === "error" && (finding.id === "invalid-json" || finding.id === "invalid-toml"));
  if (parseErrors.length > 0) {
    throw new Error(parseErrors.map((finding) => `${finding.path}: ${finding.message}`).join("\n"));
  }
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
    path: workspace.manifestLabel,
    written: true,
    manifest,
    sources: scan.sources,
  };
}
