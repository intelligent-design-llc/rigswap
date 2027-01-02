import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { planMigration } from "../src/engine/plan.js";
import { rollbackMigration } from "../src/engine/rollback.js";
import { scanProject } from "../src/engine/scan.js";
import { verifyProject } from "../src/engine/verify.js";
import { findToolNameHits, rewriteToolNames } from "../src/tool-names.js";
import { VERSION } from "../src/version.js";
import { cleanupDir, packageVersion } from "./helpers.js";
import { pathExists } from "../src/fsutil.js";

const dirs: string[] = [];

afterEach(async () => {
  process.exitCode = 0;
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await cleanupDir(dir);
  }
});

describe("v0.8.0 harness tool-name lint", () => {
  it("flags Claude-only tool names with file, line, tool, and target harness", async () => {
    const root = await writeClaudeSkillRepo(`
Ask the reviewer with AskUserQuestion before merging.
Use the Task tool to spawn a reviewer.
Call TodoWrite after the checklist changes.
Fetch docs with WebFetch.
`);
    const skillPath = path.join(root, ".claude", "skills", "review", "SKILL.md");
    const skillText = await readFile(skillPath, "utf8");
    const askLine = skillText.split("\n").findIndex((line) => line.includes("AskUserQuestion")) + 1;
    const scan = await scanProject(root, "repo", undefined, "claude", { targets: ["codex"] });
    const hits = scan.findings.filter((finding) => finding.id === "harness-tool-name");

    expect(hits.length).toBeGreaterThanOrEqual(4);
    expect(hits.every((finding) => finding.path.endsWith("SKILL.md") || finding.path.endsWith("CLAUDE.md"))).toBe(true);
    expect(
      hits.some(
        (finding) =>
          finding.tool === "AskUserQuestion" &&
          (finding.target === "codex" || finding.target?.split(",").includes("codex")) &&
          finding.line === askLine,
      ),
    ).toBe(true);
    expect(hits.some((finding) => finding.tool === "Task" && finding.message.includes("codex"))).toBe(true);
    expect(hits.some((finding) => finding.tool === "TodoWrite")).toBe(true);
    expect(hits.some((finding) => finding.tool === "WebFetch")).toBe(true);

    const planned = await planMigration(scan, {
      preset: "codex-local",
      backend: "ollama",
      target: "codex,agents-md",
    });
    expect(planned.findings.some((finding) => finding.id === "harness-tool-name" && finding.tool === "AskUserQuestion")).toBe(
      true,
    );
  });

  it("does not flag ordinary English words such as task or skill", () => {
    const text = [
      "Finish this task before opening a pull request.",
      "The skill of writing tests matters.",
      "Read the changelog and write a short note.",
      "Ask the user a question if the task is unclear.",
    ].join("\n");
    expect(findToolNameHits(text, ["codex", "opencode"])).toEqual([]);
  });

  it("matches ambiguous tool names only in tool-like contexts", () => {
    const text = [
      "Use the Task tool for isolated review.",
      "Invoke `Skill` with the release skill.",
      "Task(subagent_type=reviewer)",
    ].join("\n");
    const hits = findToolNameHits(text, ["codex"]);
    expect(hits.map((hit) => hit.tool).sort()).toEqual(["Skill", "Task", "Task"]);
  });

  it("does not flag a tool that the target harness natively provides", () => {
    const hits = findToolNameHits("Call WebFetch for the docs URL.", ["cursor"]);
    expect(hits).toEqual([]);
  });

  it("flags Cursor-specific and Codex-specific names when migrating the other way", () => {
    expect(findToolNameHits("Run codebase_search, then todo_write.", ["codex"]).map((hit) => hit.tool).sort()).toEqual([
      "codebase_search",
      "todo_write",
    ]);
    expect(findToolNameHits("Use apply_patch and spawn_agent.", ["cursor"]).map((hit) => hit.tool).sort()).toEqual([
      "apply_patch",
      "spawn_agent",
    ]);
  });
});

describe("v0.8.0 opt-in tool-name rewrite", () => {
  it("rewrites only when a safe mapping exists and leaves unmapped names alone", () => {
    const rewritten = rewriteToolNames(
      "Use AskUserQuestion, then SlashCommand, then AskUserQuestion again.",
      "opencode",
    );
    expect(rewritten.text).toContain("question");
    expect(rewritten.text).not.toContain("AskUserQuestion");
    expect(rewritten.rewritten).toBeGreaterThan(0);
  });

  it("does not rewrite during a normal migrate and never edits CLAUDE.md", async () => {
    const root = await writeClaudeSkillRepo("Confirm with AskUserQuestion before shipping.\n");
    const before = await readFile(path.join(root, "CLAUDE.md"), "utf8");
    const migrated = await capture(["migrate", root, "--yes", "--target", "agents-md,codex", "--backend", "ollama"]);
    expect(migrated.code).toBe(0);
    expect(await readFile(path.join(root, "CLAUDE.md"), "utf8")).toBe(before);
    expect(await readFile(path.join(root, "AGENTS.md"), "utf8")).toContain("AskUserQuestion");
  });

  it("shows a dry-run diff for --rewrite-tools and writes only after --yes", async () => {
    const root = await writeClaudeSkillRepo("Confirm with AskUserQuestion before shipping.\n");
    const dry = await capture([
      "migrate",
      root,
      "--dry-run",
      "--rewrite-tools",
      "--target",
      "agents-md,codex",
      "--backend",
      "ollama",
    ]);
    expect(dry.code).toBe(0);
    expect(dry.stdout).toMatch(/would change|Dry run/i);
    expect(await pathExists(path.join(root, "AGENTS.md"))).toBe(false);

    const planned = await capture([
      "plan",
      root,
      "--rewrite-tools",
      "--target",
      "agents-md,codex",
      "--backend",
      "ollama",
    ]);
    expect(planned.stdout).toContain("AskUserQuestion");
    expect(planned.stdout).toMatch(/asking the user|ask the user|question/);

    const applied = await capture([
      "migrate",
      root,
      "--yes",
      "--rewrite-tools",
      "--target",
      "agents-md,codex",
      "--backend",
      "ollama",
    ]);
    expect(applied.code).toBe(0);
    const agents = await readFile(path.join(root, "AGENTS.md"), "utf8");
    expect(agents).not.toContain("AskUserQuestion");
    expect(agents).toMatch(/asking the user|ask the user/i);
    expect(await readFile(path.join(root, "CLAUDE.md"), "utf8")).toContain("AskUserQuestion");
    expect(await readFile(path.join(root, ".claude", "skills", "review", "SKILL.md"), "utf8")).toContain("AskUserQuestion");

    const rolled = await rollbackMigration(root);
    expect(rolled.removed).toContain("AGENTS.md");
    await expect(readFile(path.join(root, "AGENTS.md"), "utf8")).rejects.toThrow();
    expect(await readFile(path.join(root, "CLAUDE.md"), "utf8")).toContain("AskUserQuestion");
  });

  it("does not rewrite a source file that is also a selected target", async () => {
    const root = await mkTemp("rigswap-source-target-");
    await writeFile(path.join(root, "AGENTS.md"), "Codex notes still mention AskUserQuestion.\n");
    await mkdir(path.join(root, ".codex"), { recursive: true });
    await writeFile(path.join(root, ".codex", "config.toml"), 'model = "o3"\n');
    const before = await readFile(path.join(root, "AGENTS.md"), "utf8");

    const planned = await capture([
      "plan",
      root,
      "--from",
      "codex",
      "--target",
      "agents-md,codex",
      "--rewrite-tools",
      "--backend",
      "ollama",
    ]);
    expect(planned.stdout).toMatch(/Skipped source files|left untouched/i);

    const migrated = await capture([
      "migrate",
      root,
      "--from",
      "codex",
      "--target",
      "agents-md,codex",
      "--rewrite-tools",
      "--yes",
      "--backend",
      "ollama",
    ]);
    expect(migrated.code).toBe(0);
    expect(await readFile(path.join(root, "AGENTS.md"), "utf8")).toBe(before);
  });
});

describe("v0.8.0 instruction-file coexistence", () => {
  it("warns when CLAUDE.md and AGENTS.md coexist at the root and in nested directories", async () => {
    const root = await mkTemp("rigswap-coexist-");
    await writeFile(path.join(root, "CLAUDE.md"), "# Claude root\n");
    await writeFile(path.join(root, "AGENTS.md"), "# Agents root\n");
    await mkdir(path.join(root, "packages", "web"), { recursive: true });
    await writeFile(path.join(root, "packages", "web", "CLAUDE.md"), "# Claude nested\n");
    await writeFile(path.join(root, "packages", "web", "AGENTS.md"), "# Agents nested\n");
    const beforeClaude = await readFile(path.join(root, "CLAUDE.md"), "utf8");
    const beforeAgents = await readFile(path.join(root, "AGENTS.md"), "utf8");

    const scan = await scanProject(root, "repo");
    const warnings = scan.findings.filter((finding) => finding.id === "instruction-file-coexistence");
    expect(warnings.length).toBeGreaterThanOrEqual(2);
    expect(warnings.some((finding) => finding.path === "." || finding.path === "CLAUDE.md")).toBe(true);
    expect(warnings.some((finding) => finding.message.includes("Claude Code") && finding.message.includes("AGENTS.md"))).toBe(
      true,
    );
    expect(warnings.some((finding) => finding.message.includes("Codex") && finding.message.includes("CLAUDE.md"))).toBe(true);
    expect(warnings.some((finding) => finding.path.includes("packages/web"))).toBe(true);

    const verified = await verifyProject(root);
    expect(verified.findings.some((finding) => finding.id === "instruction-file-coexistence")).toBe(true);

    expect(await readFile(path.join(root, "CLAUDE.md"), "utf8")).toBe(beforeClaude);
    expect(await readFile(path.join(root, "AGENTS.md"), "utf8")).toBe(beforeAgents);
    expect(await readFile(path.join(root, "packages", "web", "CLAUDE.md"), "utf8")).toBe("# Claude nested\n");
  });

  it("warns about similar harness pairs such as CLAUDE.md with Copilot or Cursor instruction files", async () => {
    const root = await mkTemp("rigswap-coexist-pairs-");
    await writeFile(path.join(root, "CLAUDE.md"), "# Claude\n");
    await mkdir(path.join(root, ".github"), { recursive: true });
    await writeFile(path.join(root, ".github", "copilot-instructions.md"), "# Copilot\n");
    await writeFile(path.join(root, ".cursorrules"), "Cursor rules\n");

    const scan = await scanProject(root, "repo");
    const warning = scan.findings.find((finding) => finding.id === "instruction-file-coexistence");
    expect(warning).toBeTruthy();
    expect(warning?.message).toMatch(/Copilot|copilot-instructions/);
    expect(warning?.message).toMatch(/Cursor|cursorrules/);
  });

  it("does not warn when only one instruction family is present", async () => {
    const root = await mkTemp("rigswap-single-instructions-");
    await writeFile(path.join(root, "CLAUDE.md"), "# Claude only\n");
    const scan = await scanProject(root, "repo");
    expect(scan.findings.some((finding) => finding.id === "instruction-file-coexistence")).toBe(false);
  });
});

describe("v0.8.0 CLI and version", () => {
  it("reports the new version and scan --json includes tool and coexistence fields", async () => {
    expect(VERSION).toBe(await packageVersion());
    const root = await writeClaudeSkillRepo("Use AskUserQuestion.\n");
    await writeFile(path.join(root, "AGENTS.md"), "# Portable\n");
    const result = await capture(["scan", root, "--json", "--target", "codex"]);
    const parsed = JSON.parse(result.stdout) as {
      findings: Array<{ id: string; tool?: string; target?: string; line?: number }>;
    };
    expect(parsed.findings.some((finding) => finding.id === "harness-tool-name" && finding.tool === "AskUserQuestion")).toBe(
      true,
    );
    expect(parsed.findings.some((finding) => finding.id === "instruction-file-coexistence")).toBe(true);
  });
});

async function writeClaudeSkillRepo(skillBody: string): Promise<string> {
  const root = await mkTemp("rigswap-tools-");
  await writeFile(path.join(root, "CLAUDE.md"), `# Demo\n\nKeep diffs small.\n${skillBody}`);
  await mkdir(path.join(root, ".claude", "skills", "review"), { recursive: true });
  await writeFile(
    path.join(root, ".claude", "skills", "review", "SKILL.md"),
    `---\nname: review\ndescription: Review a change\n---\n${skillBody}`,
  );
  return root;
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
