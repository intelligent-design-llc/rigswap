import { afterEach, describe, expect, it } from "vitest";
import { scanProject } from "../src/engine/scan.js";
import { cleanupDir, copyFixture } from "./helpers.js";

const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await cleanupDir(dir);
  }
});

describe("scan", () => {
  it("inventories a realistic Claude Code repo and reports lint findings", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    const scan = await scanProject(root, "repo");

    expect(scan.ir.instructions.some((doc) => doc.relativePath === "CLAUDE.md")).toBe(true);
    expect(scan.ir.commands.map((command) => command.name)).toContain("review");
    expect(scan.ir.skills.map((skill) => skill.dirName).sort()).toEqual(["broken", "release"]);
    expect(scan.ir.agents[0]?.model).toBe("opus");
    expect(scan.ir.mcpServers.map((server) => server.id).sort()).toEqual(["docs", "github", "leaky"]);
    expect(scan.ir.hooks).toHaveLength(1);

    const ids = scan.findings.map((finding) => finding.id);
    expect(ids).toContain("malformed-frontmatter");
    expect(ids).toContain("paths-vs-globs");
    expect(ids).toContain("nonportable-hook");
    expect(ids).toContain("plaintext-secret");

    const secretFinding = scan.findings.find((finding) => finding.id === "plaintext-secret");
    expect(secretFinding?.message).not.toContain("sk-ant-fakeSecretValueForRedactionTests99");
    expect(scan.findings.some((finding) => finding.message.includes("docs.headers.Authorization"))).toBe(false);
    expect(scan.score).toBeGreaterThanOrEqual(0);
    expect(scan.score).toBeLessThan(100);
  });

  it("flags oversized instruction files", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    const { writeFile } = await import("node:fs/promises");
    const path = await import("node:path");
    await writeFile(path.join(root, "CLAUDE.md"), "x".repeat(128 * 1024 + 10));
    const scan = await scanProject(root, "repo");
    expect(scan.findings.some((finding) => finding.id === "oversized-instructions")).toBe(true);
  });
});
