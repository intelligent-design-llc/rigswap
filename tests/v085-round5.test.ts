import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { cleanupDir } from "./helpers.js";

const dirs: string[] = [];

afterEach(async () => {
  process.exitCode = 0;
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await cleanupDir(dir);
  }
});

type ScopeCase = "default" | "global" | "all";
type ExistingCase = "none" | "v1" | "v2" | "mixed";
type VersionCase = "auto" | "v1" | "v2";

describe("v0.8.5 round-5 OpenCode merge QA", () => {
  it("preserves existing OpenCode denies and allows across scope, dialect, and file matrix", async () => {
    const scopes: ScopeCase[] = ["default", "global", "all"];
    const existingCases: ExistingCase[] = ["none", "v1", "v2", "mixed"];
    const versions: VersionCase[] = ["auto", "v1", "v2"];

    for (const scope of scopes) {
      for (const existing of existingCases) {
        for (const version of versions) {
          const fixture = await setupMatrixFixture(scope, existing);
          const argv = [
            "migrate",
            scope === "global" ? "." : fixture.root,
            "--from",
            "claude",
            "--target",
            "opencode",
            "--backend",
            "ollama",
            "--home",
            fixture.home,
            "--yes",
            ...(scope === "global" ? ["--global"] : []),
            ...(scope === "all" ? ["--scope", "all"] : []),
            ...(version === "auto" ? [] : ["--opencode-version", version]),
          ];
          const migrated = await capture(argv);
          expect(migrated.code, `${scope} ${existing} ${version}: ${migrated.stderr || migrated.stdout}`).toBe(0);
          const target = version === "v1" ? "v1" : "v2";
          for (const file of fixture.files) {
            const text = await readOptional(file.path);
            expect(text, `${scope} ${existing} ${version} missing ${file.path}`).not.toBe("");
            assertDialect(text, target, file.path);
            if (existing !== "none") {
              assertSurvives(text, target, file.path, migrated.stdout + migrated.stderr);
            }
            expect(text, `${scope} ${existing} ${version} lost migrated .env deny in ${file.path}`).toMatch(/\.env/);
          }
        }
      }
    }
  }, 120_000);

  it("sync --scope all writes user-level OpenCode config when only ~/.claude/settings.json exists", async () => {
    const home = await mkTemp("rigswap-085-r5-sync-all-");
    const root = path.join(home, "project");
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, "CLAUDE.md"), "# Demo\n");
    await mkdir(path.join(home, ".claude"), { recursive: true });
    await writeFile(path.join(home, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Read(.env)"] } }));
    expect((await capture(["init", root, "--yes", "--from", "claude", "--scope", "all", "--target", "opencode", "--home", home, "--backend", "ollama"])).code).toBe(0);
    const synced = await capture(["sync", root, "--scope", "all", "--home", home, "--yes"]);
    expect(synced.code, synced.stderr || synced.stdout).toBe(0);
    expect(await readOptional(path.join(home, ".config", "opencode", "opencode.json"))).toMatch(/\.env/);
  });

  it("sync --global after project init finds the project rigswap.yaml or explains which command to run", async () => {
    const home = await mkTemp("rigswap-085-r5-sync-global-");
    const root = path.join(home, "project");
    await mkdir(path.join(root, ".claude"), { recursive: true });
    await writeFile(path.join(root, "CLAUDE.md"), "# Demo\n");
    expect((await capture(["init", root, "--yes", "--from", "claude", "--target", "opencode", "--home", home, "--backend", "ollama"])).code).toBe(0);
    const synced = await capture(["sync", root, "--global", "--home", home, "--yes"]);
    if (synced.code !== 0) {
      expect(synced.stderr + synced.stdout).toMatch(/init --global|project rigswap\.yaml|sync without --global/i);
    } else {
      expect(await readOptional(path.join(root, "opencode.json"))).not.toBe("");
    }
  });

  it("verify ignores a V2 opencode.json in a parent directory", async () => {
    const parent = await mkTemp("rigswap-085-r5-parent-");
    await writeFile(
      path.join(parent, "opencode.json"),
      JSON.stringify({ $schema: "https://opencode.ai/config.json", providers: {}, permissions: [{ action: "shell", resource: "curl *", effect: "deny" }] }),
    );
    const root = path.join(parent, "child");
    await mkdir(path.join(root, ".claude"), { recursive: true });
    await writeFile(path.join(root, "CLAUDE.md"), "# Demo\n");
    await writeFile(path.join(root, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Read(.env)"] } }));
    expect((await capture(["migrate", root, "--from", "claude", "--target", "opencode", "--opencode-version", "v1", "--backend", "ollama", "--yes"])).code).toBe(0);
    const verified = await capture(["verify", root, "--opencode-version", "v1"]);
    expect(verified.code, verified.stderr || verified.stdout).toBe(0);
    const planned = await capture(["plan", root, "--from", "claude", "--target", "opencode", "--backend", "ollama"]);
    expect(planned.stdout).toMatch(/opencode: v2/);
  });
});

async function setupMatrixFixture(
  scope: ScopeCase,
  existing: ExistingCase,
): Promise<{ root: string; home: string; files: Array<{ path: string; kind: "project" | "user" | "subagent" }> }> {
  const home = await mkTemp(`rigswap-085-r5-${scope}-`);
  const root = scope === "global" ? home : path.join(home, "project");
  if (scope !== "global") {
    await mkdir(path.join(root, ".claude", "agents"), { recursive: true });
    await writeFile(path.join(root, "CLAUDE.md"), "# Demo\n");
    await writeFile(path.join(root, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Read(.env)"] } }));
    await writeFile(path.join(root, ".claude", "agents", "reviewer.md"), "---\nname: reviewer\ntools: Read\n---\n\nReview.\n");
  } else {
    await mkdir(path.join(home, ".claude", "agents"), { recursive: true });
    await writeFile(path.join(home, ".claude", "CLAUDE.md"), "# Home\n");
    await writeFile(path.join(home, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Read(.env)"] } }));
    await writeFile(path.join(home, ".claude", "agents", "reviewer.md"), "---\nname: reviewer\ntools: Read\n---\n\nReview.\n");
  }
  if (scope === "all") {
    await mkdir(path.join(home, ".claude", "agents"), { recursive: true });
    await writeFile(path.join(home, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Read(.env)"] } }));
    await writeFile(path.join(home, ".claude", "agents", "home-reviewer.md"), "---\nname: home-reviewer\ntools: Read\n---\n\nHome.\n");
  }

  const files: Array<{ path: string; kind: "project" | "user" | "subagent" }> = [];
  if (scope !== "global") {
    files.push({ path: path.join(root, "opencode.json"), kind: "project" });
    files.push({ path: path.join(root, ".opencode", "agents", "reviewer.md"), kind: "subagent" });
  }
  if (scope !== "default") {
    files.push({ path: path.join(home, ".config", "opencode", "opencode.json"), kind: "user" });
    files.push({
      path: path.join(home, ".config", "opencode", "agents", scope === "global" ? "reviewer.md" : "home-reviewer.md"),
      kind: "subagent",
    });
  }

  if (existing !== "none") {
    for (const file of files) {
      await mkdir(path.dirname(file.path), { recursive: true });
      await writeFile(file.path, existingContent(existing, file.kind));
    }
  }
  return { root, home, files };
}

function existingContent(existing: ExistingCase, kind: "project" | "user" | "subagent"): string {
  if (kind === "subagent") {
    if (existing === "v2") {
      return "---\ndescription: reviewer\nmode: subagent\npermissions:\n  - action: shell\n    resource: curl *\n    effect: deny\n  - action: edit\n    resource: '*.pem'\n    effect: deny\n  - action: read\n    resource: src/**\n    effect: allow\n---\n\nExisting.\n";
    }
    return "---\ndescription: reviewer\nmode: subagent\npermission:\n  bash:\n    curl *: deny\n  edit:\n    '*.pem': deny\n  read:\n    src/**: allow\n---\n\nExisting.\n";
  }
  if (existing === "v1") {
    return `${JSON.stringify({ permission: { bash: { "curl *": "deny" }, edit: { "*.pem": "deny" }, read: { "src/**": "allow" } } }, null, 2)}\n`;
  }
  if (existing === "v2") {
    return `${JSON.stringify({
      providers: {},
      permissions: [
        { action: "shell", resource: "curl *", effect: "deny" },
        { action: "edit", resource: "*.pem", effect: "deny" },
        { action: "read", resource: "src/**", effect: "allow" },
      ],
    }, null, 2)}\n`;
  }
  return `${JSON.stringify({
    permission: { bash: { "curl *": "deny" } },
    permissions: [
      { action: "edit", resource: "*.pem", effect: "deny" },
      { action: "read", resource: "src/**", effect: "allow" },
    ],
  }, null, 2)}\n`;
}

function assertDialect(text: string, version: "v1" | "v2", file: string): void {
  if (file.endsWith(".md")) {
    if (version === "v1") {
      expect(text, file).not.toMatch(/^permissions:/m);
    } else {
      expect(text, file).not.toMatch(/^permission:/m);
    }
    return;
  }
  const parsed = JSON.parse(text) as Record<string, unknown>;
  if (version === "v1") {
    expect(parsed.permissions, file).toBeUndefined();
    expect(parsed.providers, file).toBeUndefined();
  } else {
    expect(parsed.permission, file).toBeUndefined();
    expect(parsed.provider, file).toBeUndefined();
  }
}

function assertSurvives(text: string, version: "v1" | "v2", file: string, output: string): void {
  const haystack = `${text}\n${output}`;
  for (const token of ["curl *", "*.pem", "src/**"]) {
    expect(haystack, `${file} dropped ${token}`).toContain(token);
  }
  if (version === "v2" && file.endsWith(".json")) {
    const parsed = JSON.parse(text) as { permissions?: Array<{ resource: string; effect: string }> };
    const rules = parsed.permissions ?? [];
    const lastDeny = [...rules].reverse().find((rule) => rule.effect === "deny");
    const firstAllow = rules.find((rule) => rule.effect === "allow");
    if (lastDeny && firstAllow) {
      expect(rules.indexOf(firstAllow)).toBeLessThan(rules.lastIndexOf(lastDeny));
    }
  }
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
    return { code: process.exitCode ?? code, stdout, stderr };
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

async function readOptional(file: string): Promise<string> {
  try {
    return await readFile(file, "utf8");
  } catch {
    return "";
  }
}
