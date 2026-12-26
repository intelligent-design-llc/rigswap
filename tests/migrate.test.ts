import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { diffPlan } from "../src/engine/diff.js";
import { migratePlan } from "../src/engine/migrate.js";
import { planMigration } from "../src/engine/plan.js";
import { rollbackMigration } from "../src/engine/rollback.js";
import { scanProject } from "../src/engine/scan.js";
import { verifyProject } from "../src/engine/verify.js";
import { cleanupDir, copyFixture } from "./helpers.js";

const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await cleanupDir(dir);
  }
});

async function planned(root: string) {
  const scan = await scanProject(root, "repo");
  return planMigration(scan, { preset: "portable-all", backend: "llama-swap", opencodeVersion: "v2" });
}

describe("plan / migrate / verify / rollback", () => {
  it("plans portable outputs without mutating CLAUDE.md", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    const plan = await planned(root);
    const destinations = plan.files.map((file) => file.path);
    expect(destinations).toContain("AGENTS.md");
    expect(destinations).toContain("opencode.json");
    expect(destinations).toContain(".opencode/commands/review.md");
    expect(destinations).toContain(".opencode/skills/release/SKILL.md");
    expect(destinations).toContain(".opencode/agents/architect.md");
    expect(destinations).toContain(".opencode/plugins/claude-hooks-compat.ts");
    expect(destinations).toContain(".codex/config.toml");
    expect(destinations).toContain("litellm-config.yaml");
    expect(plan.items.some((item) => item.destination === ".opencode/plugins/claude-hooks-compat.ts")).toBe(true);
    expect(plan.items.find((item) => item.destination === ".opencode/plugins/claude-hooks-compat.ts")?.fidelity).not.toBe(
      "exact",
    );

    const diffs = await diffPlan(plan);
    expect(diffs.some((diff) => diff.path === "AGENTS.md" && diff.status === "create")).toBe(true);
    expect(await readFile(path.join(root, "CLAUDE.md"), "utf8")).toContain("Demo app");
  });

  it("migrates non-destructively, stays idempotent, verifies, and rolls back", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    const originalClaude = await readFile(path.join(root, "CLAUDE.md"), "utf8");
    const originalMcp = await readFile(path.join(root, ".mcp.json"), "utf8");

    const first = await migratePlan(await planned(root), { dryRun: false });
    expect(first.backupId).toBeTruthy();
    expect(first.written.length).toBeGreaterThan(0);

    expect(await readFile(path.join(root, "CLAUDE.md"), "utf8")).toBe(originalClaude);
    expect(await readFile(path.join(root, ".mcp.json"), "utf8")).toBe(originalMcp);

    const agents = await readFile(path.join(root, "AGENTS.md"), "utf8");
    expect(agents).toContain("rigswap:managed");
    expect(agents).toContain("Demo app");

    const opencode = await readFile(path.join(root, "opencode.json"), "utf8");
    expect(opencode).toContain("{env:GITHUB_TOKEN}");
    expect(opencode).toContain("{env:DOCS_TOKEN}");
    expect(opencode).not.toContain("sk-ant-fakeSecretValueForRedactionTests99");
    expect(opencode).toContain("{env:LEAKY_API_KEY}");

    const litellm = await readFile(path.join(root, "litellm-config.yaml"), "utf8");
    expect(litellm).toContain("os.environ/LOCAL_LLM_API_KEY");
    expect(litellm).toContain("claude-sonnet-4-5");
    expect(litellm).not.toMatch(/sk-[A-Za-z0-9]{10,}/);

    const plugin = await readFile(path.join(root, ".opencode/plugins/claude-hooks-compat.ts"), "utf8");
    expect(plugin).toContain("handleToolExecuteBefore");
    expect(plugin).toContain("PreToolUse");
    expect(plugin).toContain("execute.before");

    const agent = await readFile(path.join(root, ".opencode/agents/architect.md"), "utf8");
    expect(agent).toContain("mode: subagent");
    expect(agent).toContain("litellm/local-reasoning");

    const verify = await verifyProject(root);
    expect(verify.ok).toBe(true);

    const secondPlan = await planned(root);
    const second = await migratePlan(secondPlan, { dryRun: false });
    expect(second.written).toEqual([]);

    const rollback = await rollbackMigration(root, first.backupId);
    expect(rollback.removed).toContain("AGENTS.md");
    await expect(readFile(path.join(root, "AGENTS.md"), "utf8")).rejects.toThrow();
    expect(await readFile(path.join(root, "CLAUDE.md"), "utf8")).toBe(originalClaude);
  });

  it("supports dry-run without writing files", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    const result = await migratePlan(await planned(root), { dryRun: true });
    expect(result.dryRun).toBe(true);
    expect(result.written.length).toBeGreaterThan(0);
    await expect(readFile(path.join(root, "AGENTS.md"), "utf8")).rejects.toThrow();
  });
});
