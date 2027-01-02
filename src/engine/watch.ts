import { watch, type FSWatcher } from "node:fs";
import path from "node:path";
import { pathExists, readTextIfExists, sha256 } from "../fsutil.js";
import { loadHarness } from "../harness/load.js";
import { pullHarness } from "./pull.js";
import { syncHarness } from "./sync.js";
import type { Workspace } from "./workspace.js";
import { resolveWorkspace } from "./workspace.js";

export interface WatchOptions {
  workspace?: Workspace;
  homeDir?: string;
  offline?: boolean;
  pull?: boolean;
  once?: boolean;
  debounceMs?: number;
  signal?: AbortSignal;
  stdout?: { write: (chunk: string) => void };
}

export interface WatchHandle {
  stop: () => Promise<void>;
  done: Promise<void>;
}

export interface WatchRunResult {
  cycles: number;
  stopped: boolean;
}

export async function watchHarness(targetPath: string, options: WatchOptions = {}): Promise<WatchRunResult> {
  const handle = startWatch(targetPath, options);
  await handle.done;
  return { cycles: options.once ? 1 : 0, stopped: true };
}

export function startWatch(targetPath: string, options: WatchOptions = {}): WatchHandle {
  const workspace =
    options.workspace ?? resolveWorkspace(targetPath, { ...(options.homeDir ? { home: options.homeDir } : {}) });
  const debounceMs = options.debounceMs ?? 300;
  const write = options.stdout?.write ?? ((chunk: string) => process.stdout.write(chunk));
  const watchers: FSWatcher[] = [];
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  let failed = false;
  let running = false;
  let pending = false;
  let ignoreUntil = 0;
  const lastHashes = new Map<string, string>();
  let resolveDone: () => void = () => undefined;
  let rejectDone: (error: unknown) => void = () => undefined;
  const done = new Promise<void>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });

  const log = (message: string) => {
    write(`[${new Date().toISOString()}] ${message}\n`);
  };

  const stop = async () => {
    if (closed) {
      return;
    }
    closed = true;
    if (timer) {
      clearTimeout(timer);
    }
    for (const watcher of watchers) {
      watcher.close();
    }
    log("watch stopped");
    if (!failed) {
      resolveDone();
    }
  };

  const runCycle = async (reason: string) => {
    if (closed) {
      return;
    }
    if (running) {
      pending = true;
      return;
    }
    running = true;
    try {
      log(reason);
      if (options.pull) {
        const pulled = await pullHarness(workspace, {
          yes: true,
          ...(options.offline ? { offline: true } : {}),
        });
        if (pulled.changed) {
          log(`pulled ${pulled.changes.length} change(s) into rigswap.yaml`);
        }
      }
      const synced = await syncHarness(targetPath, {
        workspace,
        ...(options.offline ? { offline: true } : {}),
      });
      ignoreUntil = Date.now() + Math.max(debounceMs, 400);
      await snapshotHashes(workspace, lastHashes, Boolean(options.pull));
      if (synced.written.length === 0) {
        log("already up to date");
      } else {
        log(`synced ${synced.written.length} file(s)`);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log(`watch error: ${message}`);
      if (options.once) {
        throw error;
      }
    } finally {
      running = false;
      if (pending && !closed) {
        pending = false;
        schedule("queued change");
      }
    }
  };

  const schedule = (reason: string) => {
    if (closed) {
      return;
    }
    if (timer) {
      clearTimeout(timer);
    }
    timer = setTimeout(() => {
      void runCycle(reason);
    }, debounceMs);
  };

  const onFsEvent = (filePath: string) => {
    void (async () => {
      if (closed || Date.now() < ignoreUntil) {
        return;
      }
      const text = (await readTextIfExists(filePath)) ?? "";
      const hash = sha256(text);
      if (lastHashes.get(filePath) === hash) {
        return;
      }
      lastHashes.set(filePath, hash);
      schedule(`change detected: ${path.relative(workspace.root, filePath) || filePath}`);
    })();
  };

  const boot = async () => {
    log(`watching ${workspace.manifestPath}`);
    await snapshotHashes(workspace, lastHashes, Boolean(options.pull));
    const files = await watchedFiles(workspace, Boolean(options.pull));
    for (const file of files) {
      const dir = path.dirname(file);
      if (!(await pathExists(dir))) {
        continue;
      }
      try {
        const watcher = watch(dir, { persistent: !options.once }, (_event, filename) => {
          if (!filename) {
            onFsEvent(file);
            return;
          }
          const changed = path.join(dir, filename.toString());
          if (files.some((candidate) => path.resolve(candidate) === path.resolve(changed))) {
            onFsEvent(changed);
          }
        });
        watchers.push(watcher);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log(`unable to watch ${dir}: ${message}`);
      }
    }
    if (options.once) {
      await runCycle("initial sync");
      await stop();
    }
  };

  const onAbort = () => {
    void stop();
  };
  if (options.signal) {
    if (options.signal.aborted) {
      void stop();
    } else {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  void boot().catch(async (error) => {
    failed = true;
    const message = error instanceof Error ? error.message : String(error);
    log(`watch error: ${message}`);
    await stop();
    rejectDone(error);
  });
  return { stop, done };
}

async function watchedFiles(workspace: Workspace, pull: boolean): Promise<string[]> {
  const files = new Set<string>([workspace.manifestPath]);
  try {
    const loaded = await loadHarness(workspace.manifestPath, {
      root: workspace.root,
      offline: true,
    });
    const parents = loaded.local.extends
      ? Array.isArray(loaded.local.extends)
        ? loaded.local.extends
        : [loaded.local.extends]
      : [];
    for (const parent of parents) {
      const source = typeof parent === "string" ? parent : parent.source;
      if (
        source.startsWith("github:") ||
        source.startsWith("npm:") ||
        source.startsWith("http://") ||
        source.startsWith("https://")
      ) {
        continue;
      }
      files.add(path.resolve(path.dirname(workspace.manifestPath), source.replace(/#sha256=.*$/i, "")));
    }
  } catch {
    // Watch the manifest even if extends cannot be resolved yet.
  }
  if (pull) {
    files.add(path.join(workspace.root, "AGENTS.md"));
    files.add(path.join(workspace.root, ".rules"));
    if (workspace.global) {
      files.add(path.join(workspace.homeDir, ".config", "opencode", "AGENTS.md"));
      files.add(path.join(workspace.homeDir, ".codex", "AGENTS.md"));
    }
  }
  return [...files];
}

async function snapshotHashes(workspace: Workspace, hashes: Map<string, string>, pull: boolean): Promise<void> {
  for (const file of await watchedFiles(workspace, pull)) {
    const text = (await readTextIfExists(file)) ?? "";
    hashes.set(file, sha256(text));
  }
}
