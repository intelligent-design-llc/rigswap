import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { pathExists } from "../src/fsutil.js";
import { rewriteToolNames } from "../src/tool-names.js";
import { VERSION } from "../src/version.js";
import { cleanupDir, packageVersion } from "./helpers.js";

const dirs: string[] = [];

afterEach(async () => {
  process.exitCode = 0;
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await cleanupDir(dir);
  }
});

describe("v0.8.3 QA repros", () => {
  it("1. maps Codex deny rules, permissions, and subagents or reports them as partial", async () => {
    const root = await mkTemp("rigswap-083-codex-deny-");
    await writeFile(path.join(root, "CLAUDE.md"), "# Demo\n");
    await mkdir(path.join(root, ".claude", "agents"), { recursive: true });
    await writeFile(
      path.join(root, ".claude", "settings.json"),
      JSON.stringify({ permissions: { deny: ["Bash(git push --force*)", "Read(./.env)"] } }, null, 2),
    );
    await writeFile(
      path.join(root, ".claude", "agents", "reviewer.md"),
      "---\nname: reviewer\ndescription: Review without editing\ntools: Read, Grep\n---\n\nReview the diff.\n",
    );

    const planned = await capture(["plan", root, "--from", "claude", "--target", "codex", "--backend", "ollama"]);
    expect(planned.stdout + planned.stderr).toMatch(/deny|permission|subagent|reviewer/i);
    expect(planned.stdout).toMatch(/PARTIAL|MANUAL|partial|manual/);

    const migrated = await capture(["migrate", root, "--from", "claude", "--target", "codex", "--backend", "ollama", "--yes"]);
    expect(migrated.code, migrated.stderr || migrated.stdout).toBe(0);
    const agents = await readFile(path.join(root, "AGENTS.md"), "utf8");
    expect(agents).toMatch(/git push --force|deny/i);
    expect(agents).toContain(".env");
    expect(agents).toMatch(/reviewer/i);

    const toml = await readFile(path.join(root, ".codex", "config.toml"), "utf8");
    expect(toml).toMatch(/sandbox_mode|approval_policy|permissions|deny/);
    const rulesExist = await pathExists(path.join(root, ".codex", "rules", "rigswap.rules"));
    const agentToml = await pathExists(path.join(root, ".codex", "agents", "reviewer.toml"));
    expect(rulesExist || toml.includes("deny") || agents.includes("git push --force")).toBe(true);
    expect(agentToml || agents.includes("reviewer")).toBe(true);

    const verified = await capture(["verify", root]);
    expect(verified.stdout + verified.stderr).toMatch(/deny|permission|subagent|reviewer|partial/i);
  });

  it("2. sync merges an existing opencode.json instead of replacing unmanaged keys", async () => {
    const root = await mkTemp("rigswap-083-opencode-merge-");
    await writeFile(path.join(root, "CLAUDE.md"), "# Demo\n");
    await writeFile(
      path.join(root, "opencode.json"),
      JSON.stringify(
        {
          theme: "tokyonight",
          mcp: { user_server: { type: "local", command: ["echo", "hello"] } },
        },
        null,
        2,
      ),
    );
    expect((await capture(["init", root, "--yes", "--from", "claude", "--target", "opencode", "--backend", "ollama"])).code).toBe(0);
    expect((await capture(["sync", root, "--yes"])).code).toBe(0);
    const config = JSON.parse(await readFile(path.join(root, "opencode.json"), "utf8")) as {
      theme?: string;
      mcp?: Record<string, unknown>;
    };
    expect(config.theme).toBe("tokyonight");
    const servers = (config.mcp?.servers ?? config.mcp) as Record<string, unknown> | undefined;
    expect(servers?.user_server).toBeTruthy();
  });

  it("3. keeps the Cursor command name in AGENTS.md", async () => {
    const root = await mkTemp("rigswap-083-cursor-cmd-");
    await writeFile(path.join(root, ".cursorrules"), "Keep deploys reviewed.\n");
    await mkdir(path.join(root, ".cursor", "commands"), { recursive: true });
    await writeFile(path.join(root, ".cursor", "commands", "deploy.md"), "# Deploy\n\nDeploy the staging environment after tests pass.\n");
    const migrated = await capture(["migrate", root, "--from", "cursor", "--target", "codex", "--backend", "ollama", "--yes"]);
    expect(migrated.code, migrated.stderr || migrated.stdout).toBe(0);
    const agents = await readFile(path.join(root, "AGENTS.md"), "utf8");
    expect(agents).toMatch(/###\s+deploy/i);
    expect(agents).toContain("Deploy the staging environment after tests pass.");
  });

  it("4. refuses rollback after user edits unless --force, and keeps the backup", async () => {
    const root = await mkTemp("rigswap-083-rollback-edit-");
    await writeFile(path.join(root, "CLAUDE.md"), "# Demo\n");
    expect((await capture(["migrate", root, "--from", "claude", "--target", "agents-md", "--backend", "ollama", "--yes"])).code).toBe(0);
    const agentsPath = path.join(root, "AGENTS.md");
    await writeFile(agentsPath, `${await readFile(agentsPath, "utf8")}\nUser edit after migrate.\n`);

    const refused = await capture(["rollback", "--path", root, "--yes"]);
    expect(refused.code).not.toBe(0);
    expect(refused.stdout + refused.stderr).toMatch(/edit|drift|force|changed/i);
    expect(await readFile(agentsPath, "utf8")).toContain("User edit after migrate.");
    expect(await pathExists(path.join(root, ".rigswap", "backups"))).toBe(true);

    const forced = await capture(["rollback", "--path", root, "--yes", "--force"]);
    expect(forced.code, forced.stderr || forced.stdout).toBe(0);
    expect(await pathExists(agentsPath)).toBe(false);
  });

  it("5. --scope all writes global Codex instructions and global MCP/model config", async () => {
    const home = await mkTemp("rigswap-083-scope-all-home-");
    const root = await mkTemp("rigswap-083-scope-all-");
    await mkdir(path.join(home, ".claude"), { recursive: true });
    await writeFile(path.join(home, ".claude", "CLAUDE.md"), "# Global Claude\n");
    await writeFile(
      path.join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          globalDocs: { type: "http", url: "https://mcp.example.com/global", headers: { Authorization: "Bearer ${GLOBAL_TOKEN}" } },
        },
      }),
    );
    await writeFile(path.join(root, "CLAUDE.md"), "# Project\n");

    const migrated = await capture([
      "migrate",
      root,
      "--from",
      "claude",
      "--scope",
      "all",
      "--target",
      "opencode,codex",
      "--home",
      home,
      "--backend",
      "ollama",
      "--yes",
    ]);
    expect(migrated.code, migrated.stderr || migrated.stdout).toBe(0);
    expect(await pathExists(path.join(home, ".codex", "AGENTS.md"))).toBe(true);
    expect(await pathExists(path.join(home, ".config", "opencode", "AGENTS.md"))).toBe(true);
    const projectOpenCode = await readFile(path.join(root, "opencode.json"), "utf8");
    expect(projectOpenCode).not.toContain("globalDocs");
    const globalOpenCodePath = path.join(home, ".config", "opencode", "opencode.json");
    const globalCodexPath = path.join(home, ".codex", "config.toml");
    expect(await pathExists(globalOpenCodePath)).toBe(true);
    expect(await pathExists(globalCodexPath)).toBe(true);
    expect(await readFile(globalOpenCodePath, "utf8")).toContain("globalDocs");
    expect(await readFile(globalCodexPath, "utf8")).toContain("globalDocs");
  });

  it("6. refuses writes and extends reads that resolve outside the project through symlinks", async () => {
    const outside = await mkTemp("rigswap-083-outside-");
    const root = await mkTemp("rigswap-083-symlink-");
    await writeFile(path.join(root, "CLAUDE.md"), "# Demo\n");
    await mkdir(path.join(root, ".claude", "skills", "release"), { recursive: true });
    await writeFile(path.join(root, ".claude", "skills", "release", "SKILL.md"), "---\nname: release\n---\n\nShip it.\n");
    await mkdir(outside, { recursive: true });
    try {
      await symlink(outside, path.join(root, ".agents"));
    } catch {
      return;
    }
    const migrated = await capture(["migrate", root, "--from", "claude", "--target", "codex", "--backend", "ollama", "--yes"]);
    expect(migrated.code).not.toBe(0);
    expect(migrated.stderr + migrated.stdout).toMatch(/outside|symlink|refus/i);
    expect(await pathExists(path.join(outside, "skills", "release", "SKILL.md"))).toBe(false);

    const extendsRoot = await mkTemp("rigswap-083-extends-link-");
    const secret = path.join(outside, "parent.yaml");
    await writeFile(secret, "version: 1\ninstructions: leaked\n");
    await writeFile(path.join(extendsRoot, "rigswap.yaml"), "extends:\n  - ./linked.yaml\nversion: 1\n");
    try {
      await symlink(secret, path.join(extendsRoot, "linked.yaml"));
    } catch {
      return;
    }
    const inspected = await capture(["inspect", extendsRoot, "--offline"]);
    expect(inspected.code).not.toBe(0);
    expect(inspected.stderr + inspected.stdout).toMatch(/outside|symlink|refus/i);
  });

  it("7. reports malformed .mcp.json as a lint error", async () => {
    const root = await mkTemp("rigswap-083-bad-mcp-");
    await writeFile(path.join(root, "CLAUDE.md"), "# Demo\n");
    await writeFile(path.join(root, ".mcp.json"), "{ invalid json");
    const scanned = await capture(["scan", root, "--json"]);
    expect(scanned.code).toBe(1);
    const parsed = JSON.parse(scanned.stdout) as { findings: Array<{ id: string; path: string; severity: string }> };
    expect(parsed.findings.some((finding) => finding.severity === "error" && finding.path.includes(".mcp.json"))).toBe(true);
  });

  it("8. strips BOM and normalizes CRLF in generated instructions", async () => {
    const root = await mkTemp("rigswap-083-bom-");
    await writeFile(path.join(root, "CLAUDE.md"), "\uFEFF# Demo\r\n\r\nUse LF output.\r\n");
    expect((await capture(["migrate", root, "--from", "claude", "--target", "agents-md", "--backend", "ollama", "--yes"])).code).toBe(0);
    const agents = await readFile(path.join(root, "AGENTS.md"), "utf8");
    expect(agents.includes("\uFEFF")).toBe(false);
    expect(agents.includes("\r\n")).toBe(false);
    expect(agents).toContain("Use LF output.");
  });

  it("9. does not warn that rewritten tool names were left unchanged", async () => {
    const root = await mkTemp("rigswap-083-rewrite-warn-");
    await writeFile(path.join(root, "CLAUDE.md"), "Use AskUserQuestion before merging.\n");
    const migrated = await capture([
      "migrate",
      root,
      "--from",
      "claude",
      "--target",
      "codex",
      "--backend",
      "ollama",
      "--rewrite-tools",
      "--yes",
    ]);
    expect(migrated.code, migrated.stderr || migrated.stdout).toBe(0);
    expect(await readFile(path.join(root, "AGENTS.md"), "utf8")).not.toContain("AskUserQuestion");
    expect(migrated.stdout).not.toContain("Tool-name rewrites left unchanged");
  });

  it("10. does not repeat hyphenated command headings that match the command name", async () => {
    const root = await mkTemp("rigswap-083-hyphen-");
    await writeFile(path.join(root, "CLAUDE.md"), "# Demo\n");
    await mkdir(path.join(root, ".claude", "commands"), { recursive: true });
    await writeFile(path.join(root, ".claude", "commands", "fix-issue.md"), "# Fix issue\n\nFix the reported issue.\n");
    expect((await capture(["migrate", root, "--from", "claude", "--target", "codex", "--backend", "ollama", "--yes"])).code).toBe(0);
    const agents = await readFile(path.join(root, "AGENTS.md"), "utf8");
    expect(agents).toContain("Fix the reported issue.");
    expect(agents).not.toMatch(/### fix-issue\n+#### Fix issue/);
    expect(agents.match(/^#+ .*fix[- ]issue/gim)?.length ?? 0).toBe(1);
  });

  it("11. rewrites remaining ungrammatical tool-name sentences", () => {
    const cases: Array<{ target: string; input: string; expected: string }> = [
      {
        target: "codex",
        input: "Check the logs, then use AskUserQuestion to confirm.",
        expected: "Check the logs, then ask the user to confirm.",
      },
      {
        target: "agents-md",
        input: "If unsure, call TodoWrite.",
        expected: "If unsure, update the task list.",
      },
      {
        target: "codex",
        input: "Never use AskUserQuestion in CI.",
        expected: "Never ask the user in CI.",
      },
      {
        target: "codex",
        input: "Read the file with the Read tool.",
        expected: "Read the file.",
      },
      {
        target: "opencode",
        input: "Run scripts/check.sh, then use AskUserQuestion to confirm the version.",
        expected: "Run scripts/check.sh, then use the `question` tool to confirm the version.",
      },
      {
        target: "opencode",
        input: "If unsure, call TodoWrite.",
        expected: "If unsure, call the `todowrite` tool.",
      },
    ];
    for (const item of cases) {
      expect(rewriteToolNames(item.input, item.target).text, item.input).toBe(item.expected);
    }
  });

  it("12. warns when OpenCode or Codex is targeted without LiteLLM config", async () => {
    const root = await mkTemp("rigswap-083-litellm-");
    await writeFile(path.join(root, "CLAUDE.md"), "# Demo\n");
    const migrated = await capture(["migrate", root, "--from", "claude", "--target", "opencode", "--backend", "ollama", "--yes"]);
    expect(migrated.code, migrated.stderr || migrated.stdout).toBe(0);
    expect(migrated.stdout + migrated.stderr).toMatch(/litellm/i);
    expect(migrated.stdout + migrated.stderr).toMatch(/--target.*litellm|litellm-config/i);
  });

  it("13. cleans irrelevant output, preview counts, bang commands, and no-op sync state writes", async () => {
    const root = await mkTemp("rigswap-083-polish-");
    await writeFile(path.join(root, "CLAUDE.md"), "# Demo\n");
    await mkdir(path.join(root, ".claude", "commands"), { recursive: true });
    await writeFile(path.join(root, ".claude", "commands", "status.md"), "Show !`git status` output.\n");

    const planned = await capture(["plan", root, "--from", "claude", "--target", "codex", "--backend", "ollama"]);
    expect(planned.stderr + planned.stdout).not.toMatch(/OpenCode not found/);
    expect(planned.stdout).toMatch(/PARTIAL|partial/);

    const dry = await capture(["migrate", root, "--from", "claude", "--target", "codex", "--backend", "ollama", "--dry-run"]);
    expect(dry.stdout).toContain(".gitignore");

    const migrated = await capture(["migrate", root, "--from", "claude", "--target", "codex", "--backend", "ollama", "--yes"]);
    expect(migrated.stdout).not.toContain("plugin stubs");
    const command = await readFile(path.join(root, "AGENTS.md"), "utf8");
    expect(command).toMatch(/git status/);

    expect((await capture(["init", root, "--yes", "--from", "claude", "--target", "agents-md", "--backend", "ollama"])).code).toBe(0);
    expect((await capture(["sync", root, "--yes"])).code).toBe(0);
    const statePath = path.join(root, ".rigswap", "state.json");
    const before = await readFile(statePath, "utf8");
    const again = await capture(["sync", root, "--yes"]);
    expect(again.stdout).toContain("Already up to date");
    expect(await readFile(statePath, "utf8")).toBe(before);
  });

  it("keeps CRLF skill scripts idempotent and rollback-safe", async () => {
    const root = await mkTemp("rigswap-083-crlf-script-");
    await writeFile(path.join(root, "CLAUDE.md"), "# Demo\n");
    await mkdir(path.join(root, ".claude", "skills", "release", "scripts"), { recursive: true });
    await writeFile(path.join(root, ".claude", "skills", "release", "SKILL.md"), "---\nname: release\n---\n\nShip it.\n");
    await writeFile(path.join(root, ".claude", "skills", "release", "scripts", "notes.sh"), "#!/bin/sh\r\necho notes\r\n");
    expect((await capture(["migrate", root, "--from", "claude", "--target", "opencode,codex", "--backend", "ollama", "--yes"])).code).toBe(0);
    const again = await capture(["migrate", root, "--from", "claude", "--target", "opencode,codex", "--backend", "ollama", "--yes", "--json"]);
    expect(again.code).toBe(0);
    expect((JSON.parse(again.stdout) as { written: string[] }).written).toEqual([]);
    const rolled = await capture(["rollback", "--path", root, "--yes"]);
    expect(rolled.code, rolled.stderr || rolled.stdout).toBe(0);
  });

  it("reports version 0.8.5", async () => {
    expect(VERSION).toBe(await packageVersion());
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

async function mkTemp(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
