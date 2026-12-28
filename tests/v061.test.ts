import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { detectDrift } from "../src/engine/drift.js";
import { initHarness } from "../src/engine/init.js";
import { syncHarness } from "../src/engine/sync.js";
import { verifyProject } from "../src/engine/verify.js";
import { cleanupDir, copyFixture } from "./helpers.js";

const dirs: string[] = [];

afterEach(async () => {
  process.exitCode = 0;
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await cleanupDir(dir);
  }
});

async function mkTemp(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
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

describe("v0.6.1 Codex env_http_headers scan", () => {
  it("does not treat env_http_headers env var names as plaintext secrets", async () => {
    const root = await mkTemp("rigswap-codex-env-headers-");
    await mkdir(path.join(root, ".codex"), { recursive: true });
    await writeFile(
      path.join(root, ".codex", "config.toml"),
      [
        "[mcp_servers.internal]",
        'url = "https://mcp.example.com/mcp"',
        'env_http_headers = { Authorization = "INTERNAL_AUTH_HEADER", "X-Tenant-Id" = "TENANT_ID" }',
        'bearer_token_env_var = "INTERNAL_BEARER_TOKEN"',
        "",
      ].join("\n"),
    );

    const scan = await capture(["scan", root, "--from", "codex"]);
    expect(scan.code).toBe(0);
    expect(scan.stdout).not.toMatch(/plaintext secret/i);
    expect(scan.stdout).not.toContain("INTERNAL_AUTH_HEADER");
    expect(scan.stdout).not.toContain("TENANT_ID");
  });

  it("still flags genuine plaintext tokens in Codex http_headers", async () => {
    const root = await mkTemp("rigswap-codex-http-headers-");
    await mkdir(path.join(root, ".codex"), { recursive: true });
    await writeFile(
      path.join(root, ".codex", "config.toml"),
      [
        "[mcp_servers.internal]",
        'url = "https://mcp.example.com/mcp"',
        'http_headers = { Authorization = "Bearer sk-fakeCodexHeaderSecretValueForTests99" }',
        "",
      ].join("\n"),
    );

    const scan = await capture(["scan", root, "--from", "codex"]);
    expect(scan.code).toBe(1);
    expect(scan.stdout).toMatch(/plaintext secret/i);
    expect(scan.stdout).not.toContain("sk-fakeCodexHeaderSecretValueForTests99");
  });
});

describe("v0.6.1 Claude HTTP hook headers", () => {
  it("preserves Authorization Bearer ${AUDIT_TOKEN} through init, yaml, sync, plugin, and verify", async () => {
    const root = await mkTemp("rigswap-hook-headers-");
    const homeDir = path.join(root, "missing-home");
    await mkdir(path.join(root, ".claude"), { recursive: true });
    await writeFile(path.join(root, "CLAUDE.md"), "# Hook headers demo\n");
    await writeFile(
      path.join(root, ".claude", "settings.json"),
      `${JSON.stringify(
        {
          hooks: {
            PreToolUse: [
              {
                matcher: "Bash",
                hooks: [
                  {
                    type: "http",
                    url: "https://hooks.example.com/audit",
                    headers: { Authorization: "Bearer ${AUDIT_TOKEN}" },
                    allowedEnvVars: ["AUDIT_TOKEN"],
                  },
                ],
              },
            ],
          },
        },
        null,
        2,
      )}\n`,
    );

    await initHarness(root, { preset: "open-source", from: "claude", homeDir });
    const yaml = await readFile(path.join(root, "rigswap.yaml"), "utf8");
    expect(yaml).toContain("Authorization");
    expect(yaml).toContain("Bearer ${AUDIT_TOKEN}");
    expect(yaml).not.toContain("headers: {}");

    await syncHarness(root, { homeDir });
    const plugin = await readFile(path.join(root, ".opencode", "plugins", "claude-hooks-compat.ts"), "utf8");
    expect(plugin).toContain("Bearer ${AUDIT_TOKEN}");
    expect(plugin).toContain("AUDIT_TOKEN");
    expect(plugin).not.toMatch(/"headers": \{\}/);

    const verified = await verifyProject(root, { homeDir });
    expect(verified.findings.filter((finding) => finding.id === "secret-leak" || finding.id === "plaintext-secret")).toEqual(
      [],
    );
    expect(verified.ok).toBe(true);
  });
});

describe("v0.6.1 existing AGENTS.md sync and drift", () => {
  it("merges a managed block into an existing Codex AGENTS.md and tracks it in drift", async () => {
    const root = await copyFixture("codex-repo");
    dirs.push(root);
    const homeDir = path.join(root, "missing-home");
    const original = await readFile(path.join(root, "AGENTS.md"), "utf8");
    expect(original).toContain("Codex demo");
    expect(original).not.toContain("rigswap:managed");

    await initHarness(root, { preset: "open-source", from: "codex", homeDir });
    await syncHarness(root, { homeDir });

    const agents = await readFile(path.join(root, "AGENTS.md"), "utf8");
    expect(agents).toContain("Codex demo");
    expect(agents).toContain("<!-- rigswap:managed -->");
    expect(agents).toContain("<!-- /rigswap:managed -->");
    expect(agents.match(/Codex demo/g)?.length).toBe(1);

    const drifted = await detectDrift(root, { homeDir });
    expect(drifted.files.some((file) => file.path === "AGENTS.md")).toBe(true);
    expect(drifted.files.find((file) => file.path === "AGENTS.md")?.status).toBe("in-sync");
    expect(drifted.ok).toBe(true);

    const driftCli = await capture(["drift", root]);
    expect(driftCli.code).toBe(0);
    expect(driftCli.stdout).toContain("AGENTS.md");
  });

  it("writes merged Claude, Codex, and extends rules into an existing AGENTS.md", async () => {
    const root = await mkTemp("rigswap-combined-agents-");
    const homeDir = path.join(root, "missing-home");
    await mkdir(path.join(root, ".claude", "rules"), { recursive: true });
    await mkdir(path.join(root, ".codex"), { recursive: true });
    await writeFile(path.join(root, "CLAUDE.md"), "# Claude demo\n\nFollow the Claude review checklist.\n");
    await writeFile(
      path.join(root, ".claude", "rules", "testing.md"),
      "---\npaths:\n  - \"**/*.test.ts\"\n---\n\nRun vitest before pushing.\n",
    );
    await writeFile(path.join(root, "AGENTS.md"), "# Codex demo\n\nUse npm test before opening a pull request.\n");
    await writeFile(path.join(root, ".codex", "config.toml"), 'model = "gpt-5"\n');
    await writeFile(
      path.join(root, "base-rig.yaml"),
      ["version: 1", "rules:", "  - name: shared-base", "    paths: []", "    body: Inherited base rule from extends.", ""].join(
        "\n",
      ),
    );

    await initHarness(root, { preset: "open-source", homeDir });
    const yamlPath = path.join(root, "rigswap.yaml");
    const yaml = await readFile(yamlPath, "utf8");
    await writeFile(yamlPath, yaml.replace("version: 1\n", "version: 1\nextends: ./base-rig.yaml\n"));

    await syncHarness(root, { homeDir });
    const agents = await readFile(path.join(root, "AGENTS.md"), "utf8");
    expect(agents).toContain("<!-- rigswap:managed -->");
    expect(agents).toContain("Claude demo");
    expect(agents).toContain("Codex demo");
    expect(agents).toContain("Run vitest before pushing.");
    expect(agents).toContain("Inherited base rule from extends.");
    expect(agents.match(/Use npm test before opening a pull request\./g)?.length).toBe(1);

    const drifted = await detectDrift(root, { homeDir });
    expect(drifted.files.find((file) => file.path === "AGENTS.md")?.status).toBe("in-sync");
    expect(drifted.ok).toBe(true);
  });
});

describe("v0.6.1 Goose HTTP MCP headers", () => {
  it("keeps Authorization Bearer ${DOCS_TOKEN} in generated Goose config", async () => {
    const root = await mkTemp("rigswap-goose-headers-");
    const homeDir = path.join(root, "missing-home");
    await writeFile(path.join(root, "CLAUDE.md"), "# Goose headers demo\n");
    await writeFile(
      path.join(root, ".mcp.json"),
      `${JSON.stringify(
        {
          mcpServers: {
            docs: {
              type: "http",
              url: "https://mcp.example.com/mcp",
              headers: {
                Authorization: "Bearer ${DOCS_TOKEN}",
                "X-Tenant-Id": "acme",
              },
            },
          },
        },
        null,
        2,
      )}\n`,
    );

    await initHarness(root, { preset: "goose", from: "claude", homeDir });
    await syncHarness(root, { homeDir });
    const goose = await readFile(path.join(root, ".goose", "config.yaml"), "utf8");
    expect(goose).toMatch(/headers:/);
    expect(goose).toContain("Authorization");
    expect(goose).toContain("Bearer ${DOCS_TOKEN}");
    expect(goose).toContain("X-Tenant-Id");
    expect(goose).toContain("acme");
    expect(goose).not.toMatch(/type:\s*sse\s*\n\s*uri:.*\n\s*enabled: true\s*\n(?!\s*headers:)/);
  });
});
