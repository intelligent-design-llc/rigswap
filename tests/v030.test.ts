import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { migratePlan } from "../src/engine/migrate.js";
import { planMigration } from "../src/engine/plan.js";
import { rollbackMigration } from "../src/engine/rollback.js";
import { scanProject } from "../src/engine/scan.js";
import { verifyProject } from "../src/engine/verify.js";
import { cleanupDir, copyFixture } from "./helpers.js";

const execFileAsync = promisify(execFile);
const dirs: string[] = [];
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tscBin = path.join(repoRoot, "node_modules", "typescript", "bin", "tsc");

afterEach(async () => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await cleanupDir(dir);
  }
});

async function planned(
  root: string,
  options: { target?: string; preset?: "portable-all" | "cursor" | "aider" | "windsurf"; opencodeVersion?: "v1" | "v2" } = {},
) {
  const scan = await scanProject(root, "repo");
  return planMigration(scan, {
    preset: options.preset ?? "portable-all",
    backend: "llama-swap",
    opencodeVersion: options.opencodeVersion ?? "v2",
    pathEnv: "",
    ...(options.target ? { target: options.target } : {}),
  });
}

async function compilePlugin(pluginPath: string, compiledDir: string): Promise<void> {
  await execFileAsync(
    process.execPath,
    [
      tscBin,
      "--strict",
      "--noEmit",
      "--target",
      "ES2022",
      "--module",
      "NodeNext",
      "--moduleResolution",
      "NodeNext",
      "--skipLibCheck",
      "--types",
      "node",
      pluginPath,
    ],
    { cwd: repoRoot },
  );
  await execFileAsync(
    process.execPath,
    [
      tscBin,
      "--target",
      "ES2022",
      "--module",
      "NodeNext",
      "--moduleResolution",
      "NodeNext",
      "--skipLibCheck",
      "--types",
      "node",
      "--outDir",
      compiledDir,
      pluginPath,
    ],
    { cwd: repoRoot },
  );
}

describe("v0.3.0 npm trusted publishing", () => {
  it("ships an OIDC publish workflow and matching repository metadata", async () => {
    const workflow = await readFile(path.join(repoRoot, ".github/workflows/publish.yml"), "utf8");
    expect(workflow).toContain("v*.*.*");
    expect(workflow).toContain("workflow_dispatch");
    expect(workflow).toContain("id-token: write");
    expect(workflow).toContain("contents: read");
    expect(workflow).toContain("npm ci");
    expect(workflow).toContain("npm run build");
    expect(workflow).toContain("npm test");
    expect(workflow).toContain("npm publish --provenance --access public");
    expect(workflow).not.toContain("NPM_TOKEN");
    const pkg = JSON.parse(await readFile(path.join(repoRoot, "package.json"), "utf8")) as {
      version: string;
      repository: { url: string };
    };
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pkg.repository.url).toContain("https://github.com/intelligent-design-llc/rigswap");
    const readme = await readFile(path.join(repoRoot, "README.md"), "utf8");
    expect(readme).toContain("Trusted Publishing");
    expect(readme).toContain("publish.yml");
  });
});

describe("v0.3.0 Claude HTTP and prompt hooks", () => {
  it("executes HTTP PreToolUse hooks and blocks on 4xx or deny JSON", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    const received: unknown[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk as Buffer));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { tool_input?: { command?: string } };
        received.push({ headers: req.headers, body });
        if (body.tool_input?.command?.includes("forbidden")) {
          res.writeHead(403, { "content-type": "application/json" });
          res.end(JSON.stringify({ decision: "deny", reason: "blocked by policy" }));
          return;
        }
        if (body.tool_input?.command?.includes("deny-json")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ permissionDecision: "deny", reason: "json deny" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    process.env.HOOK_TOKEN = "runtime-token";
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
                    url: `http://127.0.0.1:${port}/hook`,
                    timeout: 5,
                    headers: { Authorization: "Bearer $HOOK_TOKEN" },
                    allowedEnvVars: ["HOOK_TOKEN"],
                  },
                ],
              },
            ],
            SessionStart: [{ hooks: [{ type: "command", command: "node -e \"process.exit(0)\"" }] }],
            UserPromptSubmit: [{ hooks: [{ type: "prompt", prompt: "Allow this prompt? $ARGUMENTS" }] }],
            Stop: [{ hooks: [{ type: "command", command: "node -e \"process.exit(0)\"" }] }],
            Notification: [{ hooks: [{ type: "command", command: "node -e \"process.exit(0)\"" }] }],
            SubagentStop: [{ hooks: [{ type: "command", command: "node -e \"process.exit(0)\"" }] }],
          },
        },
        null,
        2,
      )}\n`,
    );

    try {
      const plan = await planned(root, { opencodeVersion: "v1" });
      const pluginSource = plan.files.find((file) => file.path === ".opencode/plugins/claude-hooks-compat.ts")?.content ?? "";
      expect(pluginSource).toContain("[PARTIAL]");
      expect(pluginSource).toContain("runHttpHook");
      expect(pluginSource).toContain("evaluatePromptHook");
      expect(pluginSource).toContain("SessionStart");
      expect(pluginSource).toMatch(/^export default /m);
      expect(pluginSource).not.toMatch(/^export (async )?function /m);
      expect(plan.findings.some((finding) => finding.id === "partial-prompt-hook")).toBe(true);

      await migratePlan(plan, { dryRun: false });
      const pluginPath = path.join(root, ".opencode/plugins/claude-hooks-compat.ts");
      const compiledDir = path.join(root, ".opencode/plugins");
      await compilePlugin(pluginPath, compiledDir);
      const imported = (await import(pathToFileURL(path.join(compiledDir, "claude-hooks-compat.js")).href)) as {
        default: () => Promise<{
          "tool.execute.before": (input: { tool: string }, output: { args: unknown }) => Promise<void>;
        }>;
      };
      process.env.CLAUDE_PROJECT_DIR = root;
      const plugin = await imported.default();
      await expect(
        plugin["tool.execute.before"]({ tool: "bash" }, { args: { command: "git status" } }),
      ).resolves.toBeUndefined();
      await expect(
        plugin["tool.execute.before"]({ tool: "bash" }, { args: { command: "forbidden" } }),
      ).rejects.toThrow(/blocked by policy|403|HTTP hook/i);
      await expect(
        plugin["tool.execute.before"]({ tool: "bash" }, { args: { command: "deny-json" } }),
      ).rejects.toThrow(/json deny|blocked/i);
      expect(received.length).toBeGreaterThan(0);
      expect(JSON.stringify(received[0])).toContain("Bearer runtime-token");
      expect(pluginSource).not.toContain("runtime-token");
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    }
  });

  it("keeps V2 default-export plugin shape for HTTP hooks", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    await writeFile(
      path.join(root, ".claude", "settings.json"),
      `${JSON.stringify(
        {
          hooks: {
            PreToolUse: [
              {
                matcher: "Bash",
                hooks: [{ type: "http", url: "https://hooks.example.com/pre" }],
              },
            ],
          },
        },
        null,
        2,
      )}\n`,
    );
    const plan = await planned(root, { opencodeVersion: "v2" });
    const plugin = plan.files.find((file) => file.path === ".opencode/plugins/claude-hooks-compat.ts")?.content ?? "";
    expect(plugin).toContain('id: "rigswap-claude-hooks-compat"');
    expect(plugin).toContain("execute.before");
    expect(plugin).toMatch(/^export default /m);
    expect([...plugin.matchAll(/^export\s+(?!default\b).+$/gm)]).toEqual([]);
  });
});

describe("v0.3.0 Cursor Aider Windsurf adapters", () => {
  it("emits Cursor, Aider, and Windsurf files, verifies, and rolls back", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    const originalClaude = await readFile(path.join(root, "CLAUDE.md"), "utf8");
    const plan = await planned(root, { target: "agents-md,cursor,aider,windsurf" });
    const destinations = plan.files.map((file) => file.path);
    expect(destinations).toContain(".cursor/rules/project.mdc");
    expect(destinations).toContain(".cursor/rules/testing.mdc");
    expect(destinations).toContain(".cursor/mcp.json");
    expect(destinations).toContain(".cursor/commands/review.md");
    expect(destinations).toContain("CONVENTIONS.md");
    expect(destinations).toContain(".aider.conf.yml");
    expect(destinations).toContain(".windsurf/rules/project.md");
    expect(destinations).toContain(".windsurf/mcp_config.json");
    expect(destinations).not.toContain("opencode.json");

    const cursorRule = plan.files.find((file) => file.path === ".cursor/rules/testing.mdc")?.content ?? "";
    expect(cursorRule).toContain("globs:");
    expect(cursorRule).toContain("alwaysApply: false");
    const cursorMcp = plan.files.find((file) => file.path === ".cursor/mcp.json")?.content ?? "";
    expect(cursorMcp).toContain("${env:GITHUB_TOKEN}");
    expect(cursorMcp).toContain("${env:DOCS_TOKEN}");
    expect(cursorMcp).not.toContain("sk-ant-fakeSecretValueForRedactionTests99");
    const aider = plan.files.find((file) => file.path === ".aider.conf.yml")?.content ?? "";
    expect(aider).toContain("CONVENTIONS.md");
    expect(aider).toContain("AGENTS.md");
    expect(aider).toContain("openai/local-coder");
    const windsurf = plan.files.find((file) => file.path === ".windsurf/rules/testing.md")?.content ?? "";
    expect(windsurf).toContain("trigger: glob");

    const portable = await planned(root);
    expect(portable.targets).toEqual(["agents-md", "opencode", "codex", "litellm"]);
    expect(portable.files.some((file) => file.path === ".cursor/mcp.json")).toBe(false);

    const migrated = await migratePlan(plan, { dryRun: false });
    expect(await readFile(path.join(root, "CLAUDE.md"), "utf8")).toBe(originalClaude);
    const verify = await verifyProject(root);
    expect(verify.ok).toBe(true);
    const rollback = await rollbackMigration(root, migrated.backupId);
    expect(rollback.removed).toContain(".cursor/mcp.json");
    await expect(readFile(path.join(root, ".cursor/mcp.json"), "utf8")).rejects.toThrow();
    expect(await readFile(path.join(root, "CLAUDE.md"), "utf8")).toBe(originalClaude);
  });

  it("flags oversized Windsurf rules during scan", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    await mkdir(path.join(root, ".claude", "rules"), { recursive: true });
    await writeFile(path.join(root, ".claude", "rules", "huge.md"), `${"x".repeat(12_001)}\n`);
    const scan = await scanProject(root, "repo");
    expect(scan.findings.some((finding) => finding.id === "windsurf-rule-size")).toBe(true);
  });
});

describe("v0.3.0 MCP transports and auth", () => {
  it("maps SSE, streamable-http, headers, cwd, and project overrides without leaking secrets", async () => {
    const home = await mkdtempHome();
    dirs.push(home);
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    await writeFile(
      path.join(root, ".mcp.json"),
      `${JSON.stringify(
        {
          mcpServers: {
            sseDocs: {
              type: "sse",
              url: "https://mcp.example.com/sse?token=${SSE_TOKEN}",
              headers: { Authorization: "Bearer ${SSE_TOKEN}", "X-Trace": "abc" },
            },
            streamDocs: {
              type: "streamable-http",
              url: "https://mcp.example.com/mcp",
              headers: { Authorization: "Bearer ${STREAM_TOKEN}" },
              oauth: { clientId: "${OAUTH_CLIENT_ID}" },
            },
            localDb: {
              command: "npx",
              args: ["-y", "db-mcp"],
              cwd: "/tmp/db",
              env: { DB_TOKEN: "${DB_TOKEN}" },
            },
            leakyHeader: {
              type: "http",
              url: "https://mcp.example.com/mcp",
              headers: { Authorization: "Bearer sk-ant-fakeSecretValueForRedactionTests99" },
            },
          },
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(
      path.join(home, ".claude.json"),
      `${JSON.stringify(
        {
          mcpServers: {
            sseDocs: { type: "http", url: "https://global.example/mcp" },
          },
          projects: {
            [root]: {
              mcpServers: {
                sseDocs: {
                  type: "sse",
                  url: "https://project.example/sse",
                  headers: { Authorization: "Bearer ${PROJECT_TOKEN}" },
                },
              },
            },
          },
        },
        null,
        2,
      )}\n`,
    );

    const scan = await scanProject(root, "all", home);
    const sse = scan.ir.mcpServers.find((server) => server.id === "sseDocs");
    expect(sse?.url).toBe("https://project.example/sse");
    expect(sse?.transport).toBe("sse");
    expect(scan.ir.mcpServers.find((server) => server.id === "streamDocs")?.transport).toBe("streamable-http");
    expect(scan.findings.some((finding) => finding.id === "plaintext-secret")).toBe(true);
    expect(scan.findings.every((finding) => !finding.message.includes("sk-ant-fakeSecretValueForRedactionTests99"))).toBe(
      true,
    );

    const plan = await planMigration(scan, {
      preset: "portable-all",
      backend: "llama-swap",
      target: "opencode,codex,cursor,windsurf",
      opencodeVersion: "v2",
      pathEnv: "",
    });
    const opencode = plan.files.find((file) => file.path === "opencode.json")?.content ?? "";
    expect(opencode).toContain("https://project.example/sse");
    expect(opencode).toContain("{env:PROJECT_TOKEN}");
    expect(opencode).toContain("{env:STREAM_TOKEN}");
    expect(opencode).toContain("{env:OAUTH_CLIENT_ID}");
    expect(opencode).toContain("/tmp/db");
    expect(opencode).not.toContain("sk-ant-fakeSecretValueForRedactionTests99");
    const codex = plan.files.find((file) => file.path === ".codex/config.toml")?.content ?? "";
    expect(codex).toContain("https://project.example/sse");
    expect(codex).toContain('cwd = "/tmp/db"');
    expect(codex).not.toContain("sk-ant-fakeSecretValueForRedactionTests99");
    const cursor = plan.files.find((file) => file.path === ".cursor/mcp.json")?.content ?? "";
    expect(cursor).toContain("${env:PROJECT_TOKEN}");
    const windsurf = plan.files.find((file) => file.path === ".windsurf/mcp_config.json")?.content ?? "";
    expect(windsurf).toContain("serverUrl");
    expect(windsurf).toContain("${env:STREAM_TOKEN}");

    await migratePlan(plan, { dryRun: false });
    const verify = await verifyProject(root);
    expect(verify.ok).toBe(true);
  });
});

async function mkdtempHome(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), "rigswap-home-"));
}
