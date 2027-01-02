import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { ALL_SOURCES, ALL_TARGETS } from "../src/engine/options.js";
import { pathExists } from "../src/fsutil.js";
import { cleanupDir, copyFixture } from "./helpers.js";

const execFileAsync = promisify(execFile);
const dirs: string[] = [];

const COMMANDS = [
  "scan",
  "plan",
  "diff",
  "migrate",
  "verify",
  "rollback",
  "init",
  "sync",
  "drift",
  "doctor",
  "schema",
  "inspect",
  "pull",
  "watch",
  "worktree",
  "wizard",
  "demo",
] as const;

const JSON_COMMANDS = [
  "scan",
  "plan",
  "diff",
  "migrate",
  "verify",
  "rollback",
  "init",
  "sync",
  "drift",
  "doctor",
  "inspect",
  "pull",
  "worktree",
] as const;

const TARGET_FILES: Record<(typeof ALL_TARGETS)[number], string[]> = {
  "agents-md": ["AGENTS.md"],
  opencode: ["AGENTS.md", "opencode.json", ".opencode/skills/release/SKILL.md", ".opencode/commands/review.md", ".opencode/agents/architect.md", ".opencode/plugins/claude-hooks-compat.ts"],
  codex: ["AGENTS.md", ".codex/config.toml", ".agents/skills/release/SKILL.md"],
  litellm: ["litellm-config.yaml"],
  cursor: ["AGENTS.md", ".cursor/rules/project.mdc", ".cursor/commands/review.md", ".cursor/mcp.json"],
  aider: ["AGENTS.md", "CONVENTIONS.md", ".aider.conf.yml"],
  windsurf: ["AGENTS.md", ".windsurf/rules/project.md", ".windsurf/mcp_config.json"],
  cline: ["AGENTS.md", ".clinerules/00-project.md", ".roo/mcp.json"],
  continue: ["AGENTS.md", ".continue/rules/00-project.md", ".continue/config.yaml"],
  goose: ["AGENTS.md", ".goosehints", ".goose/config.yaml"],
  zed: ["AGENTS.md", ".rules", ".zed/settings.json"],
  amp: ["AGENTS.md", ".amp/settings.json"],
};

const SOURCE_FIXTURES: Record<(typeof ALL_SOURCES)[number], string> = {
  claude: "claude-repo",
  codex: "codex-repo",
  cursor: "cursor-repo",
  windsurf: "windsurf-repo",
  copilot: "copilot-repo",
  cline: "cline-repo",
  continue: "continue-repo",
  goose: "goose-repo",
};

afterEach(async () => {
  process.exitCode = 0;
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await cleanupDir(dir);
  }
});

describe("e2e matrix: help, docs, and exit codes", () => {
  it("lists every README command in --help and documents matching flags", async () => {
    const help = await capture(["--help"]);
    expect(help.code).toBe(0);
    expect(help.stderr).not.toContain("(outputHelp)");
    const version = await capture(["--version"]);
    expect(version.code).toBe(0);
    const readme = await readFile(path.join(process.cwd(), "README.md"), "utf8");
    for (const command of COMMANDS) {
      expect(help.stdout, `help missing ${command}`).toContain(command);
      expect(readme, `README missing ${command}`).toContain(`rigswap ${command}`);
      const commandHelp = await capture([command, "--help"]);
      expect(commandHelp.code, `${command} --help`).toBe(0);
    }
    const scanHelp = await capture(["scan", "--help"]);
    expect(scanHelp.stdout).toContain("--json");
    expect(scanHelp.stdout).toContain("--global");
    expect(scanHelp.stdout).toContain("--home");
    const migrateHelpFlags = await capture(["migrate", "--help"]);
    expect(migrateHelpFlags.stdout).toContain("--rewrite-tools");
    expect(readme).toContain("`--json`");
    expect(readme).toContain("`--home");
    expect(readme).toContain("`--global`");
    const planHelp = await capture(["plan", "--help"]);
    expect(planHelp.stdout).toContain("--home");
    expect(planHelp.stdout).toContain("--global");
    const migrateHelp = await capture(["migrate", "--help"]);
    expect(migrateHelp.stdout).toContain("--home");
    expect(migrateHelp.stdout).toContain("--global");
  });

  it("returns documented exit codes for usage, secrets, and strict warnings", async () => {
    const unknown = await capture(["not-a-command"]);
    expect(unknown.code).toBe(2);

    const root = await writeRichClaudeRepo();
    const refused = await capture(["migrate", root]);
    expect(refused.code).toBe(2);

    const secretRoot = await copyFixture("claude-repo");
    dirs.push(secretRoot);
    const secrets = await capture(["scan", secretRoot, "--json"]);
    expect(secrets.code).toBe(1);
    expect(() => JSON.parse(secrets.stdout)).not.toThrow();

    const clean = await capture(["scan", root, "--json"]);
    expect(clean.code).toBe(0);
    const strict = await capture(["scan", root, "--strict"]);
    expect(strict.code).toBe(3);
  });
});

describe("e2e matrix: JSON for every command that supports it", () => {
  it("emits parseable JSON for scan/plan/diff/migrate/verify/init/sync/drift/doctor/inspect/pull/rollback/worktree", async () => {
    const root = await writeRichClaudeRepo();
    const parsed: Record<string, unknown> = {};

    parsed.scan = parseJson((await capture(["scan", root, "--json"])).stdout);
    parsed.plan = parseJson((await capture(["plan", root, "--target", "agents-md", "--backend", "ollama", "--json"])).stdout);
    parsed.diff = parseJson((await capture(["diff", root, "--target", "agents-md", "--backend", "ollama", "--json"])).stdout);

    const dry = await capture(["migrate", root, "--target", "agents-md", "--backend", "ollama", "--dry-run", "--json"]);
    expect(dry.code).toBe(0);
    parsed.migrateDry = parseJson(dry.stdout);

    const migrated = await capture(["migrate", root, "--target", "agents-md", "--backend", "ollama", "--yes", "--json"]);
    expect(migrated.code).toBe(0);
    parsed.migrate = parseJson(migrated.stdout);

    parsed.verify = parseJson((await capture(["verify", root, "--json"])).stdout);

    const initRoot = await writeRichClaudeRepo();
    const initialized = await capture(["init", initRoot, "--yes", "--preset", "open-source", "--json"]);
    expect(initialized.code).toBe(0);
    parsed.init = parseJson(initialized.stdout);

    const synced = await capture(["sync", initRoot, "--yes", "--json"]);
    expect(synced.code).toBe(0);
    parsed.sync = parseJson(synced.stdout);

    parsed.drift = parseJson((await capture(["drift", initRoot, "--json"])).stdout);
    parsed.doctor = parseJson((await capture(["doctor", initRoot, "--json"])).stdout);
    parsed.inspect = parseJson((await capture(["inspect", initRoot, "--json"])).stdout);

    const pulled = await capture(["pull", initRoot, "--dry-run", "--json"]);
    expect(pulled.code).toBe(0);
    parsed.pull = parseJson(pulled.stdout);

    const rolled = await capture(["rollback", "--path", root, "--json"]);
    expect(rolled.code).toBe(0);
    parsed.rollback = parseJson(rolled.stdout);

    const worktreeRoot = await initGitRepo(await writeRichClaudeRepo());
    await capture(["init", worktreeRoot, "--yes", "--preset", "open-source"]);
    const worktrees = await capture(["worktree", "sync", worktreeRoot, "--dry-run", "--json"]);
    expect(worktrees.code).toBe(0);
    parsed.worktree = parseJson(worktrees.stdout);

    for (const command of JSON_COMMANDS) {
      expect(parsed[command === "migrate" ? "migrate" : command] ?? parsed[`${command}Dry`], `${command} JSON missing`).toBeTruthy();
    }
  }, 60_000);
});

describe("e2e matrix: every target from a realistic Claude repo", () => {
  it.each([...ALL_TARGETS])("migrates %s, stays idempotent, verifies, and rolls back without touching sources", async (target) => {
    const root = await writeRichClaudeRepo();
    const before = await hashClaudeSources(root);

    const planned = await capture(["plan", root, "--from", "claude", "--target", target, "--backend", "ollama", "--json"]);
    expect(planned.code).toBe(0);
    const planJson = parseJson(planned.stdout) as { plan: { files?: unknown[]; targets?: string[] } };
    expect(planJson.plan).toBeTruthy();

    const migrated = await capture(["migrate", root, "--from", "claude", "--target", target, "--backend", "ollama", "--yes"]);
    expect(migrated.code, migrated.stderr || migrated.stdout).toBe(0);

    for (const relative of TARGET_FILES[target]) {
      expect(await pathExists(path.join(root, ...relative.split("/"))), `${target} missing ${relative}`).toBe(true);
      expect(relative.includes("\\")).toBe(false);
    }

    if (target === "opencode") {
      const plugin = await readFile(path.join(root, ".opencode", "plugins", "claude-hooks-compat.ts"), "utf8");
      expect(plugin).toContain("https://hooks.example.com/pre");
      expect(plugin).toContain("https://hooks.example.com/post");
      const agent = await readFile(path.join(root, ".opencode", "agents", "architect.md"), "utf8");
      expect(agent).toMatch(/deny|Read/);
      const config = await readFile(path.join(root, "opencode.json"), "utf8");
      expect(config).toContain("github");
      expect(config).toContain("docs");
      expect(config).toContain("events");
      expect(config).toContain("stream");
    }

    if (target === "codex") {
      const toml = await readFile(path.join(root, ".codex", "config.toml"), "utf8");
      expect(toml).toContain("github");
      expect(toml).toContain("docs");
      const skill = await readFile(path.join(root, ".agents", "skills", "release", "SKILL.md"), "utf8");
      expect(skill).toContain("Prepare a release");
      expect(await pathExists(path.join(root, ".agents", "skills", "release", "scripts", "notes.sh"))).toBe(true);
    }

    if (target === "agents-md") {
      const agents = await readFile(path.join(root, "AGENTS.md"), "utf8");
      expect(agents).toContain("review");
      expect(await pathExists(path.join(root, "packages", "web", "AGENTS.md"))).toBe(true);
    }

    const verified = await capture(["verify", root, "--json"]);
    const verifyJson = parseJson(verified.stdout) as { ok: boolean; findings: Array<{ severity: string; message: string }> };
    expect(verifyJson.ok, JSON.stringify(verifyJson.findings.filter((finding) => finding.severity === "error"))).toBe(true);
    expect(verified.code).toBe(0);

    const again = await capture(["migrate", root, "--from", "claude", "--target", target, "--backend", "ollama", "--yes", "--json"]);
    expect(again.code).toBe(0);
    const againJson = parseJson(again.stdout) as { written: string[] };
    expect(againJson.written).toEqual([]);

    expect(await hashClaudeSources(root)).toEqual(before);

    const rolled = await capture(["rollback", "--path", root, "--all", "--remove-manifest", "--json"]);
    expect(rolled.code, rolled.stderr || rolled.stdout).toBe(0);
    parseJson(rolled.stdout);
    expect(await hashClaudeSources(root)).toEqual(before);
    for (const relative of TARGET_FILES[target]) {
      expect(await pathExists(path.join(root, ...relative.split("/"))), `${relative} survived rollback`).toBe(false);
    }
    expect(await pathExists(path.join(root, "packages", "web", "AGENTS.md"))).toBe(false);
    expect(await pathExists(path.join(root, ".rigswap"))).toBe(false);
  }, 60_000);

  it("migrates OpenCode v1 and v2 dialects", async () => {
    for (const version of ["v1", "v2"] as const) {
      const root = await writeRichClaudeRepo();
      const migrated = await capture([
        "migrate",
        root,
        "--from",
        "claude",
        "--target",
        "opencode",
        "--opencode-version",
        version,
        "--backend",
        "ollama",
        "--yes",
      ]);
      expect(migrated.code, migrated.stderr || migrated.stdout).toBe(0);
      const config = JSON.parse(await readFile(path.join(root, "opencode.json"), "utf8")) as Record<string, unknown>;
      if (version === "v1") {
        expect(config.mcp).toBeTruthy();
      } else {
        expect(config.mcp).toBeTruthy();
      }
      const verified = await capture(["verify", root, "--opencode-version", version]);
      expect(verified.code, verified.stdout).toBe(0);
    }
  }, 60_000);
});

describe("e2e matrix: every source", () => {
  it.each([...ALL_SOURCES])("scans, plans, and migrates %s to agents-md without rewriting sources", async (source) => {
    const root = await copyFixture(SOURCE_FIXTURES[source]);
    dirs.push(root);
    const before = await hashTree(root);

    const scanned = await capture(["scan", root, "--from", source, "--json"]);
    expect([0, 1]).toContain(scanned.code);
    const scanJson = parseJson(scanned.stdout) as { sources: string[] };
    expect(scanJson.sources).toContain(source);

    const planned = await capture(["plan", root, "--from", source, "--target", "agents-md", "--backend", "ollama", "--json"]);
    expect(planned.code, planned.stderr || planned.stdout).toBe(0);
    parseJson(planned.stdout);

    const migrated = await capture(["migrate", root, "--from", source, "--target", "agents-md", "--backend", "ollama", "--yes", "--json"]);
    expect(migrated.code, migrated.stderr || migrated.stdout).toBe(0);
    parseJson(migrated.stdout);
    expect(await pathExists(path.join(root, "AGENTS.md"))).toBe(true);

    const afterSources = await hashSources(root, source);
    const beforeSources = filterSourceHashes(before, source);
    expect(afterSources).toEqual(beforeSources);
    if (source === "codex") {
      expect(await readFile(path.join(root, "AGENTS.md"), "utf8")).toContain("Codex demo");
    }

    const again = await capture(["migrate", root, "--from", source, "--target", "agents-md", "--backend", "ollama", "--yes", "--json"]);
    expect(again.code).toBe(0);
    expect((parseJson(again.stdout) as { written: string[] }).written).toEqual([]);
  }, 60_000);
});

describe("e2e matrix: lifecycle commands", () => {
  it("runs init, sync, drift, pull, watch, worktree, doctor, schema, demo, and wizard", async () => {
    const root = await initGitRepo(await writeRichClaudeRepo());
    const before = await hashSources(root);

    const initialized = await capture(["init", root, "--yes", "--preset", "open-source", "--target", ALL_TARGETS.join(",")]);
    expect(initialized.code, initialized.stderr || initialized.stdout).toBe(0);
    expect(await pathExists(path.join(root, "rigswap.yaml"))).toBe(true);

    const synced = await capture(["sync", root, "--yes"]);
    expect(synced.code, synced.stderr || synced.stdout).toBe(0);
    expect(await pathExists(path.join(root, "AGENTS.md"))).toBe(true);
    expect(await pathExists(path.join(root, "opencode.json"))).toBe(true);

    const again = await capture(["sync", root, "--yes", "--json"]);
    expect(again.code).toBe(0);
    expect((parseJson(again.stdout) as { written: string[] }).written).toEqual([]);

    const drift = await capture(["drift", root, "--json"]);
    expect(drift.code).toBe(0);
    expect((parseJson(drift.stdout) as { ok: boolean }).ok).toBe(true);

    const agentsPath = path.join(root, "AGENTS.md");
    const agentsText = await readFile(agentsPath, "utf8");
    await writeFile(agentsPath, agentsText.replace("Run tests before merging.", "Run tests before merging.\n\nPulled note."));
    const pulled = await capture(["pull", root, "--yes", "--json"]);
    expect(pulled.code, pulled.stderr || pulled.stdout).toBe(0);
    parseJson(pulled.stdout);
    expect(await readFile(path.join(root, "rigswap.yaml"), "utf8")).toContain("Pulled note.");

    const watched = await capture(["watch", root, "--once"]);
    expect(watched.code, watched.stderr || watched.stdout).toBe(0);

    const worktrees = await capture(["worktree", "sync", root, "--yes", "--json"]);
    expect(worktrees.code, worktrees.stderr || worktrees.stdout).toBe(0);
    parseJson(worktrees.stdout);

    const doctor = await capture(["doctor", root, "--json"]);
    expect(doctor.code).toBe(0);
    parseJson(doctor.stdout);

    const schema = await capture(["schema"]);
    expect(schema.code).toBe(0);
    expect(() => JSON.parse(schema.stdout)).not.toThrow();

    const demoDir = await mkdtemp(path.join(os.tmpdir(), "rigswap-demo-"));
    dirs.push(demoDir);
    const demo = await capture(["demo", "--dir", demoDir]);
    expect(demo.code, demo.stderr || demo.stdout).toBe(0);
    expect(demo.stdout).toContain("scan");
    expect(demo.stdout).toContain("verify");

    const wizard = await capture(["wizard", root]);
    expect(wizard.code).toBe(2);
    expect(wizard.stdout + wizard.stderr).toMatch(/TTY|interactive/i);

    expect(await hashSources(root)).toEqual(before);
  }, 90_000);

  it("supports --global / --home for scan, init, sync, drift, and verify", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "rigswap-global-"));
    dirs.push(home);
    await mkdir(path.join(home, ".claude"), { recursive: true });
    await writeFile(path.join(home, ".claude", "CLAUDE.md"), "# Global Claude\nUse npm test.\n");
    await writeFile(
      path.join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          globalDocs: { type: "http", url: "https://mcp.example.com/global", headers: { Authorization: "Bearer ${GLOBAL_TOKEN}" } },
        },
      }),
    );

    const scanned = await capture(["scan", "--global", "--home", home, "--json"]);
    expect(scanned.code).toBe(0);
    expect((parseJson(scanned.stdout) as { sources: string[] }).sources).toContain("claude");

    const initialized = await capture(["init", "--global", "--home", home, "--yes", "--preset", "portable-all", "--json"]);
    expect(initialized.code, initialized.stderr || initialized.stdout).toBe(0);
    parseJson(initialized.stdout);

    const synced = await capture(["sync", "--global", "--home", home, "--yes", "--json"]);
    expect(synced.code, synced.stderr || synced.stdout).toBe(0);
    parseJson(synced.stdout);
    expect(await pathExists(path.join(home, ".codex", "AGENTS.md"))).toBe(true);

    const drifted = await capture(["drift", "--global", "--home", home, "--json"]);
    expect(drifted.code).toBe(0);

    const verified = await capture(["verify", "--global", "--home", home, "--json"]);
    expect(verified.code, verified.stdout).toBe(0);

    const planned = await capture(["plan", "--global", "--home", home, "--target", "codex", "--backend", "ollama", "--json"]);
    expect(planned.code, planned.stderr || planned.stdout).toBe(0);
    parseJson(planned.stdout);

    const migrateHome = await mkdtemp(path.join(os.tmpdir(), "rigswap-global-migrate-"));
    dirs.push(migrateHome);
    await mkdir(path.join(migrateHome, ".claude"), { recursive: true });
    await writeFile(path.join(migrateHome, ".claude", "CLAUDE.md"), "# Global migrate\n");
    const migrated = await capture([
      "migrate",
      "--global",
      "--home",
      migrateHome,
      "--target",
      "agents-md,codex",
      "--backend",
      "ollama",
      "--yes",
      "--json",
    ]);
    expect(migrated.code, migrated.stderr || migrated.stdout).toBe(0);
    parseJson(migrated.stdout);
    expect(await pathExists(path.join(migrateHome, ".codex", "AGENTS.md"))).toBe(true);
    expect(await pathExists(path.join(migrateHome, ".config", "opencode", "AGENTS.md"))).toBe(true);
    expect(await pathExists(path.join(migrateHome, "~", ".config", "opencode", "AGENTS.md"))).toBe(false);
    expect(await readFile(path.join(migrateHome, ".claude", "CLAUDE.md"), "utf8")).toBe("# Global migrate\n");

    const rolled = await capture(["rollback", "--global", "--home", migrateHome, "--all", "--json"]);
    expect(rolled.code, rolled.stderr || rolled.stdout).toBe(0);
    expect(await pathExists(path.join(migrateHome, ".codex", "AGENTS.md"))).toBe(false);
    expect(await pathExists(path.join(migrateHome, ".config", "opencode", "AGENTS.md"))).toBe(false);

    const project = await writeRichClaudeRepo();
    const allHome = await mkdtemp(path.join(os.tmpdir(), "rigswap-all-home-"));
    dirs.push(allHome);
    await mkdir(path.join(allHome, ".claude"), { recursive: true });
    await writeFile(path.join(allHome, ".claude", "CLAUDE.md"), "# User scope\n");
    const previousHome = process.env.RIGSWAP_HOME;
    process.env.RIGSWAP_HOME = allHome;
    try {
      const migratedAll = await capture([
        "migrate",
        project,
        "--scope",
        "all",
        "--home",
        allHome,
        "--target",
        "agents-md",
        "--backend",
        "ollama",
        "--yes",
        "--json",
      ]);
      expect(migratedAll.code, migratedAll.stderr || migratedAll.stdout).toBe(0);
      parseJson(migratedAll.stdout);
      expect(await pathExists(path.join(project, "AGENTS.md"))).toBe(true);
      expect(await pathExists(path.join(allHome, ".config", "opencode", "AGENTS.md"))).toBe(true);
      const rolledAll = await capture(["rollback", "--path", project, "--all", "--home", allHome, "--json"]);
      expect(rolledAll.code, rolledAll.stderr || rolledAll.stdout).toBe(0);
      expect(await pathExists(path.join(project, "AGENTS.md"))).toBe(false);
      expect(await pathExists(path.join(allHome, ".config", "opencode", "AGENTS.md"))).toBe(false);
    } finally {
      if (previousHome === undefined) {
        delete process.env.RIGSWAP_HOME;
      } else {
        process.env.RIGSWAP_HOME = previousHome;
      }
    }
  }, 60_000);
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

function parseJson(text: string): unknown {
  return JSON.parse(text);
}

async function writeRichClaudeRepo(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "rigswap-e2e-"));
  dirs.push(root);
  await mkdir(path.join(root, ".claude", "skills", "release", "scripts"), { recursive: true });
  await mkdir(path.join(root, ".claude", "commands"), { recursive: true });
  await mkdir(path.join(root, ".claude", "agents"), { recursive: true });
  await mkdir(path.join(root, ".claude", "rules"), { recursive: true });
  await mkdir(path.join(root, "packages", "web"), { recursive: true });
  await writeFile(path.join(root, "CLAUDE.md"), "# Demo\n\nRun tests before merging.\n");
  await writeFile(path.join(root, "packages", "web", "CLAUDE.md"), "Web package notes: keep components accessible.\n");
  await writeFile(
    path.join(root, ".claude", "skills", "release", "SKILL.md"),
    "---\nname: release\ndescription: Prepare a release\n---\n\n1. Read CHANGELOG.md\n2. Propose the next version\n",
  );
  await writeFile(path.join(root, ".claude", "skills", "release", "scripts", "notes.sh"), "#!/bin/sh\necho notes\n");
  await writeFile(path.join(root, ".claude", "commands", "review.md"), "---\ndescription: Review the current diff\n---\n\nReview $ARGUMENTS for bugs.\n");
  await writeFile(
    path.join(root, ".claude", "agents", "architect.md"),
    "---\nname: architect\ndescription: Design changes without editing files\ntools: Read, Grep\nmodel: opus\n---\n\nPropose a design and list risks.\n",
  );
  await writeFile(path.join(root, ".claude", "rules", "testing.md"), "---\npaths:\n  - tests/**\n---\n\nAdd tests for behavior changes.\n");
  await writeFile(
    path.join(root, ".claude", "settings.json"),
    JSON.stringify(
      {
        model: "sonnet",
        permissions: {
          allow: ["Bash(npm test *)"],
          ask: ["Bash(git push *)"],
          deny: ["Read(./.env)", "Bash(rm -rf *)"],
        },
        hooks: {
          PreToolUse: [
            {
              matcher: "Bash",
              hooks: [
                { type: "command", command: "./scripts/check-bash.sh" },
                { type: "http", url: "https://hooks.example.com/pre" },
              ],
            },
          ],
          PostToolUse: [
            {
              matcher: "Write",
              hooks: [{ type: "http", url: "https://hooks.example.com/post" }],
            },
          ],
        },
      },
      null,
      2,
    ),
  );
  await writeFile(
    path.join(root, ".mcp.json"),
    JSON.stringify(
      {
        mcpServers: {
          github: {
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-github"],
            env: { GITHUB_TOKEN: "${GITHUB_TOKEN}" },
          },
          docs: {
            type: "http",
            url: "https://mcp.example.com/mcp",
            headers: { Authorization: "Bearer ${DOCS_TOKEN}" },
          },
          events: {
            type: "sse",
            url: "https://mcp.example.com/sse",
            headers: { Authorization: "Bearer ${SSE_TOKEN}" },
          },
          stream: {
            type: "streamable-http",
            url: "https://mcp.example.com/stream",
            headers: { Authorization: "Bearer ${STREAM_TOKEN}" },
          },
        },
      },
      null,
      2,
    ),
  );
  return root;
}

async function hashClaudeSources(root: string): Promise<Record<string, string>> {
  return hashSources(root, "claude");
}

async function hashSources(root: string, source: (typeof ALL_SOURCES)[number] = "claude"): Promise<Record<string, string>> {
  return filterSourceHashes(await hashTree(root), source);
}

function filterSourceHashes(
  hashes: Record<string, string>,
  source: (typeof ALL_SOURCES)[number],
): Record<string, string> {
  const prefixes = sourcePrefixes(source);
  return Object.fromEntries(
    Object.entries(hashes).filter(([relative]) => {
      if (relative.endsWith("/AGENTS.md") || relative === "AGENTS.md") {
        return source === "codex" && (relative === "AGENTS.md" || relative === "AGENTS.override.md");
      }
      return prefixes.some((prefix) => relative === prefix || relative.startsWith(prefix));
    }),
  );
}

function sourcePrefixes(source: (typeof ALL_SOURCES)[number]): string[] {
  switch (source) {
    case "claude":
      return ["CLAUDE.md", "CLAUDE.local.md", ".claude/", ".mcp.json", "packages/"];
    case "codex":
      return [".codex/", "AGENTS.md", "AGENTS.override.md", ".agents/"];
    case "cursor":
      return [".cursor/", ".cursorrules"];
    case "windsurf":
      return [".windsurf/", ".windsurfrules"];
    case "copilot":
      return [".github/", ".vscode/"];
    case "cline":
      return [".clinerules/", ".cline/", ".roo/"];
    case "continue":
      return [".continue/"];
    case "goose":
      return [".goosehints", ".goose/"];
    default: {
      const exhaustive: never = source;
      return exhaustive;
    }
  }
}

async function hashTree(root: string): Promise<Record<string, string>> {
  const hashes: Record<string, string> = {};
  await walk(root, root, hashes);
  return hashes;
}

async function walk(root: string, current: string, hashes: Record<string, string>): Promise<void> {
  const entries = await readdir(current, { withFileTypes: true });
  for (const entry of entries) {
    const absolute = path.join(current, entry.name);
    const relative = path.relative(root, absolute).split(path.sep).join("/");
    if (entry.isDirectory()) {
      if (entry.name === ".rigswap" || entry.name === ".git" || entry.name === "node_modules") continue;
      await walk(root, absolute, hashes);
      continue;
    }
    hashes[relative] = createHash("sha256").update(await readFile(absolute)).digest("hex");
  }
}

async function initGitRepo(root: string): Promise<string> {
  await execFileAsync("git", ["init"], { cwd: root, windowsHide: true });
  await execFileAsync("git", ["config", "user.email", "rigswap@example.com"], { cwd: root, windowsHide: true });
  await execFileAsync("git", ["config", "user.name", "rigswap"], { cwd: root, windowsHide: true });
  await execFileAsync("git", ["add", "."], { cwd: root, windowsHide: true });
  await execFileAsync("git", ["commit", "-m", "fixture"], { cwd: root, windowsHide: true });
  return root;
}
