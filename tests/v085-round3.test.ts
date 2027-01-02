import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import {
  classifyRule,
  openCodeDecision,
  parsePermissionRule,
} from "../src/permissions/enforce.js";
import { claudePathMatches } from "../src/permissions/paths.js";
import { cleanupDir } from "./helpers.js";

const dirs: string[] = [];

afterEach(async () => {
  process.exitCode = 0;
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await cleanupDir(dir);
  }
});

describe("v0.8.5 round-3 permission QA", () => {
  it("1. OpenCode Read(**/.env) denies root and nested .env in V1, V2, and subagent files", async () => {
    expect(claudePathMatches("**/.env", ".env")).toBe(true);
    expect(claudePathMatches("**/.env", "nested/.env")).toBe(true);

    for (const version of ["v1", "v2"] as const) {
      const root = await project();
      await mkdir(path.join(root, ".claude", "agents"), { recursive: true });
      await writeFile(path.join(root, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Read(**/.env)"] } }));
      await writeFile(path.join(root, ".claude", "agents", "reviewer.md"), "---\nname: reviewer\ntools: Read\n---\n\nReview.\n");

      const planned = await capture([
        "plan",
        root,
        "--from",
        "claude",
        "--target",
        "opencode",
        "--opencode-version",
        version,
        "--backend",
        "ollama",
        "--json",
      ]);
      const planJson = JSON.parse(planned.stdout) as { plan?: { enforcement?: Array<{ rule: string; target: string; status: string }> } };
      expect(planJson.plan?.enforcement?.find((item) => item.rule === "Read(**/.env)" && item.target === "opencode")?.status).toBe("ENFORCED");

      expect(
        (await capture(["migrate", root, "--from", "claude", "--target", "opencode", "--opencode-version", version, "--backend", "ollama", "--yes"]))
          .code,
      ).toBe(0);
      const config = JSON.parse(await readFile(path.join(root, "opencode.json"), "utf8")) as Record<string, unknown>;
      const rules = openCodeRulesFromConfig(config, version);
      expect(openCodeDecision(rules, "read", ".env")).toBe("deny");
      expect(openCodeDecision(rules, "read", "nested/.env")).toBe("deny");
      expect(rules.some((rule) => rule.resource === ".env" && rule.effect === "deny")).toBe(true);
      expect(rules.some((rule) => rule.resource === "**/.env" && rule.effect === "deny")).toBe(true);
      const agent = await readFile(path.join(root, ".opencode", "agents", "reviewer.md"), "utf8");
      expect(agent).toMatch(/(^|[\s"'`:])\.env([\s"'`]|$|:)/m);
      expect(agent).toMatch(/\*\*\/\.env/);
    }
    expect(classifyRule(parsePermissionRule("Read(**/.env)", "deny"), "opencode").status).toBe("ENFORCED");
  });

  it("2. user-settings /path rules map to ~/.claude and are not written as project-relative", async () => {
    const home = await mkTemp("rigswap-085-r3-home-");
    const root = path.join(home, "project");
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, "CLAUDE.md"), "# Demo\n");
    await mkdir(path.join(home, ".claude"), { recursive: true });
    await writeFile(path.join(home, ".claude", "CLAUDE.md"), "# Home\n");
    await writeFile(path.join(home, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Read(/src/**)"] } }));

    expect(claudePathMatches("/src/**", "~/.claude/src/s", { scope: "user" })).toBe(true);
    expect(claudePathMatches("/src/**", "src/s", { scope: "user" })).toBe(false);

    const planned = await capture([
      "plan",
      ".",
      "--from",
      "claude",
      "--global",
      "--target",
      "opencode,codex",
      "--home",
      home,
      "--backend",
      "ollama",
      "--json",
    ]);
    const planJson = JSON.parse(planned.stdout) as {
      plan?: { enforcement?: Array<{ rule: string; target: string; status: string }> };
    };
    expect(planJson.plan?.enforcement?.find((item) => item.rule === "Read(/src/**)" && item.target === "codex")?.status).toBe("ENFORCED");
    expect(planJson.plan?.enforcement?.find((item) => item.rule === "Read(/src/**)" && item.target === "opencode")?.status).not.toBe("ENFORCED");

    expect(
      (await capture(["migrate", ".", "--from", "claude", "--global", "--target", "opencode,codex", "--home", home, "--backend", "ollama", "--yes"]))
        .code,
    ).toBe(0);
    const globalToml = await readFile(path.join(home, ".codex", "config.toml"), "utf8");
    expect(globalToml).toMatch(/~\/\.claude\/src\/\*\*/);
    expect(globalToml).not.toMatch(/"src\/\*\*"\s*=\s*"deny"/);
    expect(globalToml).not.toMatch(/"\*\*\/src\/\*\*"\s*=\s*"deny"/);
    const globalOpenCode = await readOptional(path.join(home, ".config", "opencode", "opencode.json"));
    expect(globalOpenCode).not.toMatch(/"src\/\*\*"/);
    expect(globalOpenCode).not.toMatch(/"\*\*\/src\/\*\*"/);

    const allHome = await mkTemp("rigswap-085-r3-all-home-");
    const allRoot = path.join(allHome, "project");
    await mkdir(allRoot, { recursive: true });
    await writeFile(path.join(allRoot, "CLAUDE.md"), "# Demo\n");
    await mkdir(path.join(allHome, ".claude"), { recursive: true });
    await writeFile(path.join(allHome, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Read(/src/**)"] } }));
    expect(
      (
        await capture([
          "migrate",
          allRoot,
          "--from",
          "claude",
          "--scope",
          "all",
          "--target",
          "opencode,codex",
          "--home",
          allHome,
          "--backend",
          "ollama",
          "--yes",
        ])
      ).code,
    ).toBe(0);
    const allToml = await readOptional(path.join(allHome, ".codex", "config.toml"));
    expect(allToml).toMatch(/~\/\.claude\/src\/\*\*/);
    const projectToml = await readFile(path.join(allRoot, ".codex", "config.toml"), "utf8");
    expect(projectToml).not.toMatch(/"src\/\*\*"\s*=\s*"deny"/);
    const verified = await capture(["verify", allRoot, "--scope", "all", "--home", allHome, "--json"]);
    const verifyJson = JSON.parse(verified.stdout) as { enforcement?: Array<{ rule: string; target: string; status: string }> };
    expect(verifyJson.enforcement?.find((item) => item.rule === "Read(/src/**)" && item.target === "codex")?.status).toBe("ENFORCED");
  });

  it("3. --scope all writes user-scope denies and never labels an unwritten deny ENFORCED", async () => {
    const home = await mkTemp("rigswap-085-r3-scope-home-");
    const root = path.join(home, "project");
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, "CLAUDE.md"), "# Demo\n");
    await mkdir(path.join(home, ".claude"), { recursive: true });
    await writeFile(path.join(home, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Read(.env)"] } }));

    const planned = await capture([
      "plan",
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
      "--json",
    ]);
    const planJson = JSON.parse(planned.stdout) as {
      plan?: {
        files?: Array<{ path: string; content: string }>;
        enforcement?: Array<{ rule: string; effect?: string; target: string; status: string }>;
      };
    };
    expect(
      (await capture(["plan", root, "--from", "claude", "--scope", "all", "--target", "opencode,codex", "--home", home, "--backend", "ollama", "--strict"]))
        .code,
    ).toBe(0);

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

    const written = await collectHomeAndProjectText(root, home);
    expect(written).toMatch(/\.env/);
    expect(written).toMatch(/deny/);
    const globalOpenCode = await readOptional(path.join(home, ".config", "opencode", "opencode.json"));
    const globalCodex = await readOptional(path.join(home, ".codex", "config.toml"));
    const projectOpenCode = await readOptional(path.join(root, "opencode.json"));
    const projectCodex = await readOptional(path.join(root, ".codex", "config.toml"));
    expect(`${globalOpenCode}\n${globalCodex}\n${projectOpenCode}\n${projectCodex}`).toMatch(/\.env/);

    for (const item of planJson.plan?.enforcement ?? []) {
      if (item.effect === "deny" && item.status === "ENFORCED") {
        expect(enforcedRuleHasEmittedDeny(item, planJson.plan?.files ?? [], written)).toBe(true);
      }
    }

    const verified = await capture(["verify", root, "--scope", "all", "--home", home, "--strict"]);
    expect(verified.code).toBe(0);
  });

  it("4. Codex restores ~/.ssh/** denies and classifies them ENFORCED", async () => {
    const root = await project();
    await mkdir(path.join(root, ".claude"), { recursive: true });
    await writeFile(path.join(root, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Read(~/.ssh/**)"] } }));
    const planned = await capture(["plan", root, "--from", "claude", "--target", "codex", "--backend", "ollama", "--json"]);
    const planJson = JSON.parse(planned.stdout) as { plan?: { enforcement?: Array<{ rule: string; status: string }> } };
    expect(planJson.plan?.enforcement?.find((item) => item.rule === "Read(~/.ssh/**)")?.status).toBe("ENFORCED");
    expect((await capture(["migrate", root, "--from", "claude", "--target", "codex", "--backend", "ollama", "--yes"])).code).toBe(0);
    const toml = await readFile(path.join(root, ".codex", "config.toml"), "utf8");
    expect(toml).toMatch(/~\/\.ssh\/\*\*/);
    expect(codexFilesystemBlocks(toml, "~/.ssh/id_rsa")).toBe(true);
    expect(classifyRule(parsePermissionRule("Read(~/.ssh/**)", "deny"), "codex").status).toBe("ENFORCED");
  });

  it("5. project Read(/.env) is root-only and classifies ENFORCED", async () => {
    expect(claudePathMatches("/.env", ".env")).toBe(true);
    expect(claudePathMatches("/.env", "nested/.env")).toBe(false);
    const classified = classifyRule(parsePermissionRule("Read(/.env)", "deny"), "codex");
    expect(classified.status).toBe("ENFORCED");
    expect(classified.unblocked).not.toContain("nested/.env");
    expect(classifyRule(parsePermissionRule("Read(/.env)", "deny"), "opencode").status).toBe("ENFORCED");

    const root = await project();
    await mkdir(path.join(root, ".claude"), { recursive: true });
    await writeFile(path.join(root, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Read(/.env)"] } }));
    const planned = await capture(["plan", root, "--from", "claude", "--target", "opencode,codex", "--backend", "ollama", "--json"]);
    const planJson = JSON.parse(planned.stdout) as {
      plan?: { enforcement?: Array<{ rule: string; target: string; status: string; unblocked?: string[] }> };
    };
    for (const target of ["opencode", "codex"]) {
      const item = planJson.plan?.enforcement?.find((entry) => entry.rule === "Read(/.env)" && entry.target === target);
      expect(item?.status).toBe("ENFORCED");
      expect(item?.unblocked ?? []).not.toContain("nested/.env");
    }
    expect((await capture(["migrate", root, "--from", "claude", "--target", "opencode,codex", "--backend", "ollama", "--yes", "--strict"])).code).toBe(0);
    const config = JSON.parse(await readFile(path.join(root, "opencode.json"), "utf8")) as {
      permissions?: Array<{ action: string; resource: string; effect: "allow" | "ask" | "deny" }>;
    };
    expect(openCodeDecision(config.permissions ?? [], "read", ".env")).toBe("deny");
    expect(openCodeDecision(config.permissions ?? [], "read", "nested/.env")).not.toBe("deny");
  });
});

function openCodeRulesFromConfig(
  config: Record<string, unknown>,
  version: "v1" | "v2",
): Array<{ action: string; resource: string; effect: "allow" | "ask" | "deny" }> {
  if (version === "v2" && Array.isArray(config.permissions)) {
    return config.permissions as Array<{ action: string; resource: string; effect: "allow" | "ask" | "deny" }>;
  }
  const permission = config.permission;
  if (!permission || typeof permission !== "object" || Array.isArray(permission)) {
    return [];
  }
  const rules: Array<{ action: string; resource: string; effect: "allow" | "ask" | "deny" }> = [];
  for (const [action, value] of Object.entries(permission as Record<string, unknown>)) {
    if (value === "allow" || value === "ask" || value === "deny") {
      rules.push({ action: action === "bash" ? "read" : action, resource: "*", effect: value });
      continue;
    }
    if (value && typeof value === "object") {
      for (const [resource, effect] of Object.entries(value as Record<string, unknown>)) {
        if (effect === "allow" || effect === "ask" || effect === "deny") {
          rules.push({ action: action === "bash" ? "shell" : action, resource, effect });
        }
      }
    }
  }
  return rules;
}

function enforcedRuleHasEmittedDeny(
  item: { rule: string; target: string },
  files: Array<{ path: string; content: string }>,
  written: string,
): boolean {
  const haystack = `${files.map((file) => file.content).join("\n")}\n${written}`;
  if (item.rule.startsWith("Read(") || item.rule.startsWith("Edit(") || item.rule.startsWith("Write(")) {
    return /deny/.test(haystack) && haystack.includes(".env");
  }
  return haystack.includes("deny") || haystack.includes("forbidden");
}

async function collectHomeAndProjectText(root: string, home: string): Promise<string> {
  const paths = [
    path.join(root, "opencode.json"),
    path.join(root, ".codex", "config.toml"),
    path.join(home, ".config", "opencode", "opencode.json"),
    path.join(home, ".codex", "config.toml"),
    path.join(home, ".codex", "rules", "rigswap.rules"),
  ];
  const chunks: string[] = [];
  for (const file of paths) {
    chunks.push(await readOptional(file));
  }
  chunks.push(await readTree(path.join(root, ".opencode")));
  chunks.push(await readTree(path.join(home, ".config", "opencode")));
  return chunks.join("\n");
}

async function readTree(dir: string): Promise<string> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    const chunks: string[] = [];
    for (const entry of entries) {
      const next = path.join(dir, entry.name);
      chunks.push(entry.isDirectory() ? await readTree(next) : await readFile(next, "utf8"));
    }
    return chunks.join("\n");
  } catch {
    return "";
  }
}

function codexFilesystemBlocks(toml: string, sample: string): boolean {
  const parsed = parseToml(toml) as {
    default_permissions?: string;
    permissions?: Record<string, { filesystem?: Record<string, unknown> }>;
  };
  const profile = parsed.permissions?.[parsed.default_permissions ?? "rigswap"]?.filesystem ?? {};
  const workspace = (profile[":workspace_roots"] ?? {}) as Record<string, string>;
  const patterns = [
    ...Object.entries(profile).filter(([, value]) => value === "deny").map(([key]) => key),
    ...Object.entries(workspace).filter(([, value]) => value === "deny").map(([key]) => key),
  ];
  return patterns.some((pattern) => globMatch(pattern, sample) || globMatch(pattern, sample.replace(/^~\//, "")));
}

function globMatch(pattern: string, value: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0000/g, ".*");
  return new RegExp(`^${escaped}$`).test(value);
}

async function project(): Promise<string> {
  const root = await mkTemp("rigswap-085-r3-");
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
