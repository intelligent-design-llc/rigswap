import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { detectDrift } from "../src/engine/drift.js";
import { initHarness } from "../src/engine/init.js";
import { normalizePulledMarkdown, pullHarness } from "../src/engine/pull.js";
import { rollbackAll } from "../src/engine/rollback.js";
import { syncHarness } from "../src/engine/sync.js";
import { watchHarness } from "../src/engine/watch.js";
import { parseWorktreePorcelain, syncWorktrees } from "../src/engine/worktree.js";
import { verifyProject } from "../src/engine/verify.js";
import { resolveWorkspace } from "../src/engine/workspace.js";
import { emitAmp } from "../src/emitters/amp.js";
import { emitZed } from "../src/emitters/zed.js";
import { resolveHarnessManifest, resolveExtendsRef, githubToUrl } from "../src/harness/extends.js";
import { irFromManifest, parseManifest } from "../src/harness/manifest.js";
import { BACKEND_PRESETS } from "../src/mappers.js";
import { validateManifestText } from "../src/schema.js";
import { cleanupDir } from "./helpers.js";

const execFileAsync = promisify(execFile);
const dirs: string[] = [];

afterEach(async () => {
  process.exitCode = 0;
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await cleanupDir(dir);
  }
});

describe("v0.7.0 global Codex output", () => {
  it("writes ~/.codex/config.toml and ~/.codex/AGENTS.md under --home and tracks them", async () => {
    const home = await mkTemp("rigswap-global-codex-");
    await mkdir(path.join(home, ".claude"), { recursive: true });
    await mkdir(path.join(home, ".codex"), { recursive: true });
    await writeFile(path.join(home, ".claude", "CLAUDE.md"), "# User rig\n\nKeep machine configs portable.\n");
    await writeFile(path.join(home, ".codex", "config.toml"), 'model = "gpt-5"\n');
    await writeFile(path.join(home, ".codex", "AGENTS.md"), "Existing Codex notes stay here.\n");

    const initialized = await capture(["init", "--global", "--home", home, "--yes", "--preset", "portable-all"]);
    expect(initialized.code).toBe(0);
    const yamlPath = path.join(home, ".rigswap", "rigswap.yaml");
    const yaml = await readFile(yamlPath, "utf8");
    expect(yaml).toContain("codex");
    await writeFile(
      yamlPath,
      yaml.replace(
        /mcp:\n  servers: \{\}/,
        [
          "mcp:",
          "  servers:",
          "    remote:",
          "      transport: http",
          "      url: https://mcp.example.com/mcp",
          "      headers:",
          "        Authorization: Bearer ${REMOTE_TOKEN}",
          "        X-Tenant: ${TENANT_ID}",
          "    stdio:",
          "      transport: stdio",
          "      command: npx",
          "      args: ['-y', 'memory']",
        ].join("\n"),
      ),
    );

    const synced = await capture(["sync", "--global", "--home", home, "--yes"]);
    expect(synced.code).toBe(0);

    const config = await readFile(path.join(home, ".codex", "config.toml"), "utf8");
    expect(config).toContain("model_provider");
    expect(config).toContain("env_key");
    expect(config).toContain("bearer_token_env_var");
    expect(config).toContain("env_http_headers");
    expect(config).toContain("npx");
    expect(config).not.toContain('model = "gpt-5"');

    const agents = await readFile(path.join(home, ".codex", "AGENTS.md"), "utf8");
    expect(agents).toContain("<!-- rigswap:managed -->");
    expect(agents).toContain("Keep machine configs portable.");
    expect(agents).toContain("Existing Codex notes stay here.");

    const workspace = resolveWorkspace(".", { global: true, home });
    const drift = await detectDrift(home, { workspace });
    expect(drift.ok).toBe(true);
    expect(drift.files.some((file) => file.path === ".codex/config.toml" && file.status === "in-sync")).toBe(true);
    expect(drift.files.some((file) => file.path === ".codex/AGENTS.md" && file.status === "in-sync")).toBe(true);

    const verified = await verifyProject(home, { workspace });
    expect(verified.ok).toBe(true);
    expect(home.startsWith(os.tmpdir())).toBe(true);
    expect(home).not.toBe(os.homedir());
  });
});

describe("v0.7.0 rollback --all and pull blank lines", () => {
  it("rolls back every snapshot and can remove the manifest", async () => {
    const root = await mkTemp("rigswap-rollback-all-");
    const homeDir = path.join(root, "missing-home");
    await writeFile(path.join(root, "CLAUDE.md"), "# Demo\n\nHello.\n");
    await initHarness(root, { preset: "portable-all", homeDir });
    await syncHarness(root, { homeDir });
    await writeFile(path.join(root, "rigswap.yaml"), `${await readFile(path.join(root, "rigswap.yaml"), "utf8")}\n`);
    await syncHarness(root, { homeDir });

    const rolled = await capture(["rollback", "--all", "--path", root, "--yes"]);
    expect(rolled.code).toBe(0);
    expect(rolled.stdout).toMatch(/Rolled back \d+ snapshot/);

    await initHarness(root, { preset: "portable-all", homeDir, force: true });
    await syncHarness(root, { homeDir });
    const reset = await rollbackAll(root, { removeManifest: true });
    expect(reset.removedManifest).toBe(true);
    await expect(readFile(path.join(root, "rigswap.yaml"), "utf8")).rejects.toThrow();
  });

  it("collapses redundant blank lines when pulling AGENTS.md edits", async () => {
    expect(normalizePulledMarkdown("Hello\n\n\n\nWorld\n")).toBe("Hello\n\nWorld");

    const root = await mkTemp("rigswap-pull-blanks-");
    const homeDir = path.join(root, "missing-home");
    await writeFile(path.join(root, "CLAUDE.md"), "# Demo\n\nHello world.\n\nMore text.\n");
    await initHarness(root, { preset: "open-source", homeDir });
    await syncHarness(root, { homeDir });
    const agentsPath = path.join(root, "AGENTS.md");
    const original = await readFile(agentsPath, "utf8");
    await writeFile(agentsPath, original.replace("Hello world.\n", "Hello world.\n\n\n\n"));
    await pullHarness(resolveWorkspace(root, { home: homeDir }), { yes: true });
    const yaml = await readFile(path.join(root, "rigswap.yaml"), "utf8");
    expect(yaml).not.toMatch(/Hello world\.\n(?:\s*\n){3,}/);
    await syncHarness(root, { homeDir, force: true });
    const again = await readFile(agentsPath, "utf8");
    await writeFile(agentsPath, again.replace("Hello world.\n", "Hello pulled.\n\n\n"));
    await pullHarness(resolveWorkspace(root, { home: homeDir }), { yes: true });
    const yaml2 = await readFile(path.join(root, "rigswap.yaml"), "utf8");
    expect(yaml2).toContain("Hello pulled.");
    expect(yaml2).not.toMatch(/\n{4,}/);
  });
});

describe("v0.7.0 default model aliases", () => {
  it("keeps reasoning, coder, and fast defaults distinct", () => {
    for (const backend of ["llama-swap", "ollama", "openrouter"] as const) {
      const models = BACKEND_PRESETS[backend].models;
      expect(models["local-reasoning"]).not.toBe(models["local-coder"]);
      expect(models["local-coder"]).not.toBe(models["local-fast"]);
      expect(models["local-reasoning"]).not.toBe(models["local-fast"]);
    }
    expect(BACKEND_PRESETS.litellm.models["local-reasoning"]).toBe("local-reasoning");
    expect(BACKEND_PRESETS.litellm.models["local-coder"]).toBe("local-coder");
    expect(BACKEND_PRESETS.litellm.models["local-fast"]).toBe("local-fast");
  });
});

describe("v0.7.0 remote extends", () => {
  it("parses github slash and colon refs, npm refs, and rejects insecure http", () => {
    expect(githubToUrl("github:acme/base")).toContain("/acme/base/main/rigswap.yaml");
    expect(githubToUrl("github:acme/shared-rig@v1:rigs/team.yaml")).toContain("/acme/shared-rig/v1/rigs/team.yaml");
    expect(githubToUrl("github:acme/shared-rig/rigs/team.yaml")).toContain("/acme/shared-rig/main/rigs/team.yaml");
    expect(githubToUrl("github:acme/shared-rig@v2/rigs/team.yaml")).toContain("/acme/shared-rig/v2/rigs/team.yaml");
    const npm = resolveExtendsRef("npm:@acme/shared-rig/packs/team.yaml", "/repo/rigswap.yaml", "/repo");
    expect(npm.kind).toBe("npm-file");
    expect(npm.location).toBe(path.join("/repo", "node_modules", "@acme", "shared-rig", "packs", "team.yaml"));
    expect(() => resolveExtendsRef("http://example.com/rigswap.yaml", "/repo/rigswap.yaml", "/repo")).toThrow(/insecure/i);
    expect(resolveExtendsRef("http://127.0.0.1:9/rigswap.yaml", "/repo/rigswap.yaml", "/repo").kind).toBe("url");
  });

  it("resolves mocked https and github parents without live network calls", async () => {
    const root = await mkTemp("rigswap-remote-extends-");
    const bodies: Record<string, string> = {
      "https://example.com/org/rigswap.yaml": "version: 1\ninstructions: From HTTPS\ntargets: [agents-md]\npreset: portable-all\n",
      "https://raw.githubusercontent.com/acme/base/main/rigswap.yaml":
        "version: 1\ninstructions: From GitHub\ntargets: [agents-md]\npreset: portable-all\n",
    };
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      const body = bodies[url];
      if (!body) {
        return new Response("missing", { status: 404 });
      }
      return new Response(body, { status: 200, headers: { "content-type": "text/yaml" } });
    };
    await writeFile(
      path.join(root, "rigswap.yaml"),
      "version: 1\nextends:\n  - github:acme/base\n  - https://example.com/org/rigswap.yaml\ninstructions: Local wins\ntargets: [agents-md]\npreset: portable-all\n",
    );
    const resolved = await resolveHarnessManifest(await readFile(path.join(root, "rigswap.yaml"), "utf8"), {
      root,
      manifestPath: path.join(root, "rigswap.yaml"),
      fetchImpl,
    });
    expect(resolved.resolved.instructions).toBe("Local wins");
    const offline = await resolveHarnessManifest(await readFile(path.join(root, "rigswap.yaml"), "utf8"), {
      root,
      manifestPath: path.join(root, "rigswap.yaml"),
      offline: true,
    });
    expect(offline.resolved.instructions).toBe("Local wins");
  });

  it("loads npm packs from node_modules and rejects inherited schema or secret problems", async () => {
    const root = await mkTemp("rigswap-npm-extends-");
    const packDir = path.join(root, "node_modules", "shared-rig");
    await mkdir(packDir, { recursive: true });
    await writeFile(
      path.join(packDir, "rigswap.yaml"),
      "version: 1\ninstructions: From npm pack\ntargets: [agents-md]\npreset: portable-all\n",
    );
    await writeFile(
      path.join(root, "rigswap.yaml"),
      "version: 1\nextends: npm:shared-rig\ninstructions: Local npm child\ntargets: [agents-md]\npreset: portable-all\n",
    );
    const resolved = await resolveHarnessManifest(await readFile(path.join(root, "rigswap.yaml"), "utf8"), {
      root,
      manifestPath: path.join(root, "rigswap.yaml"),
      offline: true,
    });
    expect(resolved.resolved.instructions).toBe("Local npm child");

    await writeFile(path.join(packDir, "rigswap.yaml"), "version: 1\nnotARealField: true\n");
    const invalid = await resolveHarnessManifest(await readFile(path.join(root, "rigswap.yaml"), "utf8"), {
      root,
      manifestPath: path.join(root, "rigswap.yaml"),
      offline: true,
    });
    expect(invalid.findings.some((finding) => finding.id === "inherited-invalid-schema")).toBe(true);

    await writeFile(
      path.join(packDir, "rigswap.yaml"),
      "version: 1\ninstructions: token sk-ant-fakeSecretValueForRedactionTests99\n",
    );
    const secret = await resolveHarnessManifest(await readFile(path.join(root, "rigswap.yaml"), "utf8"), {
      root,
      manifestPath: path.join(root, "rigswap.yaml"),
      offline: true,
    });
    expect(secret.findings.some((finding) => finding.id === "inherited-secret")).toBe(true);
  });

  it("accepts zed and amp targets in the schema", async () => {
    expect(await validateManifestText("version: 1\ntargets: [zed, amp]\n")).toEqual([]);
    expect(await validateManifestText("version: 1\nextends: github:acme/base/rigs/team.yaml\n")).toEqual([]);
    expect(await validateManifestText("version: 1\nextends: npm:shared-rig\n")).toEqual([]);
  });
});

describe("v0.7.0 watch", () => {
  it("syncs once through the exported watcher controller", async () => {
    const root = await mkTemp("rigswap-watch-");
    const homeDir = path.join(root, "missing-home");
    await writeFile(path.join(root, "CLAUDE.md"), "# Watch demo\n\nStay portable.\n");
    await initHarness(root, { preset: "portable-all", homeDir });
    const result = await watchHarness(root, {
      workspace: resolveWorkspace(root, { home: homeDir }),
      once: true,
    });
    expect(result.stopped).toBe(true);
    expect(await readFile(path.join(root, "AGENTS.md"), "utf8")).toContain("Stay portable.");

    const cli = await capture(["watch", root, "--once", "--home", homeDir]);
    expect(cli.code).toBe(0);
  });

  it("pulls AGENTS.md edits before syncing when --pull is set", async () => {
    const root = await mkTemp("rigswap-watch-pull-");
    const homeDir = path.join(root, "missing-home");
    await writeFile(path.join(root, "CLAUDE.md"), "# Watch pull\n\nOriginal instruction.\n");
    await initHarness(root, { preset: "portable-all", homeDir });
    await syncHarness(root, { homeDir });
    const agentsPath = path.join(root, "AGENTS.md");
    await writeFile(agentsPath, (await readFile(agentsPath, "utf8")).replace("Original instruction.", "Pulled from watch."));
    await watchHarness(root, {
      workspace: resolveWorkspace(root, { home: homeDir }),
      once: true,
      pull: true,
    });
    expect(await readFile(path.join(root, "rigswap.yaml"), "utf8")).toContain("Pulled from watch.");
    expect(await readFile(agentsPath, "utf8")).toContain("Pulled from watch.");
  });
});

describe("v0.7.0 Zed, Amp, and worktrees", () => {
  it("emits Zed .rules and settings while preserving unrelated keys", async () => {
    const root = await mkTemp("rigswap-zed-");
    await mkdir(path.join(root, ".zed"), { recursive: true });
    await writeFile(path.join(root, ".rules"), "Keep my Zed notes.\n");
    await writeFile(
      path.join(root, ".zed", "settings.json"),
      `${JSON.stringify({ theme: "one-dark", context_servers: { old: { command: "noop" } } }, null, 2)}\n`,
    );
    const ir = irFromManifest(
      parseManifest(
        [
          "version: 1",
          "instructions: Use TypeScript.",
          "mcp:",
          "  servers:",
          "    memory:",
          "      transport: stdio",
          "      command: npx",
          "      args: ['-y', 'memory']",
          "      env:",
          "        MEMORY_TOKEN: ${MEMORY_TOKEN}",
          "targets: [zed]",
          "preset: portable-all",
          "",
        ].join("\n"),
      ),
      root,
      path.join(root, "missing-home"),
    );
    const emitted = await emitZed(ir);
    const rules = emitted.files.find((file) => file.path === ".rules");
    const settings = emitted.files.find((file) => file.path === ".zed/settings.json");
    expect(rules?.content).toContain("<!-- rigswap:managed -->");
    expect(rules?.content).toContain("Keep my Zed notes.");
    expect(settings?.content).toContain("theme");
    expect(settings?.content).toContain("${MEMORY_TOKEN}");
    expect(settings?.content).toContain("memory");
  });

  it("emits Amp settings and shares AGENTS.md through sync", async () => {
    const root = await mkTemp("rigswap-amp-");
    const homeDir = path.join(root, "missing-home");
    await mkdir(path.join(root, ".amp"), { recursive: true });
    await writeFile(
      path.join(root, ".amp", "settings.json"),
      `${JSON.stringify({ "amp.theme": "dark" }, null, 2)}\n`,
    );
    await writeFile(
      path.join(root, "rigswap.yaml"),
      [
        "version: 1",
        "instructions: Amp project instructions.",
        "mcp:",
        "  servers:",
        "    docs:",
        "      transport: http",
        "      url: https://mcp.example.com/mcp",
        "      headers:",
        "        Authorization: Bearer ${DOCS_TOKEN}",
        "targets: [agents-md, amp]",
        "preset: portable-all",
        "",
      ].join("\n"),
    );
    await syncHarness(root, { homeDir });
    const settings = await readFile(path.join(root, ".amp", "settings.json"), "utf8");
    expect(settings).toContain("amp.mcpServers");
    expect(settings).toContain("amp.theme");
    expect(settings).toContain("${DOCS_TOKEN}");
    expect(await readFile(path.join(root, "AGENTS.md"), "utf8")).toContain("Amp project instructions.");

    const ir = irFromManifest(parseManifest(await readFile(path.join(root, "rigswap.yaml"), "utf8")), root, homeDir);
    const emitted = await emitAmp(ir);
    expect(emitted.files[0]?.path).toBe(".amp/settings.json");
  });

  it("syncs the canonical harness into sibling git worktrees", async () => {
    const root = await mkTemp("rigswap-worktree-main-");
    const sibling = await mkTemp("rigswap-worktree-sib-");
    await cleanupDir(sibling);
    const homeDir = path.join(root, "missing-home");
    await writeFile(path.join(root, "CLAUDE.md"), "# Worktree demo\n\nStay in sync.\n");
    await git(root, ["init"]);
    await git(root, ["config", "user.email", "rigswap@example.com"]);
    await git(root, ["config", "user.name", "rigswap"]);
    await git(root, ["add", "CLAUDE.md"]);
    await git(root, ["commit", "-m", "init"]);
    await initHarness(root, { preset: "portable-all", homeDir });
    await git(root, ["worktree", "add", sibling, "-b", "feature"]);

    const porcelain = [
      `worktree ${root}`,
      "HEAD 123",
      "branch refs/heads/main",
      "",
      `worktree ${sibling}`,
      "HEAD 456",
      "branch refs/heads/feature",
      "",
    ].join("\n");
    expect(parseWorktreePorcelain(porcelain)).toEqual([path.resolve(root), path.resolve(sibling)]);

    const synced = await syncWorktrees(root, { homeDir });
    expect(synced.worktrees.length).toBeGreaterThanOrEqual(2);
    expect(await readFile(path.join(sibling, "rigswap.yaml"), "utf8")).toContain("Stay in sync.");
    expect(await readFile(path.join(sibling, "AGENTS.md"), "utf8")).toContain("Stay in sync.");
    expect(await readFile(path.join(sibling, ".codex", "config.toml"), "utf8")).toContain("model_provider");

    const cli = await capture(["worktree", "sync", root, "--yes", "--home", homeDir]);
    expect(cli.code).toBe(0);
    const viaSync = await capture(["sync", root, "--worktrees", "--yes", "--home", homeDir]);
    expect(viaSync.code).toBe(0);
  });
});

async function mkTemp(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function git(cwd: string, args: string[]): Promise<void> {
  await execFileAsync("git", args, { cwd, windowsHide: true });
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
