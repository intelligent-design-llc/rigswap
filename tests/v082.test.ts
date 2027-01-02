import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { planMigration } from "../src/engine/plan.js";
import { scanProject } from "../src/engine/scan.js";
import { verifyProject } from "../src/engine/verify.js";
import { resolveHarnessManifest } from "../src/harness/extends.js";
import { rewriteToolNames } from "../src/tool-names.js";
import { VERSION } from "../src/version.js";
import { cleanupDir, copyFixture, packageVersion } from "./helpers.js";
import { pathExists } from "../src/fsutil.js";

const dirs: string[] = [];

afterEach(async () => {
  process.exitCode = 0;
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await cleanupDir(dir);
  }
});

describe("v0.8.2 migrate skip warnings", () => {
  it("prints the plan skip warning for linked AGENTS.md on dry-run, apply, and json", async () => {
    const root = await mkTemp("rigswap-082-link-");
    await writeFile(path.join(root, "CLAUDE.md"), "# Demo\n");
    try {
      await symlink(path.join(root, "CLAUDE.md"), path.join(root, "AGENTS.md"));
    } catch {
      return;
    }

    const dry = await capture(["migrate", root, "--from", "claude", "--target", "agents-md", "--dry-run", "--backend", "ollama"]);
    expect(dry.stdout).toContain("Skipped source files (left untouched): AGENTS.md");
    expect(dry.stdout).toMatch(/symlink|same file|source/i);
    expect(dry.stdout).not.toMatch(/^Already up to date/m);

    const applied = await capture(["migrate", root, "--from", "claude", "--target", "agents-md", "--yes", "--backend", "ollama"]);
    expect(applied.stdout).toContain("Skipped source files (left untouched): AGENTS.md");
    expect(await readFile(path.join(root, "CLAUDE.md"), "utf8")).toBe("# Demo\n");

    const json = await capture([
      "migrate",
      root,
      "--from",
      "claude",
      "--target",
      "agents-md",
      "--dry-run",
      "--json",
      "--backend",
      "ollama",
    ]);
    const parsed = JSON.parse(json.stdout) as { skippedSourceFiles?: string[] };
    expect(parsed.skippedSourceFiles).toContain("AGENTS.md");
  });
});

describe("v0.8.2 rewrite phrasing", () => {
  const cases: Array<{ target: string; input: string; expected: string }> = [
    {
      target: "agents-md",
      input: "Ask the maintainer with AskUserQuestion before merging.",
      expected: "Ask the maintainer before merging.",
    },
    {
      target: "agents-md",
      input: "Use the Task tool to delegate a separate review.",
      expected: "Use a subagent to delegate a separate review.",
    },
    {
      target: "agents-md",
      input: "Run Task(subagent_type=reviewer) for analysis.",
      expected: "Run a subagent (subagent_type=reviewer) for analysis.",
    },
    {
      target: "agents-md",
      input: "Use AskUserQuestion.",
      expected: "Ask the user.",
    },
    {
      target: "agents-md",
      input: "Confirm with AskUserQuestion before shipping.",
      expected: "Confirm by asking the user before shipping.",
    },
    {
      target: "opencode",
      input: "Use AskUserQuestion if the issue is ambiguous.",
      expected: "Use the `question` tool if the issue is ambiguous.",
    },
    {
      target: "opencode",
      input: "Call TodoWrite to record the issues.",
      expected: "Call the `todowrite` tool to record the issues.",
    },
    {
      target: "codex",
      input: "Use the Task tool to delegate a separate review.",
      expected: "Use the `spawn_agent` tool to delegate a separate review.",
    },
  ];

  it.each(cases)("rewrites $input for $target", ({ target, input, expected }) => {
    expect(rewriteToolNames(input, target).text).toBe(expected);
  });
});

describe("v0.8.2 AGENTS.md command headings", () => {
  it("does not duplicate a command heading that the body already contains", async () => {
    const root = await mkTemp("rigswap-082-cmd-");
    await writeFile(path.join(root, "CLAUDE.md"), "# Demo\n");
    await mkdir(path.join(root, ".claude", "commands"), { recursive: true });
    await writeFile(
      path.join(root, ".claude", "commands", "notes.md"),
      "---\ndescription: Notes\n---\n\n# Notes\n\nWrite notes.\n",
    );
    const scan = await scanProject(root, "repo", undefined, "claude");
    const plan = await planMigration(scan, { preset: "codex-local", backend: "ollama", target: "agents-md,codex" });
    const agents = plan.files.find((file) => file.path === "AGENTS.md")?.content ?? "";
    expect(agents).toContain("## Commands");
    expect(agents).toContain("Write notes.");
    expect(agents).not.toMatch(/### notes\nNotes\n\n#### Notes/);
    expect(agents.match(/^#+ .*notes/gim)?.length ?? 0).toBe(1);
  });
});

describe("v0.8.2 verify, extends, Codex skills, and CLI polish", () => {
  it("checks generated OpenCode skills and commands for leftover tool names", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    await writeFile(
      path.join(root, ".claude", "skills", "release", "SKILL.md"),
      "---\nname: release\ndescription: Prepare a release\n---\n\nUse AskUserQuestion before tagging.\n",
    );
    await capture(["migrate", root, "--from", "claude", "--preset", "portable-all", "--yes", "--backend", "ollama"]);
    const verified = await verifyProject(root);
    expect(
      verified.findings.some(
        (finding) => finding.id === "harness-tool-name" && finding.path.includes(".opencode/skills/release/SKILL.md"),
      ),
    ).toBe(true);
  });

  it("reports the 1 MB extends cap when a chunked body trips abort", async () => {
    const root = await mkTemp("rigswap-082-cap-");
    const chunk = new Uint8Array(64 * 1024);
    let pulls = 0;
    const fetchImpl: typeof fetch = async (_input, init) => {
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (init?.signal?.aborted) {
            controller.error(Object.assign(new Error("aborted"), { name: "AbortError" }));
            return;
          }
          pulls += 1;
          if (pulls > 40) {
            controller.close();
            return;
          }
          controller.enqueue(chunk);
        },
      });
      return new Response(stream, { status: 200 });
    };
    await writeFile(path.join(root, "rigswap.yaml"), "version: 1\nextends: https://example.com/huge.yaml\n");
    await expect(
      resolveHarnessManifest(await readFile(path.join(root, "rigswap.yaml"), "utf8"), {
        root,
        manifestPath: path.join(root, "rigswap.yaml"),
        fetchImpl,
      }),
    ).rejects.toThrow(/1 MB limit/);
  });

  it("emits Codex skills under .agents/skills", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    const scan = await scanProject(root, "repo", undefined, "claude");
    const plan = await planMigration(scan, { preset: "codex-local", backend: "ollama", target: "agents-md,codex" });
    expect(plan.files.some((file) => file.path === ".agents/skills/release/SKILL.md")).toBe(true);
    await capture(["migrate", root, "--from", "claude", "--target", "agents-md,codex", "--yes", "--backend", "ollama"]);
    expect(await pathExists(path.join(root, ".agents", "skills", "release", "SKILL.md"))).toBe(true);
    expect(await readFile(path.join(root, "CLAUDE.md"), "utf8")).toContain("Demo app");
  });

  it("groups scan tool-name warnings by file, line, and tool", async () => {
    const root = await mkTemp("rigswap-082-group-");
    await writeFile(path.join(root, "CLAUDE.md"), "Use AskUserQuestion.\n");
    const scan = await scanProject(root, "repo", undefined, "claude");
    const hits = scan.findings.filter((finding) => finding.id === "harness-tool-name" && finding.tool === "AskUserQuestion");
    expect(hits).toHaveLength(1);
    expect(hits[0]?.message).toMatch(/codex/);
  });

  it("returns exit code 2 for an unknown command", async () => {
    const result = await capture(["not-a-command"]);
    expect(result.code).toBe(2);
  });

  it("reports version 0.8.2", async () => {
    expect(VERSION).toBe(await packageVersion());
  });
});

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
