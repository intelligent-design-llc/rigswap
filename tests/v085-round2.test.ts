import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import {
  claudePathMatches,
  classifyRule,
  openCodeDecision,
  parsePermissionRule,
} from "../src/permissions/enforce.js";
import { cleanupDir } from "./helpers.js";

const dirs: string[] = [];

afterEach(async () => {
  process.exitCode = 0;
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await cleanupDir(dir);
  }
});

describe("v0.8.5 round-2 permission QA", () => {
  it("1. emits OpenCode and Codex path denies that cover root and nested Claude matches", async () => {
    const root = await project();
    await mkdir(path.join(root, ".claude", "agents"), { recursive: true });
    await writeFile(
      path.join(root, ".claude", "settings.json"),
      JSON.stringify({ permissions: { deny: ["Read(.env)", "Read(**/.env)", "Read(secrets/**)"] } }),
    );
    await writeFile(path.join(root, ".claude", "agents", "reviewer.md"), "---\nname: reviewer\ntools: Read\n---\n\nReview.\n");

    expect(claudePathMatches(".env", ".env")).toBe(true);
    expect(claudePathMatches(".env", "nested/.env")).toBe(true);
    expect(claudePathMatches("secrets/**", "secrets/key.txt")).toBe(true);
    expect(claudePathMatches("secrets/**", "vendor/secrets/key.txt")).toBe(true);

    const planned = await capture(["plan", root, "--from", "claude", "--target", "opencode,codex", "--opencode-version", "v2", "--backend", "ollama", "--json"]);
    const planJson = JSON.parse(planned.stdout) as { plan?: { enforcement?: Array<{ rule: string; target: string; status: string }> } };
    for (const rule of ["Read(.env)", "Read(**/.env)", "Read(secrets/**)"]) {
      expect(planJson.plan?.enforcement?.find((item) => item.rule === rule && item.target === "opencode")?.status).toBe("ENFORCED");
      expect(planJson.plan?.enforcement?.find((item) => item.rule === rule && item.target === "codex")?.status).toBe("ENFORCED");
    }

    expect((await capture(["migrate", root, "--from", "claude", "--target", "opencode,codex", "--opencode-version", "v2", "--backend", "ollama", "--yes"])).code).toBe(0);
    const config = JSON.parse(await readFile(path.join(root, "opencode.json"), "utf8")) as {
      permissions?: Array<{ action: string; resource: string; effect: "allow" | "ask" | "deny" }>;
    };
    const rules = config.permissions ?? [];
    expect(openCodeDecision(rules, "read", ".env")).toBe("deny");
    expect(openCodeDecision(rules, "read", "nested/.env")).toBe("deny");
    expect(openCodeDecision(rules, "read", "secrets/key.txt")).toBe("deny");
    expect(openCodeDecision(rules, "read", "vendor/secrets/key.txt")).toBe("deny");
    const agent = await readFile(path.join(root, ".opencode", "agents", "reviewer.md"), "utf8");
    expect(agent).toMatch(/\*\*\/\.env/);
    const toml = await readFile(path.join(root, ".codex", "config.toml"), "utf8");
    expect(toml).toMatch(/\*\*\/\.env|\.env/);
    expect(codexFilesystemBlocks(toml, "nested/.env")).toBe(true);
    expect(codexFilesystemBlocks(toml, "vendor/secrets/key.txt")).toBe(true);
    expect(classifyRule(parsePermissionRule("Read(.env)", "deny"), "opencode").status).toBe("ENFORCED");
  });

  it("2. maps Claude /src/** as project-relative and // as absolute", async () => {
    const root = await project();
    await mkdir(path.join(root, ".claude"), { recursive: true });
    await writeFile(
      path.join(root, ".claude", "settings.json"),
      JSON.stringify({ permissions: { deny: ["Read(/src/**)", "Read(//etc/shadow)"] } }),
    );
    expect(claudePathMatches("/src/**", "src/s")).toBe(true);
    expect(claudePathMatches("/src/**", "/src/s")).toBe(false);
    const planned = await capture(["plan", root, "--from", "claude", "--target", "opencode,codex", "--opencode-version", "v2", "--backend", "ollama", "--json"]);
    const planJson = JSON.parse(planned.stdout) as { plan?: { enforcement?: Array<{ rule: string; target: string; status: string }> } };
    expect(planJson.plan?.enforcement?.find((item) => item.rule === "Read(/src/**)" && item.target === "codex")?.status).toBe("ENFORCED");
    expect((await capture(["migrate", root, "--from", "claude", "--target", "opencode,codex", "--opencode-version", "v2", "--backend", "ollama", "--yes"])).code).toBe(0);
    const toml = await readFile(path.join(root, ".codex", "config.toml"), "utf8");
    expect(toml).toContain("src/**");
    expect(toml).not.toMatch(/"\/src\/\*\*"/);
    expect(toml).toMatch(/"\/etc\/shadow"\s*=\s*"deny"/);
    expect(codexFilesystemBlocks(toml, "src/s")).toBe(true);
    const config = JSON.parse(await readFile(path.join(root, "opencode.json"), "utf8")) as {
      permissions?: Array<{ action: string; resource: string; effect: "allow" | "ask" | "deny" }>;
    };
    expect(openCodeDecision(config.permissions ?? [], "read", "src/s")).toBe("deny");
    expect((config.permissions ?? []).some((rule) => rule.resource === "/src/**")).toBe(false);
  });

  it("3. verify recomputes enforcement from current sources and the same plan path", async () => {
    const home = await mkTemp("rigswap-085-r2-home-");
    const root = path.join(home, "project");
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, "CLAUDE.md"), "# Demo\n");
    await mkdir(path.join(root, ".claude"), { recursive: true });
    await writeFile(path.join(root, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Bash(git push --force*)"] } }));
    expect((await capture(["migrate", root, "--from", "claude", "--target", "codex", "--home", home, "--backend", "ollama", "--yes"])).code).toBe(0);
    await writeFile(
      path.join(root, ".claude", "settings.json"),
      JSON.stringify({ permissions: { deny: ["Bash(git push --force*)", "Read(.env)"] } }),
    );
    const afterEdit = await capture(["verify", root, "--home", home, "--json"]);
    const edited = JSON.parse(afterEdit.stdout) as { enforcement?: Array<{ rule: string }> };
    expect(edited.enforcement?.some((item) => item.rule === "Read(.env)")).toBe(true);

    await mkdir(path.join(home, ".codex"), { recursive: true });
    await writeFile(path.join(home, ".codex", "config.toml"), 'sandbox_mode = "danger-full-access"\n');
    expect((await capture(["init", root, "--yes", "--from", "claude", "--target", "codex", "--home", home, "--backend", "ollama"])).code).toBe(0);
    expect((await capture(["sync", root, "--home", home, "--yes"])).code).toBe(0);
    const planned = await capture(["plan", root, "--from", "claude", "--target", "codex", "--home", home, "--backend", "ollama", "--json"]);
    const planJson = JSON.parse(planned.stdout) as { plan?: { enforcement?: Array<{ rule: string; status: string }> } };
    expect(planJson.plan?.enforcement?.find((item) => item.rule === "Read(.env)")?.status).toBe("PARTIAL");
    const verified = await capture(["verify", root, "--home", home, "--json"]);
    const verifyJson = JSON.parse(verified.stdout) as { enforcement?: Array<{ rule: string; status: string }> };
    expect(verifyJson.enforcement?.find((item) => item.rule === "Read(.env)")?.status).toBe("PARTIAL");
    expect((await capture(["verify", root, "--home", home, "--strict"])).code).toBe(3);

    const yaml = await readFile(path.join(root, "rigswap.yaml"), "utf8");
    await writeFile(path.join(root, "rigswap.yaml"), yaml.replace(/permissions:[\s\S]*?(?=\n[a-z]|\n$)/, ""));
    const missingKey = await capture(["verify", root, "--home", home]);
    expect(missingKey.stdout).not.toContain("no permission rules");
    expect(missingKey.stdout).toContain("Read(.env)");
    expect((await capture(["verify", root, "--home", home, "--strict"])).code).toBe(3);
  });

  it("4. normalizes Codex parent-directory patterns and never writes an invalid profile", async () => {
    const root = await project();
    await mkdir(path.join(root, ".claude"), { recursive: true });
    await writeFile(
      path.join(root, ".claude", "settings.json"),
      JSON.stringify({ permissions: { deny: ["Read(secrets/../.env)", "Read(../outside/**)"] } }),
    );
    const planned = await capture(["plan", root, "--from", "claude", "--target", "codex", "--backend", "ollama", "--json"]);
    const planJson = JSON.parse(planned.stdout) as { plan?: { enforcement?: Array<{ rule: string; status: string; note: string }> } };
    expect(planJson.plan?.enforcement?.find((item) => item.rule === "Read(../outside/**)")?.status).toBe("UNENFORCED");
    expect((await capture(["migrate", root, "--from", "claude", "--target", "codex", "--backend", "ollama", "--yes"])).code).toBe(0);
    const toml = await readFile(path.join(root, ".codex", "config.toml"), "utf8");
    expect(toml).not.toContain("..");
    expect(toml).toContain(".env");
    const parsed = parseToml(toml) as {
      permissions?: { rigswap?: { filesystem?: Record<string, unknown> } };
    };
    const filesystem = parsed.permissions?.rigswap?.filesystem ?? {};
    expect(JSON.stringify(filesystem)).not.toContain("..");
    expect(filesystem[":root"]).toBe("read");
    expect(filesystem[":workspace_roots"]).toBeTruthy();
  });

  it("isolates OpenCode version detection from PATH and parent configs", async () => {
    expect(process.env.PATH ?? "").not.toMatch(/(^|\/|\\)opencode2?$/m);
    const parent = await mkTemp("rigswap-085-r2-parent-");
    await writeFile(path.join(parent, "opencode.json"), JSON.stringify({ $schema: "https://opencode.ai/config.json", permissions: [] }));
    const root = path.join(parent, "child");
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, "CLAUDE.md"), "# Demo\n");
    const planned = await capture(["plan", root, "--from", "claude", "--target", "opencode", "--backend", "ollama"]);
    expect(planned.stdout).toMatch(/opencode: v2/);
  });
});

function codexFilesystemBlocks(toml: string, relativePath: string): boolean {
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
  return patterns.some((pattern) => globMatch(pattern, relativePath) || globMatch(pattern, `/${relativePath}`));
}

function globMatch(pattern: string, value: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0000/g, ".*");
  return new RegExp(`^${escaped}$`).test(value);
}

async function project(): Promise<string> {
  const root = await mkTemp("rigswap-085-r2-");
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
