import path from "node:path";
import { resolveHomeDir } from "../home.js";
import { MANIFEST_FILENAME } from "../harness/manifest.js";
import type { Scope } from "../types.js";
import { STATE_DIR } from "../version.js";

export interface WorkspaceFlags {
  global?: boolean;
  scope?: string;
  home?: string;
}

export interface Workspace {
  root: string;
  homeDir: string;
  global: boolean;
  scanScope: Scope;
  stateRoot: string;
  manifestPath: string;
  manifestLabel: string;
}

export function isUserScope(flags: WorkspaceFlags): boolean {
  return Boolean(flags.global) || flags.scope === "user";
}

export function resolveWorkspace(targetPath: string, flags: WorkspaceFlags = {}): Workspace {
  const homeDir = resolveHomeDir(flags.home);
  if (isUserScope(flags)) {
    const stateRoot = path.join(homeDir, STATE_DIR);
    return {
      root: homeDir,
      homeDir,
      global: true,
      scanScope: "global",
      stateRoot,
      manifestPath: path.join(stateRoot, MANIFEST_FILENAME),
      manifestLabel: `${STATE_DIR}/${MANIFEST_FILENAME}`,
    };
  }
  const root = path.resolve(targetPath);
  return {
    root,
    homeDir,
    global: false,
    scanScope: parseScanScope(flags.scope),
    stateRoot: path.join(root, STATE_DIR),
    manifestPath: path.join(root, MANIFEST_FILENAME),
    manifestLabel: MANIFEST_FILENAME,
  };
}

export function parseScanScope(value: string | undefined): Scope {
  if (!value || value === "repo" || value === "project") {
    return "repo";
  }
  if (value === "global" || value === "user") {
    return "global";
  }
  if (value === "all") {
    return "all";
  }
  throw new Error(`Invalid --scope ${value}. Use repo, project, global, user, or all.`);
}
