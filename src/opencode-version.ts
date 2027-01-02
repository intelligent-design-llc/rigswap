import { spawn, type ExecFileOptions } from "node:child_process";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import path from "node:path";
import type { OpenCodeVersion, OpenCodeVersionRequest } from "./types.js";

export interface OpenCodeDetection {
  requested: OpenCodeVersionRequest;
  version: OpenCodeVersion;
  binary?: string;
  detectedFrom?: string;
  note?: string;
}

export interface DetectOpenCodeOptions {
  pathEnv?: string;
  requested?: OpenCodeVersionRequest;
  runVersion?: (binaryPath: string) => Promise<string>;
}

export function parseOpenCodeVersion(value: string | undefined): OpenCodeVersionRequest {
  if (!value || value === "auto") {
    return "auto";
  }
  if (value === "v1" || value === "v2") {
    return value;
  }
  throw new Error(`Invalid --opencode-version ${value}. Use auto, v1, or v2.`);
}

export async function detectOpenCodeVersion(
  options: DetectOpenCodeOptions = {},
): Promise<OpenCodeDetection> {
  const requested = options.requested ?? "auto";
  if (requested === "v1" || requested === "v2") {
    const binary = await resolveBinaryForVersion(requested, options);
    return {
      requested,
      version: requested,
      ...(binary ? { binary, detectedFrom: path.basename(binary) } : {}),
    };
  }

  const pathEnv = options.pathEnv ?? process.env.PATH ?? "";
  const opencode2 = await findOnPath("opencode2", pathEnv);
  if (opencode2) {
    return {
      requested,
      version: "v2",
      binary: opencode2,
      detectedFrom: "opencode2",
    };
  }

  const opencode = await findOnPath("opencode", pathEnv);
  if (opencode) {
    const reported = await readVersion(opencode, options.runVersion);
    const major = parseMajorVersion(reported);
    if (major !== undefined && major >= 2) {
      return {
        requested,
        version: "v2",
        binary: opencode,
        detectedFrom: `opencode ${reported.trim()}`,
      };
    }
    if (major === 1) {
      return {
        requested,
        version: "v1",
        binary: opencode,
        detectedFrom: `opencode ${reported.trim()}`,
      };
    }
  }

  return {
    requested,
    version: "v2",
    note: "OpenCode not found on PATH; emitting V2 config. OpenCode V1 users should pass --opencode-version v1 or use opencode2.",
  };
}

export async function runBinary(
  binaryPath: string,
  args: string[],
  options: ExecFileOptions = {},
): Promise<{ stdout: string; stderr: string }> {
  const timeoutMs = typeof options.timeout === "number" ? options.timeout : undefined;
  const useShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(binaryPath);
  return await new Promise((resolve, reject) => {
    const child = spawn(binaryPath, args, {
      cwd: options.cwd,
      env: options.env,
      windowsHide: true,
      detached: process.platform !== "win32",
      shell: useShell,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
      }
      if (error) {
        reject(error);
        return;
      }
      resolve({ stdout, stderr });
    };
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            killProcessTree(child.pid);
          }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout += String(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr += String(chunk);
    });
    child.on("error", (error) => {
      finish(error);
    });
    child.on("close", (code) => {
      if (timedOut) {
        const error = new Error(`timed out after ${timeoutMs}ms`) as Error & {
          code?: string;
          stdout?: string;
          stderr?: string;
        };
        error.code = "ETIMEDOUT";
        error.stdout = stdout;
        error.stderr = stderr;
        finish(error);
        return;
      }
      if (code !== 0) {
        const error = new Error(stderr.trim() || stdout.trim() || `exited with code ${code ?? "unknown"}`) as Error & {
          stdout?: string;
          stderr?: string;
        };
        error.stdout = stdout;
        error.stderr = stderr;
        finish(error);
        return;
      }
      finish();
    });
  });
}

function killProcessTree(pid: number | undefined): void {
  if (!pid) {
    return;
  }
  if (process.platform === "win32") {
    spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Process already exited.
    }
  }
  setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Process already exited.
      }
    }
  }, 500).unref();
}

export function pathExtensions(platform = process.platform, pathext = process.env.PATHEXT): string[] {
  if (platform !== "win32") {
    return [""];
  }
  const fromEnv = (pathext ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => (entry.startsWith(".") ? entry : `.${entry}`));
  return [...new Set([...fromEnv, ".exe", ".cmd", ".bat", ""])];
}

export async function findOnPath(binary: string, pathEnv: string): Promise<string | undefined> {
  const extensions = pathExtensions();
  const mode = process.platform === "win32" ? constants.F_OK : constants.X_OK;
  for (const dir of pathEnv.split(path.delimiter)) {
    const cleaned = dir.trim().replace(/^"(.*)"$/, "$1");
    if (!cleaned) {
      continue;
    }
    const names = path.extname(binary) ? [binary] : extensions.map((ext) => `${binary}${ext}`);
    for (const name of names) {
      const candidate = path.join(cleaned, name);
      try {
        await access(candidate, mode);
        return candidate;
      } catch {
        // keep looking
      }
    }
  }
  return undefined;
}

export function parseMajorVersion(reported: string): number | undefined {
  const match = reported.match(/(\d+)\.\d+/);
  if (!match?.[1]) {
    return undefined;
  }
  return Number.parseInt(match[1], 10);
}

async function resolveBinaryForVersion(
  version: OpenCodeVersion,
  options: DetectOpenCodeOptions,
): Promise<string | undefined> {
  const pathEnv = options.pathEnv ?? process.env.PATH ?? "";
  if (version === "v2") {
    const opencode2 = await findOnPath("opencode2", pathEnv);
    if (opencode2) {
      return opencode2;
    }
  }
  const opencode = await findOnPath("opencode", pathEnv);
  if (!opencode) {
    return undefined;
  }
  const reported = await readVersion(opencode, options.runVersion);
  const major = parseMajorVersion(reported);
  if (version === "v2" && major !== undefined && major >= 2) {
    return opencode;
  }
  if (version === "v1" && (major === 1 || major === undefined)) {
    return opencode;
  }
  return version === "v1" ? opencode : undefined;
}

async function readVersion(
  binaryPath: string,
  runVersion?: (binaryPath: string) => Promise<string>,
): Promise<string> {
  if (runVersion) {
    return runVersion(binaryPath);
  }
  try {
    const { stdout, stderr } = await runBinary(binaryPath, ["--version"], {
      timeout: 4000,
    });
    return `${stdout}\n${stderr}`;
  } catch (error) {
    if (error && typeof error === "object" && "stdout" in error) {
      const stdout = String((error as { stdout?: unknown }).stdout ?? "");
      const stderr = String((error as { stderr?: unknown }).stderr ?? "");
      return `${stdout}\n${stderr}`;
    }
    return "";
  }
}
