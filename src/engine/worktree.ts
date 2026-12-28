import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { pathExists, readTextIfExists, writeText } from "../fsutil.js";
import { MANIFEST_FILENAME } from "../harness/manifest.js";
import { syncHarness, type SyncResult } from "./sync.js";
import { resolveWorkspace } from "./workspace.js";

const execFileAsync = promisify(execFile);

export interface WorktreeSyncResult {
  root: string;
  worktrees: Array<{ path: string; result: SyncResult }>;
}

export async function listGitWorktrees(cwd: string): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync("git", ["worktree", "list", "--porcelain"], {
      cwd,
      windowsHide: true,
    });
    return parseWorktreePorcelain(String(stdout));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Unable to list git worktrees: ${message}`);
  }
}

export function parseWorktreePorcelain(text: string): string[] {
  const paths: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      paths.push(path.resolve(line.slice("worktree ".length).trim()));
    }
  }
  return paths;
}

export async function syncWorktrees(
  targetPath: string,
  options: { homeDir?: string; offline?: boolean; only?: string; dryRun?: boolean } = {},
): Promise<WorktreeSyncResult> {
  const root = path.resolve(targetPath);
  const workspace = resolveWorkspace(root, { ...(options.homeDir ? { home: options.homeDir } : {}) });
  const manifestText = await readTextIfExists(workspace.manifestPath);
  if (manifestText === undefined) {
    throw new Error(`No rigswap.yaml found at ${workspace.manifestPath}. Run \`rigswap init --yes\` first.`);
  }
  const discovered = await listGitWorktrees(root);
  const selected = options.only
    ? discovered.filter((item) => path.resolve(item) === path.resolve(options.only ?? "") || path.basename(item) === options.only)
    : discovered;
  if (selected.length === 0) {
    throw new Error(options.only ? `No git worktree matched ${options.only}.` : "No git worktrees found.");
  }

  const worktrees: WorktreeSyncResult["worktrees"] = [];
  for (const worktreePath of selected) {
    const destManifest = path.join(worktreePath, MANIFEST_FILENAME);
    if (path.resolve(worktreePath) !== root) {
      const current = await readTextIfExists(destManifest);
      if (current !== manifestText) {
        if (!options.dryRun) {
          await writeText(destManifest, manifestText);
        }
      }
    } else if (!(await pathExists(destManifest)) && !options.dryRun) {
      await writeText(destManifest, manifestText);
    }
    const result = await syncHarness(worktreePath, {
      dryRun: Boolean(options.dryRun),
      ...(options.homeDir ? { homeDir: options.homeDir } : {}),
      ...(options.offline ? { offline: true } : {}),
    });
    worktrees.push({ path: worktreePath, result });
  }
  return { root, worktrees };
}
