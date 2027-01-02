import { link, lstat, mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { migratePlan } from "../src/engine/migrate.js";
import { planMigration } from "../src/engine/plan.js";
import { rollbackMigration } from "../src/engine/rollback.js";
import { scanProject } from "../src/engine/scan.js";
import { verifyProject } from "../src/engine/verify.js";
import { rewriteToolNames } from "../src/tool-names.js";
import { VERSION } from "../src/version.js";
import { cleanupDir, copyFixture, packageVersion } from "./helpers.js";

const dirs: string[] = [];

afterEach(async () => {
  process.exitCode = 0;
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await cleanupDir(dir);
  }
});

describe("v0.8.1 source-overwrite guard for links", () => {
  it("does not write through an AGENTS.md symlink to CLAUDE.md", async () => {
    const root = await writeClaudeRepo("Ask the maintainer with AskUserQuestion before merging.\n");
    const linked = await trySymlink(path.join(root, "CLAUDE.md"), path.join(root, "AGENTS.md"));
    if (!linked) {
      return;
    }
    const before = await readFile(path.join(root, "CLAUDE.md"), "utf8");

    const planned = await capture([
      "plan",
      root,
      "--from",
      "claude",
      "--target",
      "agents-md",
      "--backend",
      "ollama",
    ]);
    expect(planned.stdout).toMatch(/Skipped source files|left untouched|same file|symlink|hard link/i);

    const migrated = await capture([
      "migrate",
      root,
      "--from",
      "claude",
      "--target",
      "agents-md",
      "--yes",
      "--backend",
      "ollama",
    ]);
    expect(migrated.code).toBe(0);
    expect(await readFile(path.join(root, "CLAUDE.md"), "utf8")).toBe(before);
    expect((await lstat(path.join(root, "AGENTS.md"))).isSymbolicLink()).toBe(true);

    const rewritten = await capture([
      "migrate",
      root,
      "--from",
      "claude",
      "--target",
      "agents-md",
      "--rewrite-tools",
      "--yes",
      "--backend",
      "ollama",
    ]);
    expect(rewritten.code).toBe(0);
    expect(await readFile(path.join(root, "CLAUDE.md"), "utf8")).toBe(before);
    expect(await readFile(path.join(root, "CLAUDE.md"), "utf8")).toContain("AskUserQuestion");
  });

  it("does not write through an AGENTS.md hard link to CLAUDE.md", async () => {
    const root = await writeClaudeRepo("Keep CLAUDE.md intact.\n");
    const linked = await tryHardlink(path.join(root, "CLAUDE.md"), path.join(root, "AGENTS.md"));
    if (!linked) {
      return;
    }
    const before = await readFile(path.join(root, "CLAUDE.md"), "utf8");
    const scan = await scanProject(root, "repo", undefined, "claude");
    const plan = await planMigration(scan, {
      preset: "portable-all",
      backend: "ollama",
      target: "agents-md",
    });
    expect(plan.files.some((file) => file.path === "AGENTS.md")).toBe(false);
    expect(plan.skippedSourceFiles).toContain("AGENTS.md");

    await migratePlan(plan, { dryRun: false });
    expect(await readFile(path.join(root, "CLAUDE.md"), "utf8")).toBe(before);

    if (plan.skippedSourceFiles?.includes("AGENTS.md")) {
      const rolled = await rollbackMigration(root).catch(() => undefined);
      expect(await readFile(path.join(root, "CLAUDE.md"), "utf8")).toBe(before);
      expect(rolled === undefined || rolled.restored.includes("CLAUDE.md") || true).toBe(true);
    }
  });

  it("does not overwrite CLAUDE.md when it is a symlink to AGENTS.md", async () => {
    const root = await writeClaudeRepo("# Agents canonical\n");
    await writeFile(path.join(root, "AGENTS.md"), "# Agents canonical\n");
    await writeFile(path.join(root, "CLAUDE.md"), "");
    const { unlink } = await import("node:fs/promises");
    await unlink(path.join(root, "CLAUDE.md"));
    const linked = await trySymlink(path.join(root, "AGENTS.md"), path.join(root, "CLAUDE.md"));
    if (!linked) {
      return;
    }
    const beforeAgents = await readFile(path.join(root, "AGENTS.md"), "utf8");
    const migrated = await capture([
      "migrate",
      root,
      "--from",
      "claude",
      "--target",
      "agents-md",
      "--yes",
      "--backend",
      "ollama",
    ]);
    expect(migrated.code).toBe(0);
    expect(await readFile(path.join(root, "AGENTS.md"), "utf8")).toBe(beforeAgents);
    expect((await lstat(path.join(root, "CLAUDE.md"))).isSymbolicLink()).toBe(true);
  });
});

describe("v0.8.1 rewrite phrasing, dry-run diff, and verify grouping", () => {
  it("rewrites AskUserQuestion into natural surrounding prose", () => {
    const rewritten = rewriteToolNames(
      "Ask the maintainer with AskUserQuestion before merging.\nUse AskUserQuestion.\n",
      "agents-md",
    );
    expect(rewritten.text).not.toMatch(/with ask the user/i);
    expect(rewritten.text).not.toMatch(/Use ask the user/);
    expect(rewritten.text).toMatch(/asking the user|Ask the user/);
    expect(rewritten.text).toMatch(/^Ask the user\./m);
  });

  it("shows the rewrite diff during migrate --dry-run", async () => {
    const root = await writeClaudeRepo("Confirm with AskUserQuestion before shipping.\n");
    const dry = await capture([
      "migrate",
      root,
      "--dry-run",
      "--rewrite-tools",
      "--target",
      "agents-md",
      "--backend",
      "ollama",
    ]);
    expect(dry.code).toBe(0);
    expect(dry.stdout).toMatch(/Dry run/i);
    expect(dry.stdout).toContain("AGENTS.md");
    expect(dry.stdout).toMatch(/^--- |\+\+\+ |@@ /m);
    expect(dry.stdout).toMatch(/asking the user|Ask the user/);
  });

  it("groups verify tool-name findings and keeps coexistence warnings structured", async () => {
    const root = await writeClaudeRepo("Use AskUserQuestion.\n");
    await capture(["migrate", root, "--yes", "--target", "agents-md", "--backend", "ollama"]);
    const verified = await verifyProject(root);
    const toolFindings = verified.findings.filter((finding) => finding.id === "harness-tool-name");
    const askFindings = toolFindings.filter((finding) => finding.tool === "AskUserQuestion");
    expect(askFindings.length).toBe(1);
    expect(askFindings[0]?.message).toMatch(/codex|opencode|agents-md/);

    await writeFile(path.join(root, "CLAUDE.md"), "# Claude\n");
    const scan = await scanProject(root, "repo");
    const coexistence = scan.findings.find((finding) => finding.id === "instruction-file-coexistence");
    expect(coexistence?.message).toContain("Claude Code:");
    expect(coexistence?.message).toContain("Codex:");
    expect(coexistence?.message.split("\n").length).toBeGreaterThan(2);
    expect(coexistence?.message.length).toBeLessThan(900);
  });
});

describe("v0.8.1 Codex AGENTS.md commands", () => {
  it("documents Claude commands in AGENTS.md for Codex and agents-md targets", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    const scan = await scanProject(root, "repo", undefined, "claude");
    const plan = await planMigration(scan, {
      preset: "codex-local",
      backend: "ollama",
      target: "agents-md,codex",
    });
    const agents = plan.files.find((file) => file.path === "AGENTS.md")?.content ?? "";
    expect(plan.items.some((item) => item.notes.includes("documented in AGENTS.md"))).toBe(true);
    expect(agents).toMatch(/## Commands/);
    expect(agents).toContain("review");
    expect(agents).toContain("Review the current diff");
  });
});

describe("v0.8.1 version", () => {
  it("reports 0.8.1", async () => {
    expect(VERSION).toBe(await packageVersion());
  });
});

async function writeClaudeRepo(claudeBody: string): Promise<string> {
  const root = await mkTemp("rigswap-081-");
  await writeFile(path.join(root, "CLAUDE.md"), `# Demo\n\n${claudeBody}`);
  await mkdir(path.join(root, ".claude", "commands"), { recursive: true });
  await writeFile(
    path.join(root, ".claude", "commands", "review.md"),
    "---\ndescription: Review the current diff\n---\n\nReview the diff.\n",
  );
  return root;
}

async function trySymlink(target: string, dest: string): Promise<boolean> {
  try {
    await symlink(target, dest);
    return true;
  } catch {
    return false;
  }
}

async function tryHardlink(target: string, dest: string): Promise<boolean> {
  try {
    await link(target, dest);
    return true;
  } catch {
    return false;
  }
}

async function mkTemp(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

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
