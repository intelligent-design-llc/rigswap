import { createServer } from "node:http";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { runDemo } from "../src/demo.js";
import { detectDrift } from "../src/engine/drift.js";
import { runDoctor } from "../src/engine/doctor.js";
import { initHarness } from "../src/engine/init.js";
import { parseFrom, parsePreset, resolveTargets } from "../src/engine/options.js";
import { rollbackMigration } from "../src/engine/rollback.js";
import { scanProject } from "../src/engine/scan.js";
import { syncHarness } from "../src/engine/sync.js";
import { verifyProject } from "../src/engine/verify.js";
import { parseClineProject } from "../src/parsers/cline.js";
import { parseContinueProject } from "../src/parsers/continue.js";
import { detectSources } from "../src/parsers/detect.js";
import { parseGooseProject } from "../src/parsers/goose.js";
import { probeModels, recommendRoles } from "../src/probe.js";
import { cleanupDir, copyFixture } from "./helpers.js";

const dirs: string[] = [];

afterEach(async () => {
  process.exitCode = 0;
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await cleanupDir(dir);
  }
});

describe("v0.5.0 adapters", () => {
  it("parses Cline, Roo, Continue, and Goose sources", async () => {
    const cline = await copyFixture("cline-repo");
    dirs.push(cline);
    expect(await detectSources(cline, "repo", path.join(cline, "missing-home"))).toEqual(["cline"]);
    const clineIr = await parseClineProject({ root: cline, scope: "repo" });
    expect(clineIr.rules.map((rule) => rule.name).sort()).toEqual(["project", "testing"]);
    expect(clineIr.mcpServers.map((server) => server.id)).toEqual(["memory"]);

    const cont = await copyFixture("continue-repo");
    dirs.push(cont);
    const continueIr = await parseContinueProject({ root: cont, scope: "repo" });
    expect(continueIr.rules.some((rule) => rule.name === "project")).toBe(true);
    expect(continueIr.mcpServers.map((server) => server.id)).toEqual(["docs"]);

    const goose = await copyFixture("goose-repo");
    dirs.push(goose);
    const gooseIr = await parseGooseProject({ root: goose, scope: "repo" });
    expect(gooseIr.instructions.some((doc) => doc.content.includes("cargo test"))).toBe(true);
    expect(gooseIr.model?.raw).toBe("local-coder");
  });

  it("keeps open-source focused and adds open-source-all", () => {
    expect(resolveTargets("open-source")).toEqual(["agents-md", "opencode", "litellm", "aider"]);
    expect(resolveTargets("open-source-all")).toEqual([
      "agents-md",
      "opencode",
      "litellm",
      "aider",
      "cline",
      "continue",
      "goose",
    ]);
    expect(parsePreset("cline")).toBe("cline");
    expect(parseFrom("cline,goose").sources).toEqual(["cline", "goose"]);
  });
});

describe("v0.5.0 init sync drift rollback", () => {
  it("writes rigswap.yaml, syncs targets, detects drift, and rolls back", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    const initialized = await initHarness(root, {
      preset: "open-source-all",
      backend: "ollama",
      homeDir: path.join(root, "missing-home"),
    });
    const yaml = await readFile(path.join(root, "rigswap.yaml"), "utf8");
    expect(yaml).toContain("local-reasoning");
    expect(yaml).toContain("${GITHUB_TOKEN}");
    expect(yaml).not.toContain("sk-ant-fakeSecretValueForRedactionTests99");
    expect(initialized.manifest.mcp.servers.leaky?.env?.API_KEY).toMatch(/^\$\{/);

    const synced = await syncHarness(root, { homeDir: path.join(root, "missing-home") });
    expect(synced.written.length).toBeGreaterThan(0);
    expect(await readFile(path.join(root, "AGENTS.md"), "utf8")).toContain("Demo app");
    expect(await readFile(path.join(root, ".clinerules", "00-project.md"), "utf8")).toContain("rigswap:managed");
    expect(await readFile(path.join(root, ".continue", "config.yaml"), "utf8")).toContain("LITELLM_API_KEY");
    expect(await readFile(path.join(root, ".goosehints"), "utf8")).toContain("Demo app");
    const state = JSON.parse(await readFile(path.join(root, ".rigswap", "state.json"), "utf8")) as {
      files: Record<string, string>;
    };
    expect(state.files["AGENTS.md"]).toMatch(/^[a-f0-9]{64}$/);

    const clean = await detectDrift(root);
    expect(clean.ok).toBe(true);

    await writeFile(path.join(root, "AGENTS.md"), "edited by hand\n");
    const drifted = await detectDrift(root);
    expect(drifted.ok).toBe(false);
    expect(drifted.files.find((file) => file.path === "AGENTS.md")?.status).toBe("modified");

    const verified = await verifyProject(root);
    expect(verified.findings.some((finding) => finding.id === "invalid-generated-file")).toBe(false);

    const rolled = await rollbackMigration(root, undefined, undefined, true);
    expect(rolled.removed.length + rolled.restored.length).toBeGreaterThan(0);
    await expect(readFile(path.join(root, "opencode.json"), "utf8")).rejects.toThrow();
    expect(await readFile(path.join(root, "CLAUDE.md"), "utf8")).toContain("Demo app");
  });

  it("refuses to overwrite rigswap.yaml without --force and supports CLI flags", async () => {
    const root = await copyFixture("cursor-repo");
    dirs.push(root);
    const first = await capture(["init", root, "--yes", "--preset", "open-source", "--backend", "vllm"]);
    expect(first.code).toBe(0);
    const again = await capture(["init", root, "--yes"]);
    expect(again.code).toBe(1);
    const forced = await capture(["init", root, "--force", "--preset", "open-source-all"]);
    expect(forced.code).toBe(0);

    const planned = await capture(["sync", root, "--plan"]);
    expect(planned.code).toBe(0);
    expect(planned.stdout).toContain("Dry run");

    const synced = await capture(["sync", root, "--yes"]);
    expect(synced.code).toBe(0);
    const drift = await capture(["drift", root, "--json"]);
    expect(drift.code).toBe(0);
    const parsed = JSON.parse(drift.stdout) as { ok: boolean };
    expect(parsed.ok).toBe(true);

    await writeFile(path.join(root, "CONVENTIONS.md"), "changed\n");
    const dirty = await capture(["drift", root]);
    expect(dirty.code).toBe(1);
    expect(dirty.stdout).toContain("modified");
  });

  it("keeps Cline/Roo files tracked after a second sync", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    await initHarness(root, {
      preset: "open-source-all",
      backend: "llama-swap",
      homeDir: path.join(root, "missing-home"),
    });
    await syncHarness(root, { homeDir: path.join(root, "missing-home") });
    const llamaSwap = await readFile(path.join(root, "llama-swap.yaml"), "utf8");
    expect(llamaSwap).toContain("local-reasoning");
    expect(llamaSwap).toContain("local-coder");
    expect(llamaSwap).toContain("local-fast");
    expect(llamaSwap).toContain("- opus");
    const reasoningIndex = llamaSwap.indexOf("- local-reasoning");
    const opusIndex = llamaSwap.indexOf("- opus");
    expect(reasoningIndex).toBeGreaterThan(-1);
    expect(opusIndex).toBeGreaterThan(reasoningIndex);
    await writeFile(path.join(root, "AGENTS.md"), "edited once\n");
    await syncHarness(root, { homeDir: path.join(root, "missing-home"), force: true });

    const tracked = [
      ".clinerules/00-project.md",
      ".clinerules/testing.md",
      ".roo/rules/00-project.md",
      ".roo/rules/testing.md",
      ".roo/mcp.json",
    ];
    const state = JSON.parse(await readFile(path.join(root, ".rigswap", "state.json"), "utf8")) as {
      files: Record<string, string>;
    };
    for (const relative of tracked) {
      expect(state.files[relative]).toMatch(/^[a-f0-9]{64}$/);
      await writeFile(path.join(root, relative), "tampered\n");
    }
    const drifted = await detectDrift(root);
    expect(drifted.ok).toBe(false);
    for (const relative of tracked) {
      expect(drifted.files.find((file) => file.path === relative)?.status).toBe("modified");
    }
    const cli = await capture(["drift", root]);
    expect(cli.code).toBe(1);
  });

  it("allocates unique backup ids for same-second syncs", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    await initHarness(root, { preset: "open-source", homeDir: path.join(root, "missing-home") });
    const first = await syncHarness(root, { homeDir: path.join(root, "missing-home") });
    await writeFile(path.join(root, "AGENTS.md"), "second snapshot\n");
    const second = await syncHarness(root, { homeDir: path.join(root, "missing-home"), force: true });
    expect(first.backupId).toBeTruthy();
    expect(second.backupId).toBeTruthy();
    expect(second.backupId).not.toBe(first.backupId);
    expect(first.backupId).toMatch(/^\d{8}-\d{9}(?:-\d+)?$/);
    expect(second.backupId).toMatch(/^\d{8}-\d{9}(?:-\d+)?$/);
    const backups = await readdir(path.join(root, ".rigswap", "backups"));
    expect(backups.sort()).toEqual([first.backupId, second.backupId].sort());
  });
});

describe("v0.5.0 doctor live probe", () => {
  it("lists models from /v1/models and applies role mappings", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    await initHarness(root, { preset: "open-source", homeDir: path.join(root, "missing-home") });
    const server = await listenJson({
      "/v1/models": { data: [{ id: "qwen2.5-coder:7b" }, { id: "qwen2.5-coder:32b" }, { id: "deepseek-r1:70b" }] },
    });
    try {
      const probed = await probeModels({ endpoint: `${server.url}/v1`, timeoutMs: 1000 });
      expect(probed.ok).toBe(true);
      expect(probed.models).toContain("deepseek-r1:70b");
      const roles = recommendRoles(probed.models);
      expect(roles["local-fast"]).toContain("7b");
      expect(roles["local-reasoning"]).toContain("r1");
      expect(
        recommendRoles([
          "deepseek-r1-distill-qwen-32b",
          "qwen2.5-coder-32b-instruct",
          "llama-3.2-3b-instruct",
        ]),
      ).toEqual({
        "local-reasoning": "deepseek-r1-distill-qwen-32b",
        "local-coder": "qwen2.5-coder-32b-instruct",
        "local-fast": "llama-3.2-3b-instruct",
      });

      const doctor = await runDoctor(root, {
        live: true,
        endpoint: `${server.url}/v1`,
        timeoutMs: 1000,
        apply: true,
      });
      expect(doctor.live?.ok).toBe(true);
      const yaml = await readFile(path.join(root, "rigswap.yaml"), "utf8");
      expect(yaml).toContain(roles["local-coder"]);
      const output = JSON.stringify(doctor);
      expect(output).not.toMatch(/sk-/);
    } finally {
      await server.close();
    }
  });

  it("falls back to Ollama /api/tags and fails offline with a hint", async () => {
    const server = await listenJson({
      "/api/tags": { models: [{ name: "llama3.2:3b" }, { name: "qwen2.5-coder:14b" }] },
    });
    try {
      const probed = await probeModels({
        endpoint: `${server.url}/v1`,
        backend: "ollama",
        timeoutMs: 1000,
      });
      expect(probed.ok).toBe(true);
      expect(probed.source).toBe("ollama");
      expect(probed.models).toContain("llama3.2:3b");
    } finally {
      await server.close();
    }

    const offline = await probeModels({
      endpoint: "http://127.0.0.1:9/v1",
      timeoutMs: 200,
    });
    expect(offline.ok).toBe(false);
    expect(offline.hint).toMatch(/unreachable|Start llama-swap/i);
  });

  it("reports env var names without values", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    await initHarness(root, { homeDir: path.join(root, "missing-home") });
    const doctor = await runDoctor(root, {
      env: { GITHUB_TOKEN: "should-never-print", PATH: "" },
      pathEnv: "",
    });
    const github = doctor.env.find((item) => item.name === "GITHUB_TOKEN");
    expect(github?.set).toBe(true);
    expect(JSON.stringify(doctor)).not.toContain("should-never-print");
  });
});

describe("v0.5.0 wizard demo and default CLI", () => {
  it("prints help for rigswap with no args when not a TTY", async () => {
    const result = await capture([]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Usage:");
    expect(result.stdout).toContain("scan");
    expect(result.stdout).not.toContain("Compatibility score");
  });

  it("refuses wizard without a TTY", async () => {
    const result = await capture(["wizard"]);
    expect(result.code).toBe(2);
    expect(result.stdout).toContain("interactive TTY");
  });

  it("runs the bundled multi-rig demo end to end", async () => {
    const dir = await mkTemp();
    dirs.push(dir);
    const result = await runDemo({ dir });
    expect(result.ok).toBe(true);
    expect(result.log).toContain("scan");
    expect(result.log).toContain("init");
    expect(result.log).toContain("sync");
    expect(await readFile(path.join(dir, "rigswap.yaml"), "utf8")).toContain("version:");
    expect(await readFile(path.join(dir, "CLAUDE.md"), "utf8")).toContain("Sandbox service");
    const scan = await scanProject(dir, "repo", path.join(dir, "missing-home"));
    expect(scan.sources).toEqual(expect.arrayContaining(["claude", "cursor", "windsurf", "copilot"]));
    const drift = await detectDrift(dir);
    expect(drift.ok).toBe(true);
  });

  it("packs the bundled demo assets", async () => {
    const pkg = JSON.parse(await readFile(path.join(process.cwd(), "package.json"), "utf8")) as { files: string[] };
    expect(pkg.files).toContain("examples");
  });
});

async function mkTemp(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), "rigswap-demo-test-"));
}

async function listenJson(routes: Record<string, unknown>): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const body = routes[req.url ?? ""];
    if (!body) {
      res.statusCode = 404;
      res.end("missing");
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Failed to bind mock server");
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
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
