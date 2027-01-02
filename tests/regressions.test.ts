import { execFile } from "node:child_process";
import { rmSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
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
import { copyFixture, packageVersion, runNpm } from "./helpers.js";

const execFileAsync = promisify(execFile);
const dirs: string[] = [];
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

afterEach(async () => {
  process.exitCode = 0;
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (!dir) continue;
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
      if (code !== "EBUSY" && code !== "EPERM") {
        throw error;
      }
    }
  }
});

async function planned(root: string) {
  const scan = await scanProject(root, "repo");
  return planMigration(scan, { preset: "portable-all", backend: "llama-swap", opencodeVersion: "v2" });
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

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd });
  return stdout;
}

describe("P0 install packaging", () => {
  it("builds dist/cli.js from prepare/prepublishOnly and packs an executable shebang binary", async () => {
    const pkg = JSON.parse(await readFile(path.join(repoRoot, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
      bin: Record<string, string>;
      version: string;
    };
    expect(pkg.version).toBe(await packageVersion());
    expect(pkg.bin.rigswap).toBe("./dist/cli.js");
    expect(pkg.scripts.prepare).toMatch(/build/);
    expect(pkg.scripts.prepublishOnly).toMatch(/build/);

    await runNpm(["run", "build"], { cwd: repoRoot });
    const cliPath = path.join(repoRoot, "dist", "cli.js");
    const cliStat = await stat(cliPath);
    if (process.platform !== "win32") {
      expect(cliStat.mode & 0o111).not.toBe(0);
    }
    const cliHead = (await readFile(cliPath, "utf8")).split(/\r?\n/)[0];
    expect(cliHead).toBe("#!/usr/bin/env node");

    const packDir = await mkTemp("rigswap-pack-");
    dirs.push(packDir);
    const packed = await runNpm(["pack", "--pack-destination", packDir], { cwd: repoRoot });
    const tarball = packed.stdout.trim().split(/\r?\n/).at(-1);
    expect(tarball).toBeTruthy();
    const listing = await execFileAsync("tar", ["-tvf", path.join(packDir, tarball ?? "")]);
    const cliLine = listing.stdout.split("\n").find((line) => line.includes("package/dist/cli.js"));
    expect(cliLine).toBeTruthy();
    if (process.platform !== "win32") {
      expect(cliLine).toMatch(/^-rwx/);
    }
  });

  it("builds dist/cli.js automatically when installing from a git checkout", async () => {
    const checkout = await mkTemp("rigswap-git-");
    dirs.push(checkout);
    await execFileAsync("git", ["clone", "--local", repoRoot, checkout]);
    await execFileAsync("git", ["-C", checkout, "checkout", "--detach", "HEAD"]);
    const installDir = await mkTemp("rigswap-git-install-");
    dirs.push(installDir);
    await writeFile(path.join(installDir, "package.json"), `${JSON.stringify({ name: "install-probe", private: true }, null, 2)}\n`);
    await runNpm(["install", `git+${pathToFileURL(checkout).href}`], { cwd: installDir, timeout: 120_000 });
    const installedCli = path.join(installDir, "node_modules", "rigswap", "dist", "cli.js");
    const installedStat = await stat(installedCli);
    expect(installedStat.isFile()).toBe(true);
    expect((await readFile(installedCli, "utf8")).startsWith("#!/usr/bin/env node")).toBe(true);
  }, 120_000);
});

describe("P0 OpenCode permission order", () => {
  it("emits allow then ask then deny so last-match-wins keeps deny rules", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    await writeFile(
      path.join(root, ".claude", "settings.json"),
      `${JSON.stringify(
        {
          permissions: {
            allow: ["Read(*)", "Bash(npm test *)"],
            ask: ["Bash(git push *)"],
            deny: ["Read(.env*)"],
          },
        },
        null,
        2,
      )}\n`,
    );
    const plan = await planned(root);
    const opencode = plan.files.find((file) => file.path === "opencode.json")?.content ?? "";
    const parsed = JSON.parse(opencode) as {
      permissions: Array<{ action: string; resource: string; effect: string }>;
    };
    const effects = parsed.permissions.map((rule) => rule.effect);
    expect(effects.indexOf("allow")).toBeGreaterThanOrEqual(0);
    expect(effects.lastIndexOf("allow")).toBeLessThan(effects.indexOf("ask"));
    expect(effects.lastIndexOf("ask")).toBeLessThan(effects.indexOf("deny"));

    const allowAt = opencode.indexOf('"effect": "allow"');
    const askAt = opencode.indexOf('"effect": "ask"');
    const denyAt = opencode.indexOf('"effect": "deny"');
    expect(allowAt).toBeGreaterThanOrEqual(0);
    expect(allowAt).toBeLessThan(askAt);
    expect(askAt).toBeLessThan(denyAt);

    const wildcardAllow = parsed.permissions.findIndex(
      (rule) => rule.effect === "allow" && (rule.resource === "*" || rule.action === "*"),
    );
    const specificDeny = parsed.permissions.findIndex(
      (rule) => rule.effect === "deny" && rule.resource.includes(".env"),
    );
    expect(wildcardAllow).toBeGreaterThanOrEqual(0);
    expect(specificDeny).toBeGreaterThan(wildcardAllow);
  });
});

describe("P0 Codex Bearer auth", () => {
  it("maps Authorization Bearer ${VAR} to bearer_token_env_var and keeps other headers", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    await writeFile(
      path.join(root, ".mcp.json"),
      `${JSON.stringify(
        {
          mcpServers: {
            docs: {
              type: "http",
              url: "https://mcp.example.com/mcp",
              headers: {
                authorization: "Bearer ${DOCS_TOKEN}",
                "X-Request-Id": "static-id",
                "X-Api-Key": "${DOCS_API_KEY}",
              },
            },
          },
        },
        null,
        2,
      )}\n`,
    );
    const plan = await planned(root);
    const toml = plan.files.find((file) => file.path === ".codex/config.toml")?.content ?? "";
    expect(toml).toContain('bearer_token_env_var = "DOCS_TOKEN"');
    expect(toml).not.toMatch(/env_http_headers[\s\S]*Authorization\s*=\s*"DOCS_TOKEN"/);
    expect(toml).toContain('X-Request-Id = "static-id"');
    expect(toml).toContain('X-Api-Key = "DOCS_API_KEY"');
  });
});

describe("v0.1.2 rollback --yes cleanup", () => {
  it("accepts --yes/-y and leaves git status empty after migrate --yes", async () => {
    const help = await capture(["rollback", "--help"]);
    expect(help.stdout).toMatch(/--yes/);
    expect(help.stdout).toMatch(/-y/);

    const root = await mkTemp("rigswap-rollback-clean-");
    dirs.push(root);
    await writeFile(path.join(root, "CLAUDE.md"), "# Demo app\n\nKeep the tree portable.\n");
    await git(root, ["init"]);
    await git(root, ["config", "user.email", "rigswap@example.com"]);
    await git(root, ["config", "user.name", "rigswap"]);
    await git(root, ["add", "-A"]);
    await git(root, ["commit", "-m", "init"]);
    expect((await git(root, ["status", "--short"])).trim()).toBe("");

    const migrated = await capture(["migrate", root, "--yes"]);
    expect(migrated.code).toBe(0);

    const rolled = await capture(["rollback", "--path", root, "--yes"]);
    expect(rolled.code).toBe(0);
    expect(rolled.stderr).not.toMatch(/unknown option/i);
    expect((await git(root, ["status", "--short"])).trim()).toBe("");
    await expect(stat(path.join(root, ".rigswap"))).rejects.toThrow();

    const migratedAgain = await capture(["migrate", root, "--yes"]);
    expect(migratedAgain.code).toBe(0);
    const rolledShort = await capture(["rollback", "--path", root, "-y"]);
    expect(rolledShort.code).toBe(0);
    expect((await git(root, ["status", "--short"])).trim()).toBe("");
    await expect(stat(path.join(root, ".rigswap"))).rejects.toThrow();
  });
});

describe("P1 rollback cleanup", () => {
  it("restores gitignore, prunes empty generated dirs, and leaves git status clean", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    await writeFile(path.join(root, ".gitignore"), "node_modules/\n.rigswap/\n");
    await git(root, ["init"]);
    await git(root, ["config", "user.email", "rigswap@example.com"]);
    await git(root, ["config", "user.name", "rigswap"]);
    await git(root, ["add", "-A"]);
    await git(root, ["commit", "-m", "fixture"]);

    const originalIgnore = await readFile(path.join(root, ".gitignore"), "utf8");
    const migrated = await migratePlan(await planned(root), { dryRun: false });
    expect(migrated.backupId).toBeTruthy();
    expect(await readFile(path.join(root, ".gitignore"), "utf8")).toContain("AGENTS.local.md");

    await rollbackMigration(root, migrated.backupId);
    expect(await readFile(path.join(root, ".gitignore"), "utf8")).toBe(originalIgnore);
    await expect(stat(path.join(root, ".opencode"))).rejects.toThrow();
    await expect(stat(path.join(root, ".codex"))).rejects.toThrow();
    expect((await git(root, ["status", "--porcelain"])).trim()).toBe("");
  });
});

describe("P1 skill asset permissions", () => {
  it("preserves executable bits when copying skill helper scripts", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    const script = path.join(root, ".claude", "skills", "release", "scripts", "notes.sh");
    await chmod(script, 0o755);
    await migratePlan(await planned(root), { dryRun: false });
    const copied = await stat(path.join(root, ".opencode", "skills", "release", "scripts", "notes.sh"));
    if (process.platform !== "win32") {
      expect(copied.mode & 0o777).toBe(0o755);
    } else {
      expect(copied.isFile()).toBe(true);
    }
  });
});

describe("P1 duplicate secret findings", () => {
  it("reports each plaintext secret occurrence once", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    const scan = await scanProject(root, "repo");
    const secrets = scan.findings.filter((finding) => finding.id === "plaintext-secret");
    expect(secrets.length).toBe(1);
    expect(secrets[0]?.message).not.toContain("sk-ant-fakeSecretValueForRedactionTests99");
  });
});

describe("P1 malformed skill frontmatter", () => {
  it("warns, recovers description when possible, and downgrades plan fidelity", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    await mkdir(path.join(root, ".claude", "skills", "colon"), { recursive: true });
    await writeFile(
      path.join(root, ".claude", "skills", "colon", "SKILL.md"),
      "---\nname: colon\ndescription: Run checks: fast and safe\n---\n\nDo the work.\n",
    );
    const scan = await scanProject(root, "repo");
    expect(
      scan.findings.some(
        (finding) =>
          (finding.id === "malformed-frontmatter" || finding.id === "invalid-frontmatter") &&
          finding.path.includes(`${path.sep}colon${path.sep}SKILL.md`),
      ),
    ).toBe(true);
    const recovered = scan.ir.skills.find((skill) => skill.dirName === "colon");
    expect(recovered?.description).toBe("Run checks: fast and safe");

    const plan = await planMigration(scan, { preset: "portable-all", backend: "llama-swap", opencodeVersion: "v2" });
    const item = plan.items.find((entry) => entry.destination === ".opencode/skills/colon/SKILL.md");
    expect(item?.fidelity).not.toBe("exact");
    const emitted = plan.files.find((file) => file.path === ".opencode/skills/colon/SKILL.md")?.content ?? "";
    expect(emitted).toContain("Run checks: fast and safe");
  });
});

describe("v0.1.2 AGENTS.md rule heading demotion", () => {
  it("demotes inlined rule headings and keeps a single H1 in AGENTS.md", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    await writeFile(
      path.join(root, ".claude", "rules", "api.md"),
      [
        "# API Handler Rules",
        "",
        "Keep handlers thin.",
        "",
        "## Subheading",
        "",
        "```md",
        "# not a heading",
        "## also not a heading",
        "```",
        "",
      ].join("\n"),
    );
    const plan = await planned(root);
    const agents = plan.files.find((file) => file.path === "AGENTS.md")?.content ?? "";
    expect(countAtxH1OutsideFences(agents)).toBe(1);
    expect(agents).toContain("### api");
    expect(agents).toContain("#### API Handler Rules");
    expect(agents).toContain("##### Subheading");
    expect(agents).not.toMatch(/^# API Handler Rules$/m);
    expect(agents).not.toMatch(/^## Subheading$/m);
    expect(agents).toContain("```md\n# not a heading\n## also not a heading\n```");
  });
});

describe("P1 AGENTS.md and command hygiene", () => {
  it("does not duplicate an existing H1 and keeps rule headings tight", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    const plan = await planned(root);
    const agents = plan.files.find((file) => file.path === "AGENTS.md")?.content ?? "";
    expect(agents).toContain("# Demo app");
    expect(agents).not.toContain("# Project instructions");
    expect(agents).not.toMatch(/# Demo app\n\n\n/);

    const nestedRules = plan.files.find((file) => file.path === "tests/AGENTS.md")?.content ?? "";
    expect(nestedRules).toMatch(/### testing \(tests\/\*\*\)\nRun unit tests/);
  });

  it("warns about Claude @path imports", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    await writeFile(path.join(root, "CLAUDE.md"), "# Demo app\n\nSee @docs/setup.md for details.\n");
    const scan = await scanProject(root, "repo");
    expect(scan.findings.some((finding) => finding.id === "claude-at-import")).toBe(true);
  });

  it("surfaces Claude @path import warnings in scan and plan without email false positives", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    await writeFile(
      path.join(root, "CLAUDE.md"),
      [
        "# Demo app",
        "",
        "See @docs/architecture.md for details.",
        "Contact user@example.com for access.",
        "",
        "```md",
        "@docs/fenced.md",
        "```",
        "",
      ].join("\n"),
    );
    await writeFile(
      path.join(root, "CLAUDE.local.md"),
      "Local notes mention @docs/local-notes.md and nobody@example.com.\n",
    );

    const scan = await scanProject(root, "repo");
    const importFindings = scan.findings.filter((finding) => finding.id === "claude-at-import");
    expect(importFindings.some((finding) => finding.path.endsWith("CLAUDE.md"))).toBe(true);
    expect(importFindings.some((finding) => finding.path.endsWith("CLAUDE.local.md"))).toBe(true);
    expect(importFindings.every((finding) => /claude-specific/i.test(finding.message))).toBe(true);
    expect(importFindings.every((finding) => /review|inline/i.test(`${finding.message} ${finding.hint ?? ""}`))).toBe(true);

    const scanCli = await capture(["scan", root]);
    expect(scanCli.stdout).toMatch(/`@path` imports are Claude-specific/i);
    expect(scanCli.stdout).toMatch(/review|inline/i);

    const plan = await planMigration(scan, { preset: "portable-all", backend: "llama-swap", opencodeVersion: "v2" });
    expect(plan.findings.some((finding) => finding.id === "claude-at-import")).toBe(true);
    const planCli = await capture(["plan", root]);
    expect(planCli.stdout).toMatch(/`@path` imports are Claude-specific/i);
    expect(planCli.stdout).toMatch(/review|inline/i);

    const emailOnly = await copyFixture("claude-repo");
    dirs.push(emailOnly);
    await writeFile(path.join(emailOnly, "CLAUDE.md"), "# Demo app\n\nContact user@example.com for access.\n");
    await writeFile(path.join(emailOnly, "CLAUDE.local.md"), "Ping nobody@example.com.\n");
    const emailScan = await scanProject(emailOnly, "repo");
    expect(emailScan.findings.some((finding) => finding.id === "claude-at-import")).toBe(false);
    const emailScanCli = await capture(["scan", emailOnly]);
    expect(emailScanCli.stdout).not.toMatch(/`@path` imports are Claude-specific/i);
    const emailPlanCli = await capture(["plan", emailOnly]);
    expect(emailPlanCli.stdout).not.toMatch(/`@path` imports are Claude-specific/i);
  });

  it("rewrites or warns about stale .claude/rules references in commands", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    await writeFile(
      path.join(root, ".claude", "commands", "review.md"),
      "---\ndescription: Review the current diff\n---\n\nFollow .claude/rules/testing.md before reviewing $ARGUMENTS.\n",
    );
    const scan = await scanProject(root, "repo");
    const plan = await planMigration(scan, { preset: "portable-all", backend: "llama-swap", opencodeVersion: "v2" });
    const command = plan.files.find((file) => file.path === ".opencode/commands/review.md")?.content ?? "";
    const warned = scan.findings.some((finding) => finding.id === "stale-claude-rule-path")
      || plan.findings.some((finding) => finding.id === "stale-claude-rule-path");
    expect(command.includes("AGENTS.md") || warned).toBe(true);
    expect(command.includes(".claude/rules/") && !warned).toBe(false);
  });
});

describe("P2 gitignore, local settings, and help", () => {
  it("does not put repo-root AGENTS.local.md into .opencode/.gitignore", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    const plan = await planned(root);
    const nestedIgnore = plan.files.find((file) => file.path === ".opencode/.gitignore");
    expect(nestedIgnore?.content.includes("AGENTS.local.md") ?? false).toBe(false);
    await migratePlan(plan, { dryRun: false });
    expect(await readFile(path.join(root, ".gitignore"), "utf8")).toContain("AGENTS.local.md");
  });

  it("inventories settings.local.json and does not silently merge local allow rules", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    await writeFile(
      path.join(root, ".claude", "settings.local.json"),
      `${JSON.stringify({ permissions: { allow: ["Bash(curl *)"] } }, null, 2)}\n`,
    );
    const scan = await scanProject(root, "repo");
    expect(scan.ir.artifacts.some((item) => item.path === ".claude/settings.local.json")).toBe(true);
    expect(scan.ir.permissions.allow).not.toContain("Bash(curl *)");
    expect(
      scan.findings.some(
        (finding) => finding.id === "local-settings" || finding.message.toLowerCase().includes("settings.local.json"),
      ),
    ).toBe(true);
    const plan = await planMigration(scan, { preset: "portable-all", backend: "llama-swap", opencodeVersion: "v2" });
    const opencode = plan.files.find((file) => file.path === "opencode.json")?.content ?? "";
    expect(opencode).not.toContain("curl");
  });

  it("documents scan exit code 1 for error-level findings in --help", async () => {
    const scanHelp = await capture(["scan", "--help"]);
    expect(scanHelp.stdout.toLowerCase()).toContain("exit codes");
    expect(scanHelp.stdout).toMatch(/\b1\b/);
    expect(scanHelp.stdout.toLowerCase()).toMatch(/error/);
    const topHelp = await capture(["--help"]);
    expect(topHelp.stdout.toLowerCase()).toContain("exit codes");
    expect(topHelp.stdout).toMatch(/\b1\b/);
  });
});

function countAtxH1OutsideFences(markdown: string): number {
  let fence: { marker: string; length: number } | undefined;
  let count = 0;
  for (const line of markdown.split("\n")) {
    const fenceMatch = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fence) {
      if (fenceMatch && fenceMatch[1]?.[0] === fence.marker && (fenceMatch[1]?.length ?? 0) >= fence.length) {
        fence = undefined;
      }
      continue;
    }
    if (fenceMatch?.[1]) {
      fence = { marker: fenceMatch[1][0] ?? "`", length: fenceMatch[1].length };
      continue;
    }
    if (/^ {0,3}#(?:\s|$)/.test(line)) {
      count += 1;
    }
  }
  return count;
}

async function mkTemp(prefix: string): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}
