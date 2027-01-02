import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { cleanupDir } from "./helpers.js";

const dirs: string[] = [];

afterEach(async () => {
  process.exitCode = 0;
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await cleanupDir(dir);
  }
});

describe("v0.8.5 round-4 OpenCode version QA", () => {
  it("writes every OpenCode file in the requested or detected dialect for default, --global, and --scope all", async () => {
    for (const version of ["v1", "v2"] as const) {
      const projectRoot = await projectWithAgent();
      expect(
        (
          await capture([
            "migrate",
            projectRoot,
            "--from",
            "claude",
            "--target",
            "opencode",
            "--opencode-version",
            version,
            "--backend",
            "ollama",
            "--yes",
          ])
        ).code,
      ).toBe(0);
      await expectOpenCodeDialect(projectRoot, version, { userLevel: false });

      const globalHome = await mkTemp("rigswap-085-r4-global-");
      await mkdir(path.join(globalHome, ".claude", "agents"), { recursive: true });
      await writeFile(path.join(globalHome, ".claude", "CLAUDE.md"), "# Home\n");
      await writeFile(path.join(globalHome, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Read(.env)"] } }));
      await writeFile(path.join(globalHome, ".claude", "agents", "reviewer.md"), "---\nname: reviewer\ntools: Read\n---\n\nReview.\n");
      expect(
        (
          await capture([
            "migrate",
            ".",
            "--from",
            "claude",
            "--global",
            "--target",
            "opencode",
            "--opencode-version",
            version,
            "--home",
            globalHome,
            "--backend",
            "ollama",
            "--yes",
          ])
        ).code,
      ).toBe(0);
      await expectOpenCodeDialect(globalHome, version, { userLevel: true, project: false });

      const allHome = await mkTemp("rigswap-085-r4-all-");
      const allRoot = path.join(allHome, "project");
      await mkdir(path.join(allRoot, ".claude", "agents"), { recursive: true });
      await writeFile(path.join(allRoot, "CLAUDE.md"), "# Demo\n");
      await writeFile(path.join(allRoot, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Read(.env)"] } }));
      await writeFile(path.join(allRoot, ".claude", "agents", "reviewer.md"), "---\nname: reviewer\ntools: Read\n---\n\nReview.\n");
      await mkdir(path.join(allHome, ".claude", "agents"), { recursive: true });
      await writeFile(path.join(allHome, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Read(.env)"] } }));
      await writeFile(path.join(allHome, ".claude", "agents", "home-reviewer.md"), "---\nname: home-reviewer\ntools: Read\n---\n\nReview home.\n");
      await mkdir(path.join(allHome, ".config", "opencode"), { recursive: true });
      await writeFile(
        path.join(allHome, ".config", "opencode", "opencode.json"),
        JSON.stringify({
          $schema: "https://opencode.ai/config.json",
          provider: { existing: { npm: "@ai-sdk/openai-compatible" } },
          permission: { read: { ".env": "deny" } },
        }),
      );
      expect(
        (
          await capture([
            "migrate",
            allRoot,
            "--from",
            "claude",
            "--scope",
            "all",
            "--target",
            "opencode",
            "--opencode-version",
            version,
            "--home",
            allHome,
            "--backend",
            "ollama",
            "--yes",
          ])
        ).code,
      ).toBe(0);
      await expectOpenCodeDialect(allRoot, version, { userLevel: true, homeDir: allHome });
      const userConfig = JSON.parse(await readFile(path.join(allHome, ".config", "opencode", "opencode.json"), "utf8")) as Record<
        string,
        unknown
      >;
      if (version === "v1") {
        expect(userConfig.permissions).toBeUndefined();
        expect(userConfig.permission).toBeTruthy();
      }

      expect((await capture(["init", allRoot, "--yes", "--from", "claude", "--scope", "all", "--target", "opencode", "--home", allHome, "--backend", "ollama"])).code).toBe(0);
      expect(
        (
          await capture([
            "sync",
            allRoot,
            "--scope",
            "all",
            "--home",
            allHome,
            "--opencode-version",
            version,
            "--yes",
          ])
        ).code,
      ).toBe(0);
      await expectOpenCodeDialect(allRoot, version, { userLevel: true, homeDir: allHome });
    }

    const detectedRoot = await projectWithAgent();
    expect((await capture(["migrate", detectedRoot, "--from", "claude", "--target", "opencode", "--backend", "ollama", "--yes"])).code).toBe(0);
    await expectOpenCodeDialect(detectedRoot, "v2", { userLevel: false });
  });
});

async function expectOpenCodeDialect(
  root: string,
  version: "v1" | "v2",
  options: { userLevel: boolean; project?: boolean; homeDir?: string },
): Promise<void> {
  const files: string[] = [];
  if (options.project !== false) {
    files.push(path.join(root, "opencode.json"));
    files.push(...(await listFiles(path.join(root, ".opencode", "agents"))));
  }
  if (options.userLevel) {
    const home = options.homeDir ?? root;
    files.push(path.join(home, ".config", "opencode", "opencode.json"));
    files.push(...(await listFiles(path.join(home, ".config", "opencode", "agents"))));
  }
  expect(files.length).toBeGreaterThan(0);
  for (const file of files) {
    const text = await readFile(file, "utf8");
    if (file.endsWith(".json")) {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      if (version === "v1") {
        expect(parsed.permissions, file).toBeUndefined();
        expect(parsed.providers, file).toBeUndefined();
        expect(parsed.permission ?? parsed.provider, file).toBeTruthy();
      } else {
        expect(parsed.permission, file).toBeUndefined();
        expect(parsed.provider, file).toBeUndefined();
        expect(parsed.permissions ?? parsed.providers, file).toBeTruthy();
      }
    } else if (file.endsWith(".md")) {
      if (version === "v1") {
        expect(text, file).toMatch(/^permission:/m);
        expect(text, file).not.toMatch(/^permissions:/m);
      } else {
        expect(text, file).toMatch(/^permissions:/m);
        expect(text, file).not.toMatch(/^permission:/m);
      }
    }
  }
}

async function listFiles(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    const files: string[] = [];
    for (const entry of entries) {
      const next = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        files.push(...(await listFiles(next)));
      } else {
        files.push(next);
      }
    }
    return files;
  } catch {
    return [];
  }
}

async function projectWithAgent(): Promise<string> {
  const root = await mkTemp("rigswap-085-r4-");
  await mkdir(path.join(root, ".claude", "agents"), { recursive: true });
  await writeFile(path.join(root, "CLAUDE.md"), "# Demo\n");
  await writeFile(path.join(root, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Read(.env)"] } }));
  await writeFile(path.join(root, ".claude", "agents", "reviewer.md"), "---\nname: reviewer\ntools: Read\n---\n\nReview.\n");
  return root;
}

async function capture(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  process.exitCode = 0;
  let stdout = "";
  let stderr = "";
  const out = process.stdout.write.bind(process.stdout);
  const err = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += String(chunk);
    return true;
  }) as typeof process.stderr.write;
  try {
    const code = await runCli(["node", "rigswap", ...argv]);
    return { code: process.exitCode ?? code, stdout, stderr };
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
  }
}

async function mkTemp(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
