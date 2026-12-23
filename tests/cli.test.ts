import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { cleanupDir, copyFixture } from "./helpers.js";

const dirs: string[] = [];

afterEach(async () => {
  process.exitCode = 0;
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await cleanupDir(dir);
  }
});

async function capture(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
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
    return { code, stdout, stderr };
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
  }
}

describe("cli", () => {
  it("scans with --json and redacts secrets", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    const result = await capture(["scan", root, "--json"]);
    expect(result.stdout).toContain("plaintext-secret");
    expect(result.stdout).not.toContain("sk-ant-fakeSecretValueForRedactionTests99");
    const parsed = JSON.parse(result.stdout) as { artifacts: unknown[]; score: number };
    expect(parsed.artifacts.length).toBeGreaterThan(0);
    expect(parsed.score).toBeLessThan(100);
  });

  it("requires --yes for migrate and then completes the lifecycle", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);

    const refused = await capture(["migrate", root]);
    expect(refused.code).toBe(2);

    const planned = await capture(["plan", root, "--preset", "portable-all", "--backend", "ollama"]);
    expect(planned.stdout).toContain("AGENTS.md");
    expect(planned.stdout).toContain("opencode.json");

    const migrated = await capture(["migrate", root, "--yes", "--backend", "ollama"]);
    expect(migrated.code).toBe(0);
    expect(migrated.stdout).toContain(".rigswap/backups/");

    const verified = await capture(["verify", root]);
    expect(verified.code).toBe(0);

    const again = await capture(["migrate", root, "--yes", "--backend", "ollama"]);
    expect(again.stdout).toContain("Already up to date");

    const diff = await capture(["diff", root, "--backend", "ollama"]);
    expect(diff.stdout).toContain("No planned file changes");

    const rolled = await capture(["rollback", "--path", root]);
    expect(rolled.code).toBe(0);
    await expect(readFile(path.join(root, "opencode.json"), "utf8")).rejects.toThrow();
  });
});
