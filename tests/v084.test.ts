import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { codexPrefixMatches, parseCodexPrefixRules } from "../src/codex-rules.js";
import { pathExists } from "../src/fsutil.js";
import { rewriteToolNames } from "../src/tool-names.js";
import { VERSION } from "../src/version.js";
import { cleanupDir, packageVersion } from "./helpers.js";

const dirs: string[] = [];
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0x01, 0x02]);

afterEach(async () => {
  process.exitCode = 0;
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await cleanupDir(dir);
  }
});

describe("v0.8.5 QA repros", () => {
  it("1. Codex :* deny rules match real commands under execpolicy prefix semantics", async () => {
    const root = await project();
    await mkdir(path.join(root, ".claude"), { recursive: true });
    await writeFile(
      path.join(root, ".claude", "settings.json"),
      JSON.stringify({
        permissions: {
          deny: ["Bash(rm -rf:*)", "Bash(git push --force:*)"],
          ask: ["Bash(git commit:*)"],
        },
      }),
    );
    expect((await capture(["migrate", root, "--from", "claude", "--target", "codex", "--backend", "ollama", "--yes"])).code).toBe(0);
    const rules = await readFile(path.join(root, ".codex", "rules", "rigswap.rules"), "utf8");
    expect(rules).not.toMatch(/pattern = \[[^\]]*:/);
    const parsed = parseCodexPrefixRules(rules);
    expect(parsed.some((rule) => rule.decision === "forbidden" && codexPrefixMatches(rule.pattern, ["rm", "-rf", "build"]))).toBe(true);
    expect(parsed.some((rule) => rule.decision === "forbidden" && codexPrefixMatches(rule.pattern, ["git", "push", "--force", "origin", "main"]))).toBe(true);
    expect(parsed.some((rule) => rule.decision === "prompt" && codexPrefixMatches(rule.pattern, ["git", "commit", "-m", "msg"]))).toBe(true);
    expect(parsed.some((rule) => codexPrefixMatches(rule.pattern, ["git", "push", "origin", "main"]))).toBe(false);
    expect(rules).toMatch(/match\s*=/);
  });

  it("2. names Codex deny rules that cannot be enforced", async () => {
    const root = await project();
    await mkdir(path.join(root, ".claude"), { recursive: true });
    await writeFile(
      path.join(root, ".claude", "settings.json"),
      JSON.stringify({ permissions: { deny: ["Bash", "Edit(./src/**)", "WebFetch(domain:internal.example.com)"] } }),
    );
    const planned = await capture(["plan", root, "--from", "claude", "--target", "codex", "--backend", "ollama"]);
    expect(planned.stdout + planned.stderr).toMatch(/Bash/);
    expect(planned.stdout + planned.stderr).toMatch(/Edit\(\.\/src\/\*\*\)|src\/\*\*/);
    expect(planned.stdout + planned.stderr).toMatch(/WebFetch|internal\.example\.com/);
    expect((await capture(["migrate", root, "--from", "claude", "--target", "codex", "--backend", "ollama", "--yes"])).code).toBe(0);
    const verified = await capture(["verify", root]);
    expect(verified.stdout + verified.stderr).toMatch(/Bash|Edit|WebFetch|unenforced|partial/i);
    const agents = await readFile(path.join(root, "AGENTS.md"), "utf8");
    expect(agents).toContain("Bash");
    expect(agents).toContain("internal.example.com");
  });

  it("3. merging OpenCode config keeps existing V2 permission denies", async () => {
    const root = await project();
    await writeFile(
      path.join(root, "opencode.json"),
      JSON.stringify({
        permissions: [
          { action: "shell", resource: "curl *", effect: "deny" },
          { action: "read", resource: ".env", effect: "deny" },
        ],
      }),
    );
    await mkdir(path.join(root, ".claude"), { recursive: true });
    await writeFile(
      path.join(root, ".claude", "settings.json"),
      JSON.stringify({ permissions: { deny: ["Bash(rm -rf*)"], allow: ["Read(**/.env)"] } }),
    );
    expect((await capture(["migrate", root, "--from", "claude", "--target", "opencode", "--backend", "ollama", "--opencode-version", "v2", "--yes"])).code).toBe(0);
    const config = JSON.parse(await readFile(path.join(root, "opencode.json"), "utf8")) as {
      permissions?: Array<{ action: string; resource: string; effect: string }>;
    };
    expect(config.permissions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: "shell", resource: "curl *", effect: "deny" }),
        expect.objectContaining({ action: "read", resource: ".env", effect: "deny" }),
      ]),
    );
  });

  it("4. copies binary skill assets byte-for-byte on migrate and sync", async () => {
    const root = await project();
    await mkdir(path.join(root, ".claude", "skills", "release"), { recursive: true });
    await writeFile(path.join(root, ".claude", "skills", "release", "SKILL.md"), "---\nname: release\ndescription: Ship\n---\n\nShip it.\n");
    await writeFile(path.join(root, ".claude", "skills", "release", "diagram.png"), PNG);
    expect((await capture(["migrate", root, "--from", "claude", "--target", "opencode,codex", "--backend", "ollama", "--yes"])).code).toBe(0);
    expect(await readFile(path.join(root, ".opencode", "skills", "release", "diagram.png"))).toEqual(PNG);
    expect(await readFile(path.join(root, ".agents", "skills", "release", "diagram.png"))).toEqual(PNG);

    const synced = await project();
    await mkdir(path.join(synced, ".claude", "skills", "release"), { recursive: true });
    await writeFile(path.join(synced, ".claude", "skills", "release", "SKILL.md"), "---\nname: release\ndescription: Ship\n---\n\nShip it.\n");
    await writeFile(path.join(synced, ".claude", "skills", "release", "diagram.png"), PNG);
    expect((await capture(["init", synced, "--yes", "--from", "claude", "--target", "opencode,codex", "--backend", "ollama"])).code).toBe(0);
    expect((await capture(["sync", synced, "--yes"])).code).toBe(0);
    expect(await readFile(path.join(synced, ".opencode", "skills", "release", "diagram.png"))).toEqual(PNG);
    expect(await readFile(path.join(synced, ".agents", "skills", "release", "diagram.png"))).toEqual(PNG);
  });

  it("5. migrate and init refuse malformed source JSON instead of proceeding", async () => {
    const root = await project();
    await mkdir(path.join(root, ".claude"), { recursive: true });
    await writeFile(path.join(root, ".claude", "settings.json"), '{"permissions":{"deny":["Bash(rm *)"],}}');
    const migrated = await capture(["migrate", root, "--from", "claude", "--target", "codex", "--backend", "ollama", "--yes"]);
    expect(migrated.code).toBe(1);
    expect(migrated.stdout + migrated.stderr).toMatch(/settings\.json/);
    expect(await pathExists(path.join(root, ".codex", "config.toml"))).toBe(false);

    const initialized = await capture(["init", root, "--yes", "--from", "claude", "--target", "codex"]);
    expect(initialized.code).toBe(1);
    expect(initialized.stdout + initialized.stderr).toMatch(/settings\.json/);

    const mcpRoot = await project();
    await writeFile(path.join(mcpRoot, ".mcp.json"), "{ broken");
    const mcpMigrated = await capture(["migrate", mcpRoot, "--from", "claude", "--target", "codex", "--backend", "ollama", "--yes"]);
    expect(mcpMigrated.code).toBe(1);
    expect(mcpMigrated.stdout + mcpMigrated.stderr).toMatch(/\.mcp\.json/);
  });

  it("6. migrate and sync merge existing Codex config.toml", async () => {
    const root = await project();
    await mkdir(path.join(root, ".codex"), { recursive: true });
    await writeFile(
      path.join(root, ".codex", "config.toml"),
      'approval_policy = "untrusted"\nmodel_reasoning_effort = "high"\n\n[mcp_servers.existing]\ncommand = "existing-mcp"\n',
    );
    expect((await capture(["migrate", root, "--from", "claude", "--target", "codex", "--backend", "ollama", "--yes"])).code).toBe(0);
    const toml = await readFile(path.join(root, ".codex", "config.toml"), "utf8");
    expect(toml).toContain('approval_policy = "untrusted"');
    expect(toml).toContain('model_reasoning_effort = "high"');
    expect(toml).toContain("existing-mcp");

    const synced = await project();
    await mkdir(path.join(synced, ".codex"), { recursive: true });
    await writeFile(
      path.join(synced, ".codex", "config.toml"),
      'approval_policy = "untrusted"\nmodel_reasoning_effort = "high"\n\n[mcp_servers.existing]\ncommand = "existing-mcp"\n',
    );
    expect((await capture(["init", synced, "--yes", "--from", "claude", "--target", "codex", "--backend", "ollama"])).code).toBe(0);
    expect((await capture(["sync", synced, "--yes"])).code).toBe(0);
    const syncedToml = await readFile(path.join(synced, ".codex", "config.toml"), "utf8");
    expect(syncedToml).toContain('model_reasoning_effort = "high"');
    expect(syncedToml).toContain("existing-mcp");
  });

  it("7. allow-only Claude permissions do not disable Codex approvals, and same-named MCP servers warn", async () => {
    const root = await project();
    await mkdir(path.join(root, ".claude"), { recursive: true });
    await writeFile(path.join(root, ".claude", "settings.json"), JSON.stringify({ permissions: { allow: ["Bash(npm test:*)"] } }));
    expect((await capture(["migrate", root, "--from", "claude", "--target", "codex", "--backend", "ollama", "--yes"])).code).toBe(0);
    const toml = await readFile(path.join(root, ".codex", "config.toml"), "utf8");
    expect(toml).not.toMatch(/approval_policy\s*=\s*"never"/);

    const conflict = await project();
    await writeFile(
      path.join(conflict, "opencode.json"),
      JSON.stringify({ mcp: { servers: { docs: { type: "local", command: ["user-docs"] } } } }),
    );
    await writeFile(path.join(conflict, ".mcp.json"), JSON.stringify({ mcpServers: { docs: { command: "claude-docs" } } }));
    const migrated = await capture(["migrate", conflict, "--from", "claude", "--target", "opencode", "--backend", "ollama", "--opencode-version", "v2", "--yes"]);
    expect(migrated.code).toBe(0);
    expect(migrated.stdout + migrated.stderr).toMatch(/docs/);
    const config = JSON.parse(await readFile(path.join(conflict, "opencode.json"), "utf8")) as {
      mcp?: { servers?: { docs?: { command?: string[] } } };
    };
    expect(config.mcp?.servers?.docs?.command).toEqual(["user-docs"]);
  });

  it("8. pull does not duplicate generated Permissions and Subagents sections", async () => {
    const root = await project();
    await mkdir(path.join(root, ".claude", "agents"), { recursive: true });
    await writeFile(path.join(root, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Bash(rm -rf:*)"] } }));
    await writeFile(path.join(root, ".claude", "agents", "reviewer.md"), "---\nname: reviewer\ndescription: Review\n---\n\nReview the diff.\n");
    expect((await capture(["init", root, "--yes", "--from", "claude", "--target", "opencode,codex", "--backend", "ollama"])).code).toBe(0);
    expect((await capture(["sync", root, "--yes"])).code).toBe(0);
    const agentsPath = path.join(root, "AGENTS.md");
    const before = await readFile(agentsPath, "utf8");
    await writeFile(agentsPath, before.replace("Project instructions", "Project instructions edited"));
    expect((await capture(["pull", root, "--yes"])).code).toBe(0);
    expect((await capture(["sync", root, "--yes"])).code).toBe(0);
    const after = await readFile(agentsPath, "utf8");
    expect(after.match(/^## Permissions$/gm)?.length ?? 0).toBe(1);
    expect(after.match(/^## Subagents$/gm)?.length ?? 0).toBe(1);
  });

  it("9. refused rollback leaves files unchanged, including rollback --all", async () => {
    const root = await project();
    await mkdir(path.join(root, ".claude", "agents"), { recursive: true });
    await writeFile(path.join(root, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Bash(rm -rf:*)"] } }));
    await writeFile(path.join(root, ".claude", "agents", "reviewer.md"), "---\nname: reviewer\ndescription: Review\n---\n\nReview the diff.\n");
    expect((await capture(["init", root, "--yes", "--from", "claude", "--target", "opencode,codex", "--backend", "ollama"])).code).toBe(0);
    expect((await capture(["sync", root, "--yes"])).code).toBe(0);
    const agentsPath = path.join(root, "AGENTS.md");
    await writeFile(agentsPath, (await readFile(agentsPath, "utf8")).replace("# Demo", "# Demo edited"));
    const snapshot = await snapshotTree(root);
    const refused = await capture(["rollback", "--path", root, "--all", "--yes", "--remove-manifest"]);
    expect(refused.code).toBe(1);
    expect(refused.stdout + refused.stderr).toMatch(/force|edited|drift/i);
    expect(await snapshotTree(root)).toEqual(snapshot);
    expect((await capture(["pull", root, "--yes"])).code).toBe(0);
    expect((await capture(["sync", root, "--yes"])).code).toBe(0);
    const rolled = await capture(["rollback", "--path", root, "--all", "--yes"]);
    expect(rolled.code, rolled.stderr || rolled.stdout).toBe(0);
  });

  it("10. migrate and sync refuse to overwrite manual edits without --force", async () => {
    const root = await project();
    expect((await capture(["migrate", root, "--from", "claude", "--target", "agents-md", "--backend", "ollama", "--yes"])).code).toBe(0);
    const agentsPath = path.join(root, "AGENTS.md");
    const edited = `${await readFile(agentsPath, "utf8")}\nManual note.\n`;
    await writeFile(agentsPath, edited);
    const again = await capture(["migrate", root, "--from", "claude", "--target", "agents-md", "--backend", "ollama", "--yes"]);
    expect(again.code).toBe(1);
    expect(again.stdout + again.stderr).toMatch(/edited|force/i);
    expect(await readFile(agentsPath, "utf8")).toBe(edited);
  });

  it("11. malformed existing opencode.json is not silently overwritten", async () => {
    const root = await project();
    await writeFile(path.join(root, "opencode.json"), "{ broken");
    const migrated = await capture(["migrate", root, "--from", "claude", "--target", "opencode", "--backend", "ollama", "--yes"]);
    expect(migrated.code).toBe(1);
    expect(migrated.stdout + migrated.stderr).toMatch(/opencode\.json/);
    expect(await readFile(path.join(root, "opencode.json"), "utf8")).toBe("{ broken");
  });

  it("12. migrating from Codex reports subagents and exec rules", async () => {
    const root = await mkTemp("rigswap-084-codex-source-");
    await writeFile(path.join(root, "AGENTS.md"), "# Codex project\n");
    await mkdir(path.join(root, ".codex", "agents"), { recursive: true });
    await mkdir(path.join(root, ".codex", "rules"), { recursive: true });
    await writeFile(path.join(root, ".codex", "config.toml"), 'sandbox_mode = "read-only"\napproval_policy = "on-request"\n');
    await writeFile(path.join(root, ".codex", "agents", "auditor.toml"), 'name = "auditor"\ndescription = "Audit"\ndeveloper_instructions = "Audit the diff."\n');
    await writeFile(
      path.join(root, ".codex", "rules", "default.rules"),
      'prefix_rule(\n    pattern = ["git", "push"],\n    decision = "forbidden",\n    justification = "no pushes",\n)\n',
    );
    const planned = await capture(["plan", root, "--from", "codex", "--target", "opencode,cursor", "--backend", "ollama"]);
    expect(planned.stdout + planned.stderr).toMatch(/auditor/);
    expect(planned.stdout + planned.stderr).toMatch(/git push|execpolicy|rules/i);
    expect((await capture(["migrate", root, "--from", "codex", "--target", "opencode,cursor", "--backend", "ollama", "--yes"])).code).toBe(0);
    expect(await pathExists(path.join(root, ".opencode", "agents", "auditor.md"))).toBe(true);
    const generated = `${await readFile(path.join(root, "AGENTS.md"), "utf8")}\n${await readOptional(path.join(root, "opencode.json"))}\n${await readOptional(path.join(root, ".opencode", "agents", "auditor.md"))}`;
    expect(generated).toMatch(/Audit the diff|auditor/);
    expect(generated).toMatch(/git push|forbidden|deny/i);
  });

  it("13. --scope all writes global deny rules to user-level configs", async () => {
    const home = await mkTemp("rigswap-084-home-");
    const root = await project();
    await mkdir(path.join(home, ".claude"), { recursive: true });
    await writeFile(path.join(home, ".claude", "CLAUDE.md"), "# Home\n");
    await writeFile(path.join(home, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Bash(rm -rf:*)"] } }));
    expect(
      (
        await capture([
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
        ])
      ).code,
    ).toBe(0);
    const globalCodex = await readOptional(path.join(home, ".codex", "config.toml"));
    const globalRules = await readOptional(path.join(home, ".codex", "rules", "rigswap.rules"));
    const globalAgents = await readOptional(path.join(home, ".codex", "AGENTS.md"));
    const globalOpenCode = await readOptional(path.join(home, ".config", "opencode", "opencode.json"));
    expect(`${globalCodex}\n${globalRules}\n${globalAgents}`).toMatch(/rm -rf|forbidden/);
    expect(globalOpenCode).toMatch(/rm -rf|deny/);
    const projectToml = await readOptional(path.join(root, ".codex", "config.toml"));
    expect(projectToml).not.toMatch(/\/tmp\/|\\\\/);
  });

  it("14. generated permission metadata is not flagged as leftover tool names", async () => {
    const root = await project();
    await mkdir(path.join(root, ".claude", "agents"), { recursive: true });
    await writeFile(
      path.join(root, ".claude", "settings.json"),
      JSON.stringify({ permissions: { deny: ["Bash(rm -rf:*)", "Read(./.env)", "WebFetch(domain:example.com)"] } }),
    );
    await writeFile(path.join(root, ".claude", "agents", "reviewer.md"), "---\nname: reviewer\ntools: Read, Grep\n---\n\nReview.\n");
    expect((await capture(["migrate", root, "--from", "claude", "--target", "codex", "--backend", "ollama", "--rewrite-tools", "--yes"])).code).toBe(0);
    const verified = await capture(["verify", root]);
    expect(verified.stdout + verified.stderr).not.toMatch(/AGENTS\.md:.*\b(Bash|Read|WebFetch|Grep)\b/);
  });

  it("15. rewrites stay grammatical in lists, backticks, and tool inventories", () => {
    expect(rewriteToolNames("- Use AskUserQuestion and TodoWrite.", "codex").text).toMatch(/Ask the user and update the task list/i);
    expect(rewriteToolNames("Use `AskUserQuestion` to ask before deleting.", "codex").text).not.toMatch(/`ask the user`/);
    expect(rewriteToolNames("The `TodoWrite` tool stores progress.", "codex").text).not.toMatch(/`update the task list`/);
    expect(rewriteToolNames("use codebase_search before editing.", "codex").text).toMatch(/search the codebase/i);
    expect(rewriteToolNames("Tools: Read, Grep", "codex").text).toMatch(/`Read`|Read/);
    expect(rewriteToolNames("Tools: Read, Grep", "codex").text).not.toMatch(/read the file, search file contents/);
  });

  it("16. plan and migrate mention machine-local deny rules", async () => {
    const root = await project();
    await mkdir(path.join(root, ".claude"), { recursive: true });
    await writeFile(path.join(root, ".claude", "settings.local.json"), JSON.stringify({ permissions: { deny: ["Bash(rm -rf:*)"] } }));
    const planned = await capture(["plan", root, "--from", "claude", "--target", "codex", "--backend", "ollama", "--json"]);
    expect(planned.stdout).toMatch(/settings\.local\.json/);
    const migrated = await capture(["migrate", root, "--from", "claude", "--target", "codex", "--backend", "ollama", "--yes"]);
    expect(migrated.stdout + migrated.stderr).toMatch(/settings\.local\.json/);
  });

  it("17. missing project directories fail with a clear error", async () => {
    const missing = path.join(os.tmpdir(), `rigswap-missing-${Date.now()}`);
    const result = await capture(["migrate", missing, "--yes"]);
    expect(result.code).toBe(1);
    expect(result.stdout + result.stderr).toMatch(/does not exist|not found/i);
    expect(result.stdout + result.stderr).not.toMatch(/symlink/);
  });

  it("18. plan and generated files name the actual source harness", async () => {
    const codexRoot = await mkTemp("rigswap-084-attr-codex-");
    await writeFile(path.join(codexRoot, "AGENTS.md"), "# Codex project\n");
    const planned = await capture(["plan", codexRoot, "--from", "codex", "--target", "cursor", "--backend", "ollama"]);
    expect(planned.stdout).not.toMatch(/CLAUDE\.md/);
    expect((await capture(["migrate", codexRoot, "--from", "codex", "--target", "cursor", "--backend", "ollama", "--yes"])).code).toBe(0);
    const rule = await readFile(path.join(codexRoot, ".cursor", "rules", "project.mdc"), "utf8");
    expect(rule).not.toMatch(/CLAUDE\.md/);

    const cursorRoot = await mkTemp("rigswap-084-attr-cursor-");
    await mkdir(path.join(cursorRoot, ".cursor", "rules"), { recursive: true });
    await writeFile(path.join(cursorRoot, ".cursor", "rules", "style.mdc"), "---\ndescription: Style\nalwaysApply: true\n---\n\nUse tabs.\n");
    const cursorPlan = await capture(["plan", cursorRoot, "--from", "cursor", "--target", "opencode", "--backend", "ollama"]);
    expect(cursorPlan.stdout).not.toMatch(/\.claude\//);
  });

  it("normalizes mixed OpenCode V1 keys into the detected version", async () => {
    const root = await project();
    await writeFile(
      path.join(root, "opencode.json"),
      JSON.stringify({
        theme: "tokyonight",
        mcp: { user_server: { type: "local", command: ["echo", "hello"] } },
        permission: { bash: { "curl *": "deny" } },
      }),
    );
    expect((await capture(["migrate", root, "--from", "claude", "--target", "opencode", "--backend", "ollama", "--opencode-version", "v2", "--yes"])).code).toBe(0);
    const config = JSON.parse(await readFile(path.join(root, "opencode.json"), "utf8")) as Record<string, unknown>;
    expect(config.theme).toBe("tokyonight");
    expect(config.permission).toBeUndefined();
    const mcp = config.mcp as { servers?: Record<string, unknown>; user_server?: unknown };
    expect(mcp.user_server).toBeUndefined();
    expect(mcp.servers?.user_server).toBeTruthy();
  });

  it("carries Cursor cli.json permissions and disabled MCP entries or reports them", async () => {
    const root = await mkTemp("rigswap-084-cursor-");
    await mkdir(path.join(root, ".cursor"), { recursive: true });
    await writeFile(path.join(root, "AGENTS.md"), "# Cursor project\n");
    await writeFile(
      path.join(root, ".cursor", "cli.json"),
      JSON.stringify({ permissions: { allow: ["Shell(git)"], deny: ["Shell(rm)", "Read(.env*)"] } }),
    );
    await writeFile(
      path.join(root, ".cursor", "mcp.json"),
      JSON.stringify({ mcpServers: { docs: { command: "docs-mcp", disabled: true } } }),
    );
    const planned = await capture(["plan", root, "--from", "cursor", "--target", "opencode,codex", "--backend", "ollama"]);
    expect(planned.stdout + planned.stderr).toMatch(/Shell\(rm\)|Read\(\.env|cli\.json|disabled|docs/i);
    expect((await capture(["migrate", root, "--from", "cursor", "--target", "opencode,codex", "--backend", "ollama", "--yes"])).code).toBe(0);
    const opencode = await readFile(path.join(root, "opencode.json"), "utf8");
    const agents = await readFile(path.join(root, "AGENTS.md"), "utf8");
    expect(`${opencode}\n${agents}\n${planned.stdout}`).toMatch(/rm|deny|disabled|docs/i);
  });

  it("reports version 0.9.0", async () => {
    expect(VERSION).toBe(await packageVersion());
  });
});

async function project(): Promise<string> {
  const root = await mkTemp("rigswap-084-");
  await writeFile(path.join(root, "CLAUDE.md"), "# Demo\n");
  return root;
}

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

async function readOptional(filePath: string): Promise<string> {
  try {
    return await readFile(filePath, "utf8");
  } catch {
    return "";
  }
}

async function snapshotTree(root: string): Promise<Record<string, string>> {
  const { readdir } = await import("node:fs/promises");
  const out: Record<string, string> = {};
  async function walk(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        out[path.relative(root, full)] = (await readFile(full)).toString("base64");
      }
    }
  }
  await walk(root);
  return out;
}
