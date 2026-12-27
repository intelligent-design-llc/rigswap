import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { migratePlan } from "../src/engine/migrate.js";
import { planMigration } from "../src/engine/plan.js";
import { scanProject } from "../src/engine/scan.js";
import { rewriteClaudeRulePaths } from "../src/emitters/opencode.js";
import { cleanupDir, copyFixture } from "./helpers.js";

const execFileAsync = promisify(execFile);
const dirs: string[] = [];
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tscBin = path.join(repoRoot, "node_modules", "typescript", "bin", "tsc");

afterEach(async () => {
  process.exitCode = 0;
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await cleanupDir(dir);
  }
});

async function planned(root: string, opencodeVersion: "v1" | "v2" = "v1") {
  const scan = await scanProject(root, "repo");
  return planMigration(scan, {
    preset: "portable-all",
    backend: "llama-swap",
    opencodeVersion,
    pathEnv: "",
  });
}

async function compilePlugin(pluginPath: string, compiledDir: string): Promise<void> {
  await execFileAsync(
    process.execPath,
    [
      tscBin,
      "--strict",
      "--noEmit",
      "--target",
      "ES2022",
      "--module",
      "NodeNext",
      "--moduleResolution",
      "NodeNext",
      "--skipLibCheck",
      "--types",
      "node",
      pluginPath,
    ],
    { cwd: repoRoot },
  );
  await execFileAsync(
    process.execPath,
    [
      tscBin,
      "--target",
      "ES2022",
      "--module",
      "NodeNext",
      "--moduleResolution",
      "NodeNext",
      "--skipLibCheck",
      "--types",
      "node",
      "--outDir",
      compiledDir,
      pluginPath,
    ],
    { cwd: repoRoot },
  );
}

async function loadV1Plugin(root: string): Promise<{
  "tool.execute.before": (input: { tool: string }, output: { args: unknown }) => Promise<void>;
  "tool.execute.after": (input: { tool: string }, output: { args: unknown }) => Promise<void>;
}> {
  const pluginPath = path.join(root, ".opencode/plugins/claude-hooks-compat.ts");
  const compiledDir = path.join(root, ".opencode/plugins");
  await compilePlugin(pluginPath, compiledDir);
  const imported = (await import(pathToFileURL(path.join(compiledDir, "claude-hooks-compat.js")).href)) as {
    default: () => Promise<{
      "tool.execute.before": (input: { tool: string }, output: { args: unknown }) => Promise<void>;
      "tool.execute.after": (input: { tool: string }, output: { args: unknown }) => Promise<void>;
    }>;
  };
  return imported.default();
}

function namedExports(source: string): string[] {
  return [...source.matchAll(/^export\s+(?!default\b).+$/gm)].map((match) => match[0] ?? "");
}

describe("v0.2.1 Claude hook env and OpenCode V1 plugin exports", () => {
  it("blocks git push --force through CLAUDE_TOOL_INPUT on the V1 default plugin export", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    await mkdir(path.join(root, "scripts"), { recursive: true });
    await writeFile(
      path.join(root, "scripts", "block-force-push.mjs"),
      `const input = process.env.CLAUDE_TOOL_INPUT ?? "";
if (input.includes("git push --force")) {
  console.error("Blocked force push");
  process.exit(2);
}
`,
    );
    await writeFile(
      path.join(root, ".claude", "settings.json"),
      `${JSON.stringify(
        {
          hooks: {
            PreToolUse: [
              {
                matcher: "Bash",
                hooks: [
                  {
                    type: "command",
                    command: "node scripts/block-force-push.mjs",
                  },
                ],
              },
            ],
          },
        },
        null,
        2,
      )}\n`,
    );

    const plan = await planned(root, "v1");
    await migratePlan(plan, { dryRun: false });
    process.env.CLAUDE_PROJECT_DIR = root;
    const plugin = await loadV1Plugin(root);
    await expect(
      plugin["tool.execute.before"](
        { tool: "bash" },
        { args: { command: "git push --force origin main" } },
      ),
    ).rejects.toThrow(/Blocked force push|blocked/i);
    await expect(
      plugin["tool.execute.before"]({ tool: "bash" }, { args: { command: "git status" } }),
    ).resolves.toBeUndefined();
  });

  it("sets CLAUDE_FILE_PATH when a file tool runs", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    await mkdir(path.join(root, "scripts"), { recursive: true });
    const dumpPath = path.join(root, "hook-file-path.txt");
    await mkdir(path.join(root, "scripts"), { recursive: true });
    await writeFile(
      path.join(root, "scripts", "dump-file-path.mjs"),
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(dumpPath)}, process.env.CLAUDE_FILE_PATH ?? "");
`,
    );
    await writeFile(
      path.join(root, ".claude", "settings.json"),
      `${JSON.stringify(
        {
          hooks: {
            PreToolUse: [
              {
                matcher: "Edit",
                hooks: [
                  {
                    type: "command",
                    command: `node scripts/dump-file-path.mjs`,
                  },
                ],
              },
            ],
          },
        },
        null,
        2,
      )}\n`,
    );

    const plan = await planned(root, "v1");
    await migratePlan(plan, { dryRun: false });
    process.env.CLAUDE_PROJECT_DIR = root;
    const plugin = await loadV1Plugin(root);
    await plugin["tool.execute.before"](
      { tool: "edit" },
      { args: { file_path: "src/app.ts", old_string: "a", new_string: "b" } },
    );
    expect(await readFile(dumpPath, "utf8")).toBe("src/app.ts");

    await plugin["tool.execute.before"](
      { tool: "edit" },
      { args: { filePath: "src/other.ts" } },
    );
    expect(await readFile(dumpPath, "utf8")).toBe("src/other.ts");

    await plugin["tool.execute.before"]({ tool: "edit" }, { args: { path: "README.md" } });
    expect(await readFile(dumpPath, "utf8")).toBe("README.md");
  });

  it("emits a generated plugin whose only export is the default export", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);

    const v1 = await planned(root, "v1");
    const v1Plugin = v1.files.find((file) => file.path === ".opencode/plugins/claude-hooks-compat.ts")?.content ?? "";
    expect(v1Plugin).toMatch(/^export default /m);
    expect(namedExports(v1Plugin)).toEqual([]);
    expect(v1Plugin).not.toMatch(/^export (async )?function /m);
    expect(v1Plugin).not.toMatch(/^export const /m);
    expect(v1Plugin).toContain("async function handleToolExecuteBefore");
    expect(v1Plugin).toContain("async function handleToolExecuteAfter");

    const v2 = await planned(root, "v2");
    const v2Plugin = v2.files.find((file) => file.path === ".opencode/plugins/claude-hooks-compat.ts")?.content ?? "";
    expect(v2Plugin).toMatch(/^export default /m);
    expect(namedExports(v2Plugin)).toEqual([]);
    expect(v2Plugin).not.toMatch(/^export (async )?function /m);
    expect(v2Plugin).not.toMatch(/^export const /m);
  });
});

describe("v0.2.1 command rewrite hygiene", () => {
  it("rewrites backticked CLAUDE.md and .claude/rules references without duplicating AGENTS.md", async () => {
    expect(rewriteClaudeRulePaths("`AGENTS.md` and `AGENTS.md`")).toBe("`AGENTS.md`");
    const rewritten = rewriteClaudeRulePaths("`CLAUDE.md` and `.claude/rules/`");
    expect(rewritten).toBe("`CLAUDE.md` and `AGENTS.md`");
    expect(rewritten).not.toContain("`AGENTS.md` and `AGENTS.md`");
    expect(rewriteClaudeRulePaths("Follow `AGENTS.md` and `.claude/rules/testing.md`.")).toBe("Follow `AGENTS.md`.");
    expect(rewriteClaudeRulePaths("See `.claude/rules/a.md` and `.claude/rules/b.md`.")).toBe("See `AGENTS.md`.");

    const root = await copyFixture("claude-repo");
    dirs.push(root);
    await writeFile(
      path.join(root, ".claude", "commands", "review-rules.md"),
      "Read `CLAUDE.md` and `.claude/rules/` before reviewing $ARGUMENTS.\n",
    );
    const plan = await planned(root, "v2");
    const command = plan.files.find((file) => file.path === ".opencode/commands/review-rules.md")?.content ?? "";
    expect(command).not.toContain("`AGENTS.md` and `AGENTS.md`");
    expect(command).toContain("AGENTS.md");
    expect(command).not.toContain(".claude/rules/");
  });
});
