import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { migratePlan } from "../src/engine/migrate.js";
import { parseFrom } from "../src/engine/options.js";
import { planMigration } from "../src/engine/plan.js";
import { rollbackMigration } from "../src/engine/rollback.js";
import { scanProject } from "../src/engine/scan.js";
import { verifyProject } from "../src/engine/verify.js";
import { detectLogicalTier } from "../src/mappers.js";
import { parseCodexProject } from "../src/parsers/codex.js";
import { parseCopilotProject } from "../src/parsers/copilot.js";
import { parseCursorProject } from "../src/parsers/cursor.js";
import { detectSources } from "../src/parsers/detect.js";
import { parseWindsurfProject } from "../src/parsers/windsurf.js";
import { cleanupDir, copyFixture } from "./helpers.js";

const dirs: string[] = [];

afterEach(async () => {
  process.exitCode = 0;
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await cleanupDir(dir);
  }
});

async function planned(
  root: string,
  options: { preset?: "portable-all" | "open-source"; from?: string } = {},
) {
  const scan = await scanProject(root, "repo", undefined, options.from ?? "auto");
  return {
    scan,
    plan: await planMigration(scan, {
      preset: options.preset ?? "open-source",
      backend: "llama-swap",
      opencodeVersion: "v2",
      pathEnv: "",
    }),
  };
}

describe("v0.4.0 source detection and --from", () => {
  it("keeps Claude-only auto detection on the Claude parser path", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    const scan = await scanProject(root, "repo");
    expect(scan.sources).toEqual(["claude"]);
    expect(scan.ir.instructions.some((doc) => doc.relativePath === "CLAUDE.md")).toBe(true);
    expect(scan.ir.mcpServers.map((server) => server.id).sort()).toEqual(["docs", "github", "leaky"]);
  });

  it("parses --from CSV and all", () => {
    expect(parseFrom("codex,cursor").sources).toEqual(["codex", "cursor"]);
    expect(parseFrom("all").sources).toEqual([
      "claude",
      "codex",
      "cursor",
      "windsurf",
      "copilot",
      "cline",
      "continue",
      "goose",
    ]);
    expect(parseFrom(undefined).sources).toBe("auto");
  });

  it("detects every source in a multi-source repo and warns on MCP conflicts", async () => {
    const root = await copyFixture("multi-source-repo");
    dirs.push(root);
    expect(await detectSources(root, "repo", path.join(root, "missing-home"))).toEqual(["claude", "cursor"]);
    const scan = await scanProject(root, "repo");
    expect(scan.sources).toEqual(["claude", "cursor"]);
    expect(scan.ir.mcpServers.map((server) => server.id).sort()).toEqual(["cursor-only", "shared"]);
    expect(scan.findings.some((finding) => finding.id === "source-conflict")).toBe(true);
    expect(scan.ir.instructions.some((doc) => doc.relativePath === "CLAUDE.md")).toBe(true);
    expect(scan.ir.rules.some((rule) => rule.name === "extra")).toBe(true);
  });
});

describe("v0.4.0 Codex parser", () => {
  it("parses config, instructions, skills, profiles, and model tiers", async () => {
    const root = await copyFixture("codex-repo");
    dirs.push(root);
    const ir = await parseCodexProject({ root, scope: "repo" });
    expect(ir.mcpServers.map((server) => server.id).sort()).toEqual(["docs", "github", "leaky"]);
    const docs = ir.mcpServers.find((server) => server.id === "docs");
    expect(docs?.headers.Authorization).toContain("DOCS_TOKEN");
    expect(docs?.headers["X-Api-Key"]).toContain("DOCS_API_KEY");
    expect(ir.instructions.some((doc) => doc.relativePath === "AGENTS.md")).toBe(true);
    expect(ir.instructions.some((doc) => doc.local)).toBe(true);
    expect(ir.skills.map((skill) => skill.dirName).sort()).toEqual(["release", "review"]);
    expect(ir.agents.some((agent) => agent.name === "fast" && agent.model === "o4-mini")).toBe(true);
    expect(ir.model?.logicalTier).toBe("local-reasoning");
    expect(detectLogicalTier("o4-mini")).toBe("local-fast");
    expect(detectLogicalTier("gpt-5-codex")).toBe("local-reasoning");
    expect(detectLogicalTier("codex-mini")).toBe("local-fast");
  });

  it("does not treat a generated AGENTS.md as Codex when Claude is also present", async () => {
    const root = await copyFixture("multi-source-repo");
    dirs.push(root);
    await mkdir(path.join(root, ".codex"), { recursive: true });
    await writeFile(path.join(root, ".codex", "config.toml"), 'model = "o3"\n');
    const scan = await scanProject(root, "repo");
    expect(scan.sources).toContain("codex");
    expect(scan.ir.instructions.some((doc) => doc.relativePath === "AGENTS.md")).toBe(false);
  });
});

describe("v0.4.0 Cursor, Windsurf, and Copilot parsers", () => {
  it("parses Cursor rules, commands, skills, and MCP transports", async () => {
    const root = await copyFixture("cursor-repo");
    dirs.push(root);
    const ir = await parseCursorProject({ root, scope: "repo" });
    expect(ir.rules.map((rule) => rule.name).sort()).toEqual(["cursorrules", "project", "testing"]);
    expect(ir.rules.find((rule) => rule.name === "testing")?.paths).toEqual(["**/*.test.ts"]);
    expect(ir.commands.map((command) => command.name)).toContain("review");
    expect(ir.skills.map((skill) => skill.dirName)).toContain("release");
    expect(ir.mcpServers.map((server) => server.transport).sort()).toEqual([
      "sse",
      "stdio",
      "stdio",
      "streamable-http",
    ]);
  });

  it("parses Windsurf rules, workflows, and MCP config", async () => {
    const root = await copyFixture("windsurf-repo");
    dirs.push(root);
    const ir = await parseWindsurfProject({ root, scope: "repo" });
    expect(ir.rules.map((rule) => rule.name).sort()).toEqual(["project", "testing", "windsurfrules"]);
    expect(ir.commands.map((command) => command.name)).toContain("review");
    expect(ir.mcpServers.map((server) => server.id).sort()).toEqual(["docs", "leaky"]);
    expect(ir.mcpServers.find((server) => server.id === "docs")?.url).toContain("mcp.example.com");
  });

  it("parses Copilot instructions, prompts, and VS Code MCP placeholders", async () => {
    const root = await copyFixture("copilot-repo");
    dirs.push(root);
    const ir = await parseCopilotProject({ root, scope: "repo" });
    expect(ir.instructions.some((doc) => doc.relativePath === "copilot-instructions.md")).toBe(true);
    expect(ir.rules[0]?.paths).toEqual(["**/*.test.ts"]);
    expect(ir.commands.map((command) => command.name)).toContain("review");
    expect(ir.mcpServers.map((server) => server.id).sort()).toEqual(["github", "leaky", "prompted"]);
    expect(ir.unconverted.some((feature) => feature.id === "vscode-mcp-input")).toBe(true);
  });
});

describe("v0.4.0 lint, safety, migrate, verify, rollback", () => {
  it("flags malformed TOML/JSON and redacts secrets across sources", async () => {
    const root = await copyFixture("codex-repo");
    dirs.push(root);
    await writeFile(path.join(root, ".codex", "config.toml"), "[[[not toml");
    const scan = await scanProject(root, "repo", undefined, "codex");
    expect(scan.findings.some((finding) => finding.id === "invalid-toml")).toBe(true);

    const cursor = await copyFixture("cursor-repo");
    dirs.push(cursor);
    const cursorScan = await scanProject(cursor, "repo");
    const secret = cursorScan.findings.find((finding) => finding.id === "plaintext-secret");
    expect(secret).toBeDefined();
    expect(secret?.message).not.toContain("sk-fakeCursorSecretValueForRedactionTests99");
  });

  it("skips overwriting Codex source files during portable-all and open-source plans", async () => {
    const root = await copyFixture("codex-repo");
    dirs.push(root);
    const original = await readFile(path.join(root, ".codex", "config.toml"), "utf8");
    const { scan, plan } = await planned(root, { preset: "portable-all", from: "codex" });
    expect(scan.sources).toEqual(["codex"]);
    expect(plan.files.some((file) => file.path === ".codex/config.toml")).toBe(false);
    expect(plan.skippedSourceFiles).toContain(".codex/config.toml");
    expect(plan.files.some((file) => file.path === "opencode.json")).toBe(true);
    expect(plan.items.some((item) => item.notes.includes("original source file"))).toBe(true);

    const migrated = await migratePlan(plan, { dryRun: false });
    expect(migrated.written.length).toBeGreaterThan(0);
    expect(await readFile(path.join(root, ".codex", "config.toml"), "utf8")).toBe(original);
    expect(await readFile(path.join(root, "AGENTS.md"), "utf8")).toContain("Codex demo");

    const verified = await verifyProject(root);
    expect(verified.ok).toBe(true);

    const rolled = await rollbackMigration(root);
    expect(rolled.restored.length + rolled.removed.length).toBeGreaterThan(0);
    await expect(readFile(path.join(root, "opencode.json"), "utf8")).rejects.toThrow();
    expect(await readFile(path.join(root, ".codex", "config.toml"), "utf8")).toBe(original);
  });

  it("migrates Cursor, Windsurf, and Copilot repos onto the open-source preset", async () => {
    for (const fixture of ["cursor-repo", "windsurf-repo", "copilot-repo"] as const) {
      const root = await copyFixture(fixture);
      dirs.push(root);
      const { plan } = await planned(root, { preset: "open-source" });
      expect(plan.files.some((file) => file.path === "AGENTS.md")).toBe(true);
      expect(plan.files.some((file) => file.path === "opencode.json")).toBe(true);
      expect(plan.files.some((file) => file.path === "litellm-config.yaml")).toBe(true);
      expect(plan.files.some((file) => file.path === "CONVENTIONS.md")).toBe(true);
      await migratePlan(plan, { dryRun: false });
      const verified = await verifyProject(root);
      expect(verified.ok).toBe(true);
      const again = await planned(root, { preset: "open-source" });
      const second = await migratePlan(again.plan, { dryRun: false });
      expect(second.written).toEqual([]);
    }
  });

  it("runs the CLI lifecycle with --from and rollback --yes", async () => {
    const root = await copyFixture("codex-repo");
    dirs.push(root);
    const scan = await capture(["scan", root, "--from", "codex"]);
    expect(scan.stdout).toContain("Detected sources: codex");
    const plan = await capture(["plan", root, "--from", "codex", "--preset", "open-source"]);
    expect(plan.stdout).toContain("Skipped source files");
    const migrated = await capture(["migrate", root, "--from", "codex", "--preset", "open-source", "--yes"]);
    expect(migrated.code).toBe(0);
    const verified = await capture(["verify", root]);
    expect(verified.code).toBe(0);
    const rolled = await capture(["rollback", "--path", root, "--yes"]);
    expect(rolled.code).toBe(0);
  });
});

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
    return { code, stdout, stderr };
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
  }
}
