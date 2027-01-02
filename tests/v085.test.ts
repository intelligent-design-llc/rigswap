import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { parseCodexPrefixRules } from "../src/codex-rules.js";
import {
  claudeBashMatches,
  classifyRule,
  codexPrefixFor,
  codexRulesBlock,
  mapOpenCodeRule,
  openCodeDecision,
  parsePermissionRule,
} from "../src/permissions/enforce.js";
import { VERSION } from "../src/version.js";
import { cleanupDir } from "./helpers.js";

const dirs: string[] = [];

afterEach(async () => {
  process.exitCode = 0;
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await cleanupDir(dir);
  }
});

describe("v0.8.5 permission enforcement", () => {
  const patterns = [
    "git push --force:*",
    "git push --force *",
    "git push --force*",
    "rm -rf:*",
    "rm -rf*",
    "rm*",
    "curl https://*",
    "npm publish",
    "ls *",
    "ls*",
  ];
  const commands = [
    "git push --force",
    "git push --force origin main",
    "git push --force-with-lease origin main",
    "git push origin main --force",
    "rm -rf build",
    "rm file",
    "rmdir",
    "curl https://example.com",
    "npm publish",
    "ls",
    "ls -la",
    "lsof",
  ];

  it("classifies ENFORCED rules so target matchers block exactly the Claude matches", () => {
    for (const pattern of patterns) {
      const rule = parsePermissionRule(`Bash(${pattern})`, "deny");
      for (const target of ["codex", "opencode"] as const) {
        const classified = classifyRule(rule, target);
        if (classified.status !== "ENFORCED") {
          expect(classified.status === "PARTIAL" || classified.status === "UNENFORCED").toBe(true);
          continue;
        }
        for (const command of commands) {
          const claude = claudeBashMatches(rule.pattern, command);
          if (target === "codex") {
            const prefix = codexPrefixFor(rule);
            expect(prefix).toBeTruthy();
            const blocked = Boolean(prefix && command.split(/\s+/).length >= prefix.length && prefix.every((token, index) => command.split(/\s+/)[index] === token));
            expect(blocked, `${pattern} vs ${command}`).toBe(claude);
          } else {
            const mapped = mapOpenCodeRule(rule);
            const blocked = openCodeDecision([mapped], mapped.action, command) === "deny";
            expect(blocked, `${pattern} vs ${command}`).toBe(claude);
          }
        }
      }
    }
  });

  it("1. keeps existing OpenCode V1 deny rules", async () => {
    const root = await project();
    await writeFile(path.join(root, "opencode.json"), JSON.stringify({ permission: { bash: { "curl *": "deny" }, webfetch: "ask" } }));
    await mkdir(path.join(root, ".claude"), { recursive: true });
    await writeFile(path.join(root, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Bash(rm -rf*)"] } }));
    expect((await capture(["migrate", root, "--from", "claude", "--target", "opencode", "--opencode-version", "v2", "--backend", "ollama", "--yes"])).code).toBe(0);
    const config = JSON.parse(await readFile(path.join(root, "opencode.json"), "utf8")) as { permissions?: Array<{ resource: string; effect: string }> };
    expect(config.permissions?.some((rule) => rule.resource === "curl *" && rule.effect === "deny")).toBe(true);
  });

  it("2. refused overwrite does not leave a backup without a manifest", async () => {
    const root = await project();
    expect((await capture(["migrate", root, "--from", "claude", "--target", "agents-md", "--backend", "ollama", "--yes"])).code).toBe(0);
    await writeFile(path.join(root, "AGENTS.md"), `${await readFile(path.join(root, "AGENTS.md"), "utf8")}\nedit\n`);
    await writeFile(path.join(root, "CLAUDE.md"), "# Changed\n");
    const refused = await capture(["migrate", root, "--from", "claude", "--target", "agents-md", "--backend", "ollama", "--yes"]);
    expect(refused.code).toBe(1);
    const rolled = await capture(["rollback", "--path", root, "--all", "--yes", "--force"]);
    expect(rolled.code, rolled.stderr || rolled.stdout).toBe(0);
  });

  it("3. merges migrated filesystem denies into an existing Codex profile and drops conflicting sandbox_mode", async () => {
    const root = await project();
    await mkdir(path.join(root, ".codex"), { recursive: true });
    await writeFile(path.join(root, ".codex", "config.toml"), 'default_permissions = "mine"\nsandbox_mode = "workspace-write"\n\n[permissions.mine.filesystem.":workspace_roots"]\n"." = "write"\n');
    await mkdir(path.join(root, ".claude"), { recursive: true });
    await writeFile(path.join(root, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Read(./.env)"] } }));
    const migrated = await capture(["migrate", root, "--from", "claude", "--target", "codex", "--backend", "ollama", "--yes"]);
    expect(migrated.code, migrated.stderr || migrated.stdout).toBe(0);
    const toml = await readFile(path.join(root, ".codex", "config.toml"), "utf8");
    expect(toml).toContain('default_permissions = "mine"');
    expect(toml).toContain(".env");
    expect(toml).not.toContain("sandbox_mode");
  });

  it("4. --global writes Codex deny rules", async () => {
    const home = await mkTemp("rigswap-085-home-");
    await mkdir(path.join(home, ".claude"), { recursive: true });
    await writeFile(path.join(home, ".claude", "CLAUDE.md"), "# Home\n");
    await writeFile(path.join(home, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Bash(rm -rf*)", "Read(~/.ssh/**)"] } }));
    expect((await capture(["migrate", ".", "--from", "claude", "--global", "--target", "opencode,codex", "--home", home, "--backend", "ollama", "--yes"])).code).toBe(0);
    const rules = await readFile(path.join(home, ".codex", "rules", "rigswap.rules"), "utf8");
    expect(rules).toContain("rm");
    expect(codexRulesBlock(rules, "rm -rf build")).toBe(true);
  });

  it("5. keeps a disabled Cursor MCP server disabled in Codex", async () => {
    const root = await mkTemp("rigswap-085-cursor-");
    await mkdir(path.join(root, ".cursor", "rules"), { recursive: true });
    await writeFile(path.join(root, ".cursor", "rules", "main.mdc"), "---\ndescription: Main\nalwaysApply: true\n---\n\nNotes.\n");
    await writeFile(path.join(root, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { disabledOne: { command: "disabled-mcp", disabled: true } } }));
    expect((await capture(["migrate", root, "--from", "cursor", "--target", "opencode,codex", "--backend", "ollama", "--yes"])).code).toBe(0);
    const toml = await readFile(path.join(root, ".codex", "config.toml"), "utf8");
    expect(toml).toMatch(/enabled\s*=\s*false/);
  });

  it("6. existing OpenCode denies still win after migrated allows", async () => {
    const root = await project();
    await writeFile(path.join(root, "opencode.json"), JSON.stringify({ permissions: [{ action: "shell", resource: "curl *", effect: "deny" }] }));
    await mkdir(path.join(root, ".claude"), { recursive: true });
    await writeFile(path.join(root, ".claude", "settings.json"), JSON.stringify({ permissions: { allow: ["Bash(curl *)"] } }));
    expect((await capture(["migrate", root, "--from", "claude", "--target", "opencode", "--opencode-version", "v2", "--backend", "ollama", "--yes"])).code).toBe(0);
    const config = JSON.parse(await readFile(path.join(root, "opencode.json"), "utf8")) as { permissions: Array<{ action: string; resource: string; effect: "allow" | "ask" | "deny" }> };
    expect(openCodeDecision(config.permissions, "shell", "curl https://example.com")).toBe("deny");
  });

  it("7. sync updates previously generated MCP servers and deny rules", async () => {
    const root = await project();
    await writeFile(path.join(root, ".mcp.json"), JSON.stringify({ mcpServers: { docs: { command: "docs-v1" } } }));
    await mkdir(path.join(root, ".claude"), { recursive: true });
    await writeFile(path.join(root, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Bash(rm -rf*)", "Read(./.env)"] } }));
    expect((await capture(["init", root, "--yes", "--from", "claude", "--target", "opencode,codex", "--backend", "ollama"])).code).toBe(0);
    expect((await capture(["sync", root, "--yes"])).code).toBe(0);
    const yaml = await readFile(path.join(root, "rigswap.yaml"), "utf8");
    await writeFile(path.join(root, "rigswap.yaml"), yaml.replace("docs-v1", "docs-v2").replace("Bash(rm -rf*)", "Bash(git reset --hard*)"));
    expect((await capture(["sync", root, "--yes"])).code).toBe(0);
    const opencode = await readFile(path.join(root, "opencode.json"), "utf8");
    const toml = await readFile(path.join(root, ".codex", "config.toml"), "utf8");
    expect(opencode).toContain("docs-v2");
    expect(opencode).not.toContain("docs-v1");
    expect(toml).toContain("docs-v2");
    expect(opencode).toContain("git reset --hard");
    expect(opencode).not.toContain("rm -rf");
    const drift = await capture(["drift", root]);
    expect(drift.code).toBe(0);
  });

  it("8. attached Codex wildcards are reported as partial or unenforced", async () => {
    const root = await project();
    await mkdir(path.join(root, ".claude"), { recursive: true });
    await writeFile(path.join(root, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Bash(curl https://*)"] } }));
    const planned = await capture(["plan", root, "--from", "claude", "--target", "codex", "--backend", "ollama"]);
    expect(planned.stdout).toMatch(/PARTIAL|UNENFORCED/);
    expect(planned.stdout).toContain("Bash(curl https://*)");
  });

  it("prints an enforcement summary and exits 3 under --strict when a deny is not enforced", async () => {
    const root = await project();
    await mkdir(path.join(root, ".claude"), { recursive: true });
    await writeFile(path.join(root, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Bash(curl https://*)"] } }));
    const migrated = await capture(["migrate", root, "--from", "claude", "--target", "codex", "--backend", "ollama", "--yes", "--strict"]);
    expect(migrated.stdout).toContain("Permission enforcement:");
    expect(migrated.code).toBe(3);
  });

  it("reports version 0.8.5", () => {
    expect(VERSION).toBe("0.8.5");
  });
});

async function project(): Promise<string> {
  const root = await mkTemp("rigswap-085-");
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

void parseCodexPrefixRules;
