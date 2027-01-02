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

  it("includes the enforcement summary in migrate --json, sync, and verify", async () => {
    const root = await project();
    await mkdir(path.join(root, ".claude"), { recursive: true });
    await writeFile(path.join(root, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Bash(curl https://*)"] } }));
    const migrated = await capture(["migrate", root, "--from", "claude", "--target", "codex", "--backend", "ollama", "--yes", "--json"]);
    const migratedJson = JSON.parse(migrated.stdout) as { enforcement?: Array<{ rule: string; status: string }> };
    expect(migratedJson.enforcement?.some((item) => item.rule === "Bash(curl https://*)" && item.status !== "ENFORCED")).toBe(true);

    expect((await capture(["init", root, "--yes", "--from", "claude", "--target", "codex", "--backend", "ollama"])).code).toBe(0);
    const synced = await capture(["sync", root, "--yes"]);
    expect(synced.stdout).toContain("Permission enforcement:");
    const syncedJson = await capture(["sync", root, "--yes", "--json"]);
    const syncPayload = JSON.parse(syncedJson.stdout) as { enforcement?: Array<{ rule: string }> };
    expect(syncPayload.enforcement?.some((item) => item.rule === "Bash(curl https://*)")).toBe(true);
    const strictSync = await capture(["sync", root, "--yes", "--strict"]);
    expect(strictSync.code).toBe(3);

    const verified = await capture(["verify", root]);
    expect(verified.stdout).toContain("Permission enforcement:");
    const verifiedJson = await capture(["verify", root, "--json"]);
    const verifyPayload = JSON.parse(verifiedJson.stdout) as { enforcement?: Array<{ rule: string; status: string }> };
    expect(verifyPayload.enforcement?.some((item) => item.rule === "Bash(curl https://*)")).toBe(true);
    const strictVerify = await capture(["verify", root, "--strict"]);
    expect(strictVerify.code).toBe(3);
  });

  it("classifies generated ENFORCED rules against many Claude deny patterns and commands", () => {
    const patterns = generatedDenyPatterns();
    const commands = generatedCommands();
    let enforced = 0;
    for (const pattern of patterns) {
      const rule = parsePermissionRule(`Bash(${pattern})`, "deny");
      for (const target of ["codex", "opencode"] as const) {
        const classified = classifyRule(rule, target);
        if (classified.status !== "ENFORCED") {
          expect(["PARTIAL", "UNENFORCED"]).toContain(classified.status);
          continue;
        }
        enforced += 1;
        for (const command of commands) {
          const claude = claudeBashMatches(rule.pattern, command);
          if (target === "codex") {
            const prefix = codexPrefixFor(rule);
            expect(prefix, pattern).toBeTruthy();
            const tokens = command.split(/\s+/).filter(Boolean);
            const blocked = Boolean(prefix && tokens.length >= prefix.length && prefix.every((token, index) => tokens[index] === token));
            expect(blocked, `${pattern} vs ${command}`).toBe(claude);
          } else {
            const mapped = mapOpenCodeRule(rule);
            const blocked = openCodeDecision([mapped], mapped.action, command) === "deny";
            expect(blocked, `${pattern} vs ${command}`).toBe(claude);
          }
        }
      }
    }
    expect(enforced).toBeGreaterThan(0);
  });

  it("9. writes Cursor CLI deny rules instead of guidance-only exact mappings", async () => {
    const root = await project();
    await mkdir(path.join(root, ".claude"), { recursive: true });
    await writeFile(path.join(root, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Bash(rm -rf*)"] } }));
    const planned = await capture(["plan", root, "--from", "claude", "--target", "cursor", "--backend", "ollama"]);
    expect(planned.stdout).toMatch(/\.cursor\/cli\.json/);
    expect(planned.stdout).not.toMatch(/\[EXACT\].*permission/i);
    expect((await capture(["migrate", root, "--from", "claude", "--target", "cursor", "--backend", "ollama", "--yes"])).code).toBe(0);
    const cli = JSON.parse(await readFile(path.join(root, ".cursor", "cli.json"), "utf8")) as { permissions?: { deny?: string[] } };
    expect(cli.permissions?.deny).toContain("Bash(rm -rf*)");
  });

  it("10. writes Claude absolute-path denies as a valid Codex filesystem profile", async () => {
    const root = await project();
    await mkdir(path.join(root, ".claude"), { recursive: true });
    await writeFile(path.join(root, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Read(//etc/shadow)"] } }));
    expect((await capture(["migrate", root, "--from", "claude", "--target", "codex", "--backend", "ollama", "--yes"])).code).toBe(0);
    const toml = await readFile(path.join(root, ".codex", "config.toml"), "utf8");
    expect(toml).toContain("/etc/shadow");
    expect(toml).not.toMatch(/:workspace_roots[\s\S]*\/\/etc\/shadow/);
  });

  it("11. --scope all registers a global Codex subagent under the home config", async () => {
    const home = await mkTemp("rigswap-085-scope-all-");
    const root = path.join(home, "project");
    await mkdir(path.join(root, ".claude"), { recursive: true });
    await mkdir(path.join(home, ".claude", "agents"), { recursive: true });
    await writeFile(path.join(root, "CLAUDE.md"), "# Project\n");
    await writeFile(path.join(home, ".claude", "CLAUDE.md"), "# Home\n");
    await writeFile(path.join(home, ".claude", "agents", "home-reviewer.md"), "---\nname: home-reviewer\n---\n\nReview globally.\n");
    expect((await capture(["migrate", root, "--from", "claude", "--scope", "all", "--home", home, "--target", "codex", "--backend", "ollama", "--yes"])).code).toBe(0);
    const projectToml = await readFile(path.join(root, ".codex", "config.toml"), "utf8");
    expect(projectToml).not.toMatch(/home-reviewer/);
    const globalToml = await readFile(path.join(home, ".codex", "config.toml"), "utf8");
    expect(globalToml).toContain("home-reviewer");
    expect(globalToml).toContain("agents/home-reviewer.toml");
    expect(await readFile(path.join(home, ".codex", "agents", "home-reviewer.toml"), "utf8")).toContain("home-reviewer");
  });

  it("12. importing Codex alternative prefixes does not become an OpenCode deny-all", async () => {
    const root = await mkTemp("rigswap-085-codex-alt-");
    await writeFile(path.join(root, "AGENTS.md"), "# Codex\n");
    await mkdir(path.join(root, ".codex", "rules"), { recursive: true });
    await writeFile(
      path.join(root, ".codex", "rules", "default.rules"),
      'prefix_rule(\n    pattern = ["git", ["push", "pull"]],\n    decision = "forbidden",\n)\n',
    );
    expect((await capture(["migrate", root, "--from", "codex", "--target", "opencode", "--opencode-version", "v2", "--backend", "ollama", "--yes"])).code).toBe(0);
    const config = JSON.parse(await readFile(path.join(root, "opencode.json"), "utf8")) as {
      permissions?: Array<{ action: string; resource: string; effect: string }>;
    };
    expect(config.permissions?.some((rule) => rule.resource === "*" && rule.effect === "deny" && rule.action === "*")).toBe(false);
    expect(openCodeDecision(config.permissions ?? [], "shell", "git push origin main")).toBe("deny");
    expect(openCodeDecision(config.permissions ?? [], "shell", "git pull origin main")).toBe("deny");
    expect(openCodeDecision(config.permissions ?? [], "shell", "git status")).not.toBe("deny");
  });

  it("13. rollback succeeds after a pulled and synced edit", async () => {
    const root = await project();
    expect((await capture(["init", root, "--yes", "--from", "claude", "--target", "agents-md", "--backend", "ollama"])).code).toBe(0);
    expect((await capture(["sync", root, "--yes"])).code).toBe(0);
    const agents = await readFile(path.join(root, "AGENTS.md"), "utf8");
    await writeFile(path.join(root, "AGENTS.md"), agents.replace("# Demo", "# Demo\n\nPulled note."));
    const pulled = await capture(["pull", root, "--yes"]);
    expect(pulled.code, pulled.stderr || pulled.stdout).toBe(0);
    expect((await capture(["sync", root, "--yes"])).code).toBe(0);
    const rolled = await capture(["rollback", "--path", root, "--yes"]);
    expect(rolled.code, rolled.stderr || rolled.stdout).toBe(0);
  });

  it("14. refuses invalid permission field types instead of splitting them into junk rules", async () => {
    const root = await project();
    await mkdir(path.join(root, ".claude"), { recursive: true });
    await writeFile(path.join(root, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: "Bash(rm -rf*)" } }));
    const migrated = await capture(["migrate", root, "--from", "claude", "--target", "codex", "--backend", "ollama", "--yes"]);
    expect(migrated.code).toBe(1);
    expect(migrated.stdout + migrated.stderr).toMatch(/permissions\.deny must be an array/i);
  });

  it("17. refuses to ignore an existing opencode.jsonc", async () => {
    const root = await project();
    await writeFile(path.join(root, "opencode.jsonc"), '{\n  // keep me\n  "theme": "tokyonight"\n}\n');
    const migrated = await capture(["migrate", root, "--from", "claude", "--target", "opencode", "--backend", "ollama", "--yes"]);
    expect(migrated.code).toBe(1);
    expect(migrated.stdout + migrated.stderr).toMatch(/opencode\.jsonc/);
  });

  it("18. watch --once exits non-zero when sync refuses, and empty projects fail clearly", async () => {
    const empty = await mkTemp("rigswap-085-empty-");
    const emptyMigrate = await capture(["migrate", empty, "--yes"]);
    expect(emptyMigrate.code).toBe(1);
    expect(emptyMigrate.stdout + emptyMigrate.stderr).toMatch(/no source rig/i);

    const root = await project();
    expect((await capture(["init", root, "--yes", "--from", "claude", "--target", "opencode", "--backend", "ollama"])).code).toBe(0);
    expect((await capture(["sync", root, "--yes"])).code).toBe(0);
    await writeFile(path.join(root, "opencode.json"), `${await readFile(path.join(root, "opencode.json"), "utf8")}\n`);
    await writeFile(path.join(root, "opencode.json"), (await readFile(path.join(root, "opencode.json"), "utf8")).replace("local-coder", "edited-model"));
    await writeFile(path.join(root, "rigswap.yaml"), `${await readFile(path.join(root, "rigswap.yaml"), "utf8")}\n# touch\n`);
    const watched = await capture(["watch", root, "--once"]);
    expect(watched.code, watched.stderr || watched.stdout).not.toBe(0);
  });

  it("keeps user-owned OpenCode MCP servers and deny rules across sync", async () => {
    const root = await project();
    await writeFile(path.join(root, ".mcp.json"), JSON.stringify({ mcpServers: { docs: { command: "docs-v1" } } }));
    await mkdir(path.join(root, ".claude"), { recursive: true });
    await writeFile(path.join(root, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Bash(rm -rf*)"] } }));
    expect((await capture(["init", root, "--yes", "--from", "claude", "--target", "opencode", "--backend", "ollama"])).code).toBe(0);
    expect((await capture(["sync", root, "--yes"])).code).toBe(0);
    const current = JSON.parse(await readFile(path.join(root, "opencode.json"), "utf8")) as {
      mcp?: { servers?: Record<string, unknown> };
      permissions?: Array<{ resource: string; effect: string }>;
    };
    current.mcp = current.mcp ?? {};
    current.mcp.servers = { ...(current.mcp.servers ?? {}), user_server: { type: "local", command: ["user-mcp"] } };
    current.permissions = [...(current.permissions ?? []), { action: "shell", resource: "curl *", effect: "deny" }];
    await writeFile(path.join(root, "opencode.json"), `${JSON.stringify(current, null, 2)}\n`);
    const yaml = await readFile(path.join(root, "rigswap.yaml"), "utf8");
    await writeFile(path.join(root, "rigswap.yaml"), yaml.replace("docs-v1", "docs-v2"));
    expect((await capture(["sync", root, "--yes", "--force"])).code).toBe(0);
    const next = JSON.parse(await readFile(path.join(root, "opencode.json"), "utf8")) as {
      mcp?: { servers?: Record<string, unknown> };
      permissions?: Array<{ resource: string; effect: string }>;
    };
    expect(next.mcp?.servers?.user_server).toBeTruthy();
    expect(next.mcp?.servers?.docs).toBeTruthy();
    expect(next.permissions?.some((rule) => rule.resource === "curl *" && rule.effect === "deny")).toBe(true);
  });

  it("1b. Codex profile merge keeps nested user filesystem denies and the profile description", async () => {
    const root = await project();
    await mkdir(path.join(root, ".codex"), { recursive: true });
    await writeFile(
      path.join(root, ".codex", "config.toml"),
      [
        'default_permissions = "mine"',
        "",
        "[permissions.mine]",
        'description = "User profile"',
        "",
        "[permissions.mine.filesystem]",
        '":root" = "read"',
        '"/etc/shadow" = "deny"',
        "",
        '[permissions.mine.filesystem.":workspace_roots"]',
        '"." = "write"',
        '"secrets/**" = "deny"',
        "",
      ].join("\n"),
    );
    await mkdir(path.join(root, ".claude"), { recursive: true });
    await writeFile(path.join(root, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Read(./.env)"] } }));
    expect((await capture(["migrate", root, "--from", "claude", "--target", "codex", "--backend", "ollama", "--yes"])).code).toBe(0);
    const toml = await readFile(path.join(root, ".codex", "config.toml"), "utf8");
    expect(toml).toContain("secrets/**");
    expect(toml).toContain("/etc/shadow");
    expect(toml).toContain(".env");
    expect(toml).toContain("User profile");
    expect(toml).not.toContain("Migrated project permissions");
  });

  it("2b. OpenCode path denies use worktree-relative paths and classify home paths honestly", async () => {
    const root = await project();
    await mkdir(path.join(root, ".claude", "agents"), { recursive: true });
    await writeFile(
      path.join(root, ".claude", "settings.json"),
      JSON.stringify({ permissions: { deny: ["Read(./.env)", "Read(./src/**)", "Read(./secrets/**)", "Read(~/.ssh/**)"] } }),
    );
    await writeFile(path.join(root, ".claude", "agents", "reviewer.md"), "---\nname: reviewer\ntools: Read\n---\n\nReview.\n");
    const planned = await capture(["plan", root, "--from", "claude", "--target", "opencode", "--opencode-version", "v2", "--backend", "ollama", "--json"]);
    const planJson = JSON.parse(planned.stdout) as { plan?: { enforcement?: Array<{ rule: string; status: string }> } };
    expect(planJson.plan?.enforcement?.find((item) => item.rule === "Read(./.env)")?.status).toBe("ENFORCED");
    expect(planJson.plan?.enforcement?.find((item) => item.rule === "Read(~/.ssh/**)")?.status).not.toBe("ENFORCED");
    const strict = await capture(["plan", root, "--from", "claude", "--target", "opencode", "--opencode-version", "v2", "--backend", "ollama", "--strict"]);
    expect(strict.code).toBe(3);
    expect((await capture(["migrate", root, "--from", "claude", "--target", "opencode", "--opencode-version", "v2", "--backend", "ollama", "--yes"])).code).toBe(0);
    const config = JSON.parse(await readFile(path.join(root, "opencode.json"), "utf8")) as {
      permissions?: Array<{ action: string; resource: string; effect: string }>;
    };
    expect(config.permissions?.some((rule) => rule.resource === ".env" && rule.effect === "deny")).toBe(true);
    expect(config.permissions?.some((rule) => rule.resource === "./.env")).toBe(false);
    expect(config.permissions?.some((rule) => rule.resource === "src/**" && rule.effect === "deny")).toBe(true);
    expect(config.permissions?.some((rule) => rule.resource === "secrets/**" && rule.effect === "deny")).toBe(true);
    const agent = await readFile(path.join(root, ".opencode", "agents", "reviewer.md"), "utf8");
    expect(agent).toContain(".env");
    expect(agent).not.toContain("./.env");
    expect(openCodeDecision(config.permissions ?? [], "read", ".env")).toBe("deny");
    expect(classifyRule(parsePermissionRule("Read(./.env)", "deny"), "opencode").status).toBe("ENFORCED");
    expect(classifyRule(parsePermissionRule("Read(~/.ssh/**)", "deny"), "opencode").status).not.toBe("ENFORCED");
  });

  it("3b. user-level Codex sandbox_mode downgrades filesystem denies and is reported", async () => {
    const home = await mkTemp("rigswap-085-home-sandbox-");
    const root = path.join(home, "project");
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, "CLAUDE.md"), "# Demo\n");
    await mkdir(path.join(root, ".claude"), { recursive: true });
    await writeFile(path.join(root, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Read(./.env)"] } }));
    await mkdir(path.join(home, ".codex"), { recursive: true });
    await writeFile(path.join(home, ".codex", "config.toml"), 'sandbox_mode = "danger-full-access"\n');
    const planned = await capture(["plan", root, "--from", "claude", "--target", "codex", "--home", home, "--backend", "ollama"]);
    expect(planned.stdout + planned.stderr).toMatch(/sandbox_mode/);
    expect(planned.stdout + planned.stderr).toMatch(/\.codex\/config\.toml|config\.toml/);
    expect(planned.stdout).toMatch(/PARTIAL/);
    const strict = await capture(["migrate", root, "--from", "claude", "--target", "codex", "--home", home, "--backend", "ollama", "--yes", "--strict"]);
    expect(strict.code).toBe(3);
    expect(await readFile(path.join(home, ".codex", "config.toml"), "utf8")).toContain("danger-full-access");
  });

  it("4b. verify after migrate without rigswap.yaml reports the same enforcement summary", async () => {
    const root = await project();
    await mkdir(path.join(root, ".claude"), { recursive: true });
    await writeFile(path.join(root, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Bash(git push --force*)"] } }));
    const migrated = await capture(["migrate", root, "--from", "claude", "--target", "codex", "--backend", "ollama", "--yes"]);
    expect(migrated.stdout).toMatch(/PARTIAL|UNENFORCED/);
    const verified = await capture(["verify", root]);
    expect(verified.stdout).toContain("Permission enforcement:");
    expect(verified.stdout).not.toContain("no permission rules");
    expect(verified.stdout).toContain("Bash(git push --force*)");
    const verifiedJson = await capture(["verify", root, "--json"]);
    const payload = JSON.parse(verifiedJson.stdout) as { enforcement?: Array<{ rule: string }> };
    expect(payload.enforcement?.some((item) => item.rule === "Bash(git push --force*)")).toBe(true);
    const strict = await capture(["verify", root, "--strict"]);
    expect(strict.code).toBe(3);
  });

  it("5b. backticked tool-name rewrites stay grammatical", () => {
    expect(rewriteToolNames("Use `AskUserQuestion` to ask before deleting.", "codex").text).toBe("Ask the user before deleting.");
    expect(rewriteToolNames("The `TodoWrite` tool stores progress.", "codex").text).toMatch(/task list/i);
    expect(rewriteToolNames("The `TodoWrite` tool stores progress.", "codex").text).not.toMatch(/update the task list tool/);
  });

  it("6b. Cursor-to-Codex plan attributes MCP config to .cursor/mcp.json", async () => {
    const root = await mkTemp("rigswap-085-cursor-mcp-");
    await mkdir(path.join(root, ".cursor"), { recursive: true });
    await writeFile(path.join(root, "AGENTS.md"), "# Cursor\n");
    await writeFile(path.join(root, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { docs: { command: "docs-mcp" } } }));
    const planned = await capture(["plan", root, "--from", "cursor", "--target", "codex", "--backend", "ollama"]);
    expect(planned.stdout).toContain(".cursor/mcp.json");
    expect(planned.stdout).not.toMatch(/\[EXACT\] \.mcp\.json -> \.codex\/config\.toml/);
  });

  it("7b. reports a migrated OpenCode allow dropped by an existing V1 deny of the same pattern", async () => {
    const root = await project();
    await writeFile(path.join(root, "opencode.json"), JSON.stringify({ permission: { bash: { "curl *": "deny" } } }));
    await mkdir(path.join(root, ".claude"), { recursive: true });
    await writeFile(path.join(root, ".claude", "settings.json"), JSON.stringify({ permissions: { allow: ["Bash(curl *)"] } }));
    const migrated = await capture(["migrate", root, "--from", "claude", "--target", "opencode", "--opencode-version", "v1", "--backend", "ollama", "--yes"]);
    expect(migrated.code, migrated.stderr || migrated.stdout).toBe(0);
    expect(migrated.stdout + migrated.stderr).toMatch(/curl \*/);
    expect(migrated.stdout + migrated.stderr).toMatch(/allow|dropped|kept existing deny/i);
    const config = JSON.parse(await readFile(path.join(root, "opencode.json"), "utf8")) as {
      permission?: { bash?: Record<string, string> | string };
    };
    const bash = config.permission?.bash;
    expect(typeof bash === "object" ? bash["curl *"] : bash).toBe("deny");
  });

  it("reports the package.json version", async () => {
    expect(VERSION).toBe(await packageVersion());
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

function generatedDenyPatterns(): string[] {
  const stems = ["git push", "git push --force", "rm", "rm -rf", "curl", "npm publish", "ls"];
  const suffixes = ["", " *", ":*", "*", " --force", " origin"];
  const patterns = new Set<string>();
  for (const stem of stems) {
    for (const suffix of suffixes) {
      patterns.add(`${stem}${suffix}`.trim());
    }
  }
  patterns.add("curl https://*");
  patterns.add("git * --force");
  return [...patterns];
}

function generatedCommands(): string[] {
  return [
    "git push",
    "git push origin main",
    "git push --force",
    "git push --force origin main",
    "git push --force-with-lease origin main",
    "git pull origin main",
    "git status",
    "rm",
    "rm file",
    "rm -rf",
    "rm -rf build",
    "rm -rfx",
    "rmdir",
    "curl",
    "curl https://example.com",
    "curl http://example.com",
    "npm publish",
    "npm publish --access public",
    "ls",
    "ls -la",
    "lsof",
    "unrelated",
  ];
}

void parseCodexPrefixRules;
