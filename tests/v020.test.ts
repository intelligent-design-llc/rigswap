import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { migratePlan } from "../src/engine/migrate.js";
import { planMigration } from "../src/engine/plan.js";
import { rollbackMigration } from "../src/engine/rollback.js";
import { scanProject } from "../src/engine/scan.js";
import { verifyProject } from "../src/engine/verify.js";
import { rewriteClaudeRulePaths } from "../src/emitters/opencode.js";
import { parseFrontmatter } from "../src/frontmatter.js";
import { mapAgentToolsToPermissions, mapPermissions, projectDenyPermissions } from "../src/mappers.js";
import { detectOpenCodeVersion } from "../src/opencode-version.js";
import { parseClaudeToolList } from "../src/tools.js";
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

async function planned(
  root: string,
  opencodeVersion: "auto" | "v1" | "v2" = "v2",
  homeDir?: string,
) {
  const scan = await scanProject(root, homeDir ? "all" : "repo", homeDir);
  return planMigration(scan, {
    preset: "portable-all",
    backend: "llama-swap",
    opencodeVersion,
    pathEnv: "",
  });
}

describe("v0.2.0 OpenCode V1/V2 emitters", () => {
  it("emits schema-valid V2 and V1 configs", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);

    const v2 = await planned(root, "v2");
    const v2Config = JSON.parse(v2.files.find((file) => file.path === "opencode.json")?.content ?? "{}") as Record<
      string,
      unknown
    >;
    expect(v2.opencodeVersion).toBe("v2");
    expect(v2Config.permissions).toBeTruthy();
    expect(v2Config.providers).toBeTruthy();
    expect(v2Config.permission).toBeUndefined();
    expect(v2Config.provider).toBeUndefined();
    expect((v2Config.mcp as { servers?: unknown }).servers).toBeTruthy();
    expect(JSON.stringify(v2Config)).toContain("@opencode/ai/providers/openai-compatible");

    const v1 = await planned(root, "v1");
    const v1Config = JSON.parse(v1.files.find((file) => file.path === "opencode.json")?.content ?? "{}") as Record<
      string,
      unknown
    >;
    expect(v1.opencodeVersion).toBe("v1");
    expect(v1Config.permission).toBeTruthy();
    expect(v1Config.provider).toBeTruthy();
    expect(v1Config.permissions).toBeUndefined();
    expect(v1Config.providers).toBeUndefined();
    expect(v1Config.mcp).toBeTruthy();
    expect((v1Config.mcp as { servers?: unknown }).servers).toBeUndefined();
    expect(JSON.stringify(v1Config)).toContain("@ai-sdk/openai-compatible");
    expect(JSON.stringify(v1Config)).toContain("baseURL");
    const github = (v1Config.mcp as Record<string, { type?: string }>).github;
    expect(github?.type).toBe("local");
    const docs = (v1Config.mcp as Record<string, { type?: string }>).docs;
    expect(docs?.type).toBe("remote");

    const v1Agent = v1.files.find((file) => file.path === ".opencode/agents/architect.md")?.content ?? "";
    expect(v1Agent).toContain("permission:");
    expect(v1Agent).not.toContain("permissions:");
    const v2Agent = v2.files.find((file) => file.path === ".opencode/agents/architect.md")?.content ?? "";
    expect(v2Agent).toContain("permissions:");
  });

  it("detects auto version from PATH and defaults to V2 with a V1 note", async () => {
    const empty = await detectOpenCodeVersion({ requested: "auto", pathEnv: "" });
    expect(empty.version).toBe("v2");
    expect(empty.note).toMatch(/--opencode-version v1/);

    const bin = await mkTemp("rigswap-oc-bin-");
    dirs.push(bin);
    await writeFakeBinary(bin, "opencode", "1.19.6");
    const v1 = await detectOpenCodeVersion({ requested: "auto", pathEnv: bin });
    expect(v1.version).toBe("v1");

    await writeFakeBinary(bin, "opencode2", "2.6.7");
    const v2 = await detectOpenCodeVersion({ requested: "auto", pathEnv: bin });
    expect(v2.version).toBe("v2");

    const forced = await detectOpenCodeVersion({ requested: "v1", pathEnv: bin });
    expect(forced.version).toBe("v1");
  });

  it("exposes --opencode-version on plan, diff, migrate, and verify", async () => {
    for (const command of ["plan", "diff", "migrate", "verify"]) {
      const help = await capture([command, "--help"]);
      expect(help.stdout).toContain("--opencode-version");
    }
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    const plan = await capture(["plan", root, "--opencode-version", "v1", "--json"]);
    const parsed = JSON.parse(plan.stdout) as { plan: { opencodeVersion: string; files: Array<{ path: string }> } };
    expect(parsed.plan.opencodeVersion).toBe("v1");
  });
});

describe("v0.2.0 subagent deny inheritance", () => {
  it("appends project deny rules after subagent allow rules", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    await mkdir(path.join(root, ".claude", "agents"), { recursive: true });
    await writeFile(
      path.join(root, ".claude", "agents", "security-auditor.md"),
      ["---", "name: security-auditor", "description: Audit", "tools: Read, Bash", "---", "", "Audit the repo.", ""].join(
        "\n",
      ),
    );
    await writeFile(
      path.join(root, ".claude", "settings.json"),
      `${JSON.stringify(
        {
          permissions: {
            allow: ["Read(*)"],
            deny: ["Bash(rm -rf *)", "Read(.env*)"],
          },
        },
        null,
        2,
      )}\n`,
    );

    const plan = await planned(root, "v2");
    const agent = plan.files.find((file) => file.path === ".opencode/agents/security-auditor.md")?.content ?? "";
    const parsed = parseFrontmatter(agent);
    const permissions = parsed.data.permissions as Array<{ action: string; resource: string; effect: string }>;
    expect(Array.isArray(permissions)).toBe(true);
    const lastAllow = permissions.map((rule) => rule.effect).lastIndexOf("allow");
    const firstDenyAfterAllow = permissions.findIndex(
      (rule, index) => index > lastAllow && rule.effect === "deny" && rule.resource !== "*",
    );
    expect(lastAllow).toBeGreaterThanOrEqual(0);
    expect(firstDenyAfterAllow).toBeGreaterThan(lastAllow);
    expect(permissions.slice(firstDenyAfterAllow).every((rule) => rule.effect === "deny")).toBe(true);
    expect(permissions.some((rule) => rule.effect === "deny" && rule.resource.includes("rm -rf"))).toBe(true);
    expect(permissions.some((rule) => rule.effect === "deny" && rule.resource.includes(".env"))).toBe(true);

    const scan = await scanProject(root, "repo");
    const inherited = mapAgentToolsToPermissions(
      ["Read", "Bash"],
      projectDenyPermissions(scan.ir.permissions),
      "v2",
    );
    expect(inherited.at(-1)?.effect).toBe("deny");
    expect(mapPermissions(scan.ir.permissions).some((rule) => rule.effect === "deny")).toBe(true);
  });
});

describe("v0.2.0 Claude hooks plugin", () => {
  it("compiles the generated plugin and blocks git push --force", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    await mkdir(path.join(root, "scripts"), { recursive: true });
    const hook = path.join(root, "scripts", "block-force-push.sh");
    await writeFile(
      hook,
      [
        "#!/bin/sh",
        "payload=$(cat)",
        'echo "$payload" | grep -q "git push --force" && { echo "blocked force push" >&2; exit 2; }',
        "exit 0",
        "",
      ].join("\n"),
    );
    await chmod(hook, 0o755);
    await writeFile(
      path.join(root, ".claude", "settings.json"),
      `${JSON.stringify(
        {
          hooks: {
            PreToolUse: [
              {
                matcher: "Bash",
                hooks: [{ type: "command", command: "./scripts/block-force-push.sh" }],
              },
            ],
            SessionStart: [
              {
                hooks: [{ type: "command", command: "echo start" }],
              },
            ],
          },
        },
        null,
        2,
      )}\n`,
    );

    const plan = await planned(root, "v1");
    const plugin = plan.files.find((file) => file.path === ".opencode/plugins/claude-hooks-compat.ts");
    expect(plugin?.content).toContain("[PARTIAL]");
    expect(plugin?.content).toContain("handleToolExecuteBefore");
    expect(plugin?.content).not.toContain("TODO: Port Claude");

    await migratePlan(plan, { dryRun: false });
    const pluginPath = path.join(root, ".opencode/plugins/claude-hooks-compat.ts");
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

    const compiledDir = path.join(root, ".opencode/plugins");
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
    const imported = (await import(pathToFileURL(path.join(compiledDir, "claude-hooks-compat.js")).href)) as {
      default: () => Promise<{
        "tool.execute.before": (input: { tool: string }, output: { args: unknown }) => Promise<void>;
      }>;
    };
    process.env.CLAUDE_PROJECT_DIR = root;
    const loaded = await imported.default();
    await expect(
      loaded["tool.execute.before"](
        { tool: "shell" },
        { args: { command: "git push --force origin main" } },
      ),
    ).rejects.toThrow(/blocked force push|blocked/i);
    await expect(
      loaded["tool.execute.before"]({ tool: "shell" }, { args: { command: "git status" } }),
    ).resolves.toBeUndefined();
  });
});

describe("v0.2.0 P1 conversion gaps", () => {
  it("loads AGENTS.local.md through opencode.json instructions", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    const plan = await planned(root, "v2");
    const config = JSON.parse(plan.files.find((file) => file.path === "opencode.json")?.content ?? "{}") as {
      instructions?: string[];
    };
    expect(config.instructions).toEqual(["AGENTS.md", "AGENTS.local.md"]);
  });

  it("parses parenthesis-aware tool lists and maps Claude specifiers", () => {
    expect(parseClaudeToolList("Read, Bash(git diff:*), Grep")).toEqual(["Read", "Bash(git diff:*)", "Grep"]);
    const mapped = mapAgentToolsToPermissions(["Read", "Bash(git diff:*)", "WebFetch", "WebSearch"], [], "v2");
    expect(mapped).toEqual(
      expect.arrayContaining([
        { action: "read", resource: "*", effect: "allow" },
        { action: "shell", resource: "git diff *", effect: "allow" },
        { action: "webfetch", resource: "*", effect: "allow" },
        { action: "websearch", resource: "*", effect: "allow" },
      ]),
    );
    expect(mapped.some((rule) => rule.action.includes("bash(git"))).toBe(false);
  });

  it("emits global skills and commands into the user OpenCode config dir", async () => {
    const home = await mkTemp("rigswap-home-");
    dirs.push(home);
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    await mkdir(path.join(home, ".claude", "skills", "global-skill"), { recursive: true });
    await mkdir(path.join(home, ".claude", "commands"), { recursive: true });
    await writeFile(
      path.join(home, ".claude", "skills", "global-skill", "SKILL.md"),
      "---\nname: global-skill\ndescription: User skill\n---\n\nDo global work.\n",
    );
    await writeFile(
      path.join(home, ".claude", "commands", "standup.md"),
      "---\ndescription: Standup\n---\n\nSummarize yesterday.\n",
    );

    const scan = await scanProject(root, "all", home);
    const plan = await planMigration(scan, {
      preset: "portable-all",
      backend: "llama-swap",
      opencodeVersion: "v2",
      pathEnv: "",
    });
    expect(plan.files.some((file) => file.path === "~/.config/opencode/skills/global-skill/SKILL.md")).toBe(true);
    expect(plan.files.some((file) => file.path === "~/.config/opencode/commands/standup.md")).toBe(true);
    expect(plan.files.some((file) => file.path === ".opencode/skills/global-skill/SKILL.md")).toBe(false);
    expect(plan.files.some((file) => file.path === ".opencode/commands/standup.md")).toBe(false);
    const skill = plan.files.find((file) => file.path === "~/.config/opencode/skills/global-skill/SKILL.md");
    expect(skill?.absolutePath.startsWith(home)).toBe(true);
  });

  it("reads project-scoped ~/.claude.json MCPs and warns about silent-drop features", async () => {
    const home = await mkTemp("rigswap-home-mcp-");
    dirs.push(home);
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    await writeFile(
      path.join(home, ".claude.json"),
      `${JSON.stringify(
        {
          mcpServers: {
            globaldocs: { type: "http", url: "https://global.example/mcp" },
          },
          projects: {
            [root]: {
              mcpServers: {
                projectdb: { command: "npx", args: ["-y", "db-mcp"], cwd: "/tmp/db", oauth: { clientId: "abc" } },
              },
            },
          },
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(
      path.join(root, ".claude", "settings.json"),
      `${JSON.stringify(
        {
          env: { DEMO_FLAG: "1" },
          outputStyle: "concise",
          enabledPlugins: ["demo-plugin"],
          permissions: { defaultMode: "acceptEdits", deny: ["Read(.env*)"] },
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(
      path.join(root, ".claude", "commands", "review.md"),
      "---\ndescription: Review\nallowed-tools: Bash(git diff:*)\nargument-hint: PR number\n---\n\nReview $ARGUMENTS.\n",
    );
    await writeFile(
      path.join(root, ".claude", "agents", "architect.md"),
      "---\nname: architect\ndescription: Design\ntools: Read, Grep\nmcpServers:\n  docs: {}\n---\n\nDesign only.\n",
    );

    const scan = await scanProject(root, "all", home);
    expect(scan.ir.mcpServers.map((server) => server.id)).toEqual(
      expect.arrayContaining(["github", "docs", "leaky", "globaldocs", "projectdb"]),
    );
    const ids = scan.findings.map((finding) => finding.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        "unconverted-settings-env",
        "unconverted-default-mode",
        "unconverted-output-style",
        "unconverted-plugins",
        "unconverted-mcp-cwd",
        "unconverted-mcp-oauth",
        "unconverted-command-allowed-tools",
        "unconverted-command-argument-hint",
        "unconverted-agent-mcp",
      ]),
    );

    const plan = await planMigration(scan, {
      preset: "portable-all",
      backend: "llama-swap",
      opencodeVersion: "v2",
      pathEnv: "",
    });
    expect(plan.findings.some((finding) => finding.id === "unconverted-plugins")).toBe(true);
    const opencode = plan.files.find((file) => file.path === "opencode.json")?.content ?? "";
    expect(opencode).toContain("projectdb");
    expect(opencode).toContain("globaldocs");
  });

  it("rewrites duplicate AGENTS.md command references and cleans rollback manifest", async () => {
    expect(rewriteClaudeRulePaths("See AGENTS.md and `.claude/rules/testing.md` before reviewing.")).toBe(
      "See AGENTS.md before reviewing.",
    );

    const root = await copyFixture("claude-repo");
    dirs.push(root);
    await writeFile(
      path.join(root, ".claude", "commands", "review-pr.md"),
      "Follow AGENTS.md and `.claude/rules/testing.md`.\n",
    );
    const plan = await planned(root, "v2");
    const command = plan.files.find((file) => file.path === ".opencode/commands/review-pr.md")?.content ?? "";
    expect(command).not.toContain("AGENTS.md and AGENTS.md");
    expect(command).toContain("AGENTS.md");

    const migrated = await migratePlan(plan, { dryRun: false });
    await rollbackMigration(root, migrated.backupId);
    await expect(readFile(path.join(root, ".rigswap", "manifest.json"), "utf8")).rejects.toThrow();
  });

  it("runs OpenCode debug config during verify when a matching binary is on PATH", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    await migratePlan(await planned(root, "v2"), { dryRun: false });

    const bin = await mkTemp("rigswap-verify-bin-");
    dirs.push(bin);
    await writeFakeBinary(bin, "opencode2", "2.6.7", true);
    const verified = await verifyProject(root, { opencodeVersion: "v2", pathEnv: bin });
    expect(verified.findings.some((finding) => finding.id === "opencode-debug-config")).toBe(true);
    expect(verified.ok).toBe(true);
  });
});

async function writeFakeBinary(dir: string, name: string, version: string, acceptDebug = false): Promise<void> {
  const file = path.join(dir, name);
  const debug = acceptDebug
    ? 'if [ "$1" = "debug" ] && [ "$2" = "config" ]; then echo "{\\"ok\\":true}"; exit 0; fi'
    : "";
  await writeFile(
    file,
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${version}"; exit 0; fi\n${debug}\necho "unexpected $@" >&2\nexit 1\n`,
  );
  await chmod(file, 0o755);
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

async function mkTemp(prefix: string): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}
