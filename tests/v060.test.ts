import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { detectDrift } from "../src/engine/drift.js";
import { initHarness } from "../src/engine/init.js";
import { inspectHarness } from "../src/engine/inspect.js";
import { pullHarness } from "../src/engine/pull.js";
import { syncHarness } from "../src/engine/sync.js";
import { verifyProject } from "../src/engine/verify.js";
import { resolveWorkspace } from "../src/engine/workspace.js";
import { resolveHarnessManifest } from "../src/harness/extends.js";
import { parseManifest } from "../src/harness/manifest.js";
import { validateManifestText } from "../src/schema.js";
import { toPosix } from "../src/fsutil.js";
import { findOnPath, pathExtensions } from "../src/opencode-version.js";
import { cleanupDir, copyFixture, writeFakeBinary } from "./helpers.js";

const dirs: string[] = [];

afterEach(async () => {
  process.exitCode = 0;
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await cleanupDir(dir);
  }
});

describe("v0.6.0 schema", () => {
  it("validates init output and prints the JSON Schema", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    await initHarness(root, { homeDir: path.join(root, "missing-home") });
    const yaml = await readFile(path.join(root, "rigswap.yaml"), "utf8");
    expect(yaml.startsWith("# yaml-language-server: $schema=")).toBe(true);
    expect(await validateManifestText(yaml)).toEqual([]);

    const printed = await capture(["schema"]);
    expect(printed.code).toBe(0);
    expect(printed.stdout).toContain("rigswap harness manifest");
    expect(printed.stdout).toContain("extends");

    const invalid = await validateManifestText("version: 2\ninstructions: 12\n");
    expect(invalid.some((finding) => finding.id === "invalid-manifest-schema")).toBe(true);
  });
});

describe("v0.6.0 pull", () => {
  it("round-trips AGENTS.md edits back into rigswap.yaml", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    const homeDir = path.join(root, "missing-home");
    await initHarness(root, { preset: "open-source", homeDir });
    await syncHarness(root, { homeDir });
    const original = await readFile(path.join(root, "AGENTS.md"), "utf8");
    await writeFile(path.join(root, "AGENTS.md"), original.replace("Demo app", "Pulled demo app"));

    const preview = await pullHarness(resolveWorkspace(root, { home: homeDir }), { dryRun: true });
    expect(preview.changed).toBe(true);
    expect(preview.dryRun).toBe(true);
    expect(await readFile(path.join(root, "rigswap.yaml"), "utf8")).not.toContain("Pulled demo app");

    const pulled = await pullHarness(resolveWorkspace(root, { home: homeDir }), { yes: true });
    expect(pulled.conflicts).toEqual([]);
    expect(pulled.changed).toBe(true);
    expect(await readFile(path.join(root, "rigswap.yaml"), "utf8")).toContain("Pulled demo app");
    const state = JSON.parse(await readFile(path.join(root, ".rigswap", "state.json"), "utf8")) as {
      manifestHash: string;
    };
    expect(state.manifestHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it("surfaces conflicts when both the manifest and a target changed", async () => {
    const root = await copyFixture("claude-repo");
    dirs.push(root);
    const homeDir = path.join(root, "missing-home");
    await initHarness(root, { preset: "open-source", homeDir });
    await syncHarness(root, { homeDir });
    await writeFile(path.join(root, "AGENTS.md"), "target edit\n");
    await writeFile(
      path.join(root, "rigswap.yaml"),
      `${await readFile(path.join(root, "rigswap.yaml"), "utf8")}\n# local manifest edit\n`,
    );
    const pulled = await pullHarness(resolveWorkspace(root, { home: homeDir }), { yes: true });
    expect(pulled.conflicts.length).toBeGreaterThan(0);
    expect(pulled.conflicts[0]?.message).toMatch(/also changed/);
  });
});

describe("v0.6.0 global machine rigs", () => {
  it("scans, inits, syncs, and verifies against an isolated temp home", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "rigswap-global-home-"));
    dirs.push(home);
    await mkdir(path.join(home, ".claude"), { recursive: true });
    await writeFile(path.join(home, ".claude", "CLAUDE.md"), "# User rig\n\nKeep machine configs portable.\n");

    const scan = await capture(["scan", "--global", "--home", home, "--json"]);
    expect(scan.code).toBe(0);
    const scanned = JSON.parse(scan.stdout) as { sources: string[] };
    expect(scanned.sources).toContain("claude");

    const initialized = await capture(["init", "--global", "--home", home, "--yes", "--preset", "open-source"]);
    expect(initialized.code).toBe(0);
    const yaml = await readFile(path.join(home, ".rigswap", "rigswap.yaml"), "utf8");
    expect(yaml).toContain("Keep machine configs portable.");

    const synced = await capture(["sync", "--global", "--home", home, "--yes"]);
    expect(synced.code).toBe(0);
    expect(await readFile(path.join(home, ".config", "opencode", "AGENTS.md"), "utf8")).toContain(
      "Keep machine configs portable.",
    );

    const drift = await detectDrift(home, { workspace: resolveWorkspace(".", { global: true, home }) });
    expect(drift.ok).toBe(true);
    const verified = await verifyProject(home, { workspace: resolveWorkspace(".", { global: true, home }) });
    expect(verified.ok).toBe(true);
    expect(home.startsWith(os.tmpdir())).toBe(true);
    expect(home).not.toBe(os.homedir());
  });
});

describe("v0.6.0 extends", () => {
  it("deep-merges a local parent and lets the child win", async () => {
    const root = await mkTemp();
    await writeFile(
      path.join(root, "base-rig.yaml"),
      [
        "version: 1",
        "instructions: Base instructions",
        "rules:",
        "  - name: shared",
        "    paths: []",
        "    body: from base",
        "permissions:",
        "  allow: []",
        "  ask: []",
        "  deny:",
        "    - Bash(rm -rf *)",
        "targets: [agents-md]",
        "preset: portable-all",
        "",
      ].join("\n"),
    );
    await writeFile(
      path.join(root, "rigswap.yaml"),
      [
        "version: 1",
        "extends: ./base-rig.yaml",
        "instructions: Child instructions",
        "rules:",
        "  - name: shared",
        "    paths: []",
        "    body: from child",
        "permissions:",
        "  allow: []",
        "  ask: []",
        "  deny:",
        "    - Bash(rm -rf *)",
        "targets: [agents-md]",
        "preset: portable-all",
        "",
      ].join("\n"),
    );
    const resolved = await resolveHarnessManifest(await readFile(path.join(root, "rigswap.yaml"), "utf8"), {
      root,
      manifestPath: path.join(root, "rigswap.yaml"),
    });
    expect(resolved.resolved.instructions).toBe("Child instructions");
    expect(resolved.resolved.rules.find((rule) => rule.name === "shared")?.body).toBe("from child");
    expect(resolved.resolved.permissions.deny).toContain("Bash(rm -rf *)");

    const inspected = await inspectHarness(resolveWorkspace(root));
    expect(inspected.resolved.instructions).toBe("Child instructions");
  });

  it("resolves mocked HTTP and GitHub parents, caches them, and supports --offline", async () => {
    const root = await mkTemp();
    const server = await listenText({
      "/acme/base/main/rigswap.yaml": "version: 1\ninstructions: From GitHub\ntargets: [agents-md]\npreset: portable-all\n",
      "/remote.yaml": "version: 1\ninstructions: From HTTPS\ntargets: [agents-md]\npreset: portable-all\n",
    });
    const previous = process.env.RIGSWAP_GITHUB_RAW_BASE;
    process.env.RIGSWAP_GITHUB_RAW_BASE = server.url;
    try {
      await writeFile(
        path.join(root, "rigswap.yaml"),
        `version: 1\nextends:\n  - github:acme/base\n  - ${server.url}/remote.yaml\ninstructions: Local wins\ntargets: [agents-md]\npreset: portable-all\n`,
      );
      const online = await resolveHarnessManifest(await readFile(path.join(root, "rigswap.yaml"), "utf8"), {
        root,
        manifestPath: path.join(root, "rigswap.yaml"),
      });
      expect(online.resolved.instructions).toBe("Local wins");

      const offline = await resolveHarnessManifest(await readFile(path.join(root, "rigswap.yaml"), "utf8"), {
        root,
        manifestPath: path.join(root, "rigswap.yaml"),
        offline: true,
      });
      expect(offline.resolved.instructions).toBe("Local wins");
    } finally {
      if (previous === undefined) delete process.env.RIGSWAP_GITHUB_RAW_BASE;
      else process.env.RIGSWAP_GITHUB_RAW_BASE = previous;
      await server.close();
    }
  });

  it("detects cycles and flags inherited secrets plus stripped deny rules", async () => {
    const root = await mkTemp();
    await writeFile(path.join(root, "a.yaml"), "version: 1\nextends: ./b.yaml\ninstructions: A\n");
    await writeFile(path.join(root, "b.yaml"), "version: 1\nextends: ./a.yaml\ninstructions: B\n");
    await expect(
      resolveHarnessManifest(await readFile(path.join(root, "a.yaml"), "utf8"), {
        root,
        manifestPath: path.join(root, "a.yaml"),
      }),
    ).rejects.toThrow(/cycle/i);

    await writeFile(
      path.join(root, "secret.yaml"),
      "version: 1\ninstructions: token sk-ant-fakeSecretValueForRedactionTests99\npermissions:\n  deny: [Bash]\n",
    );
    await writeFile(
      path.join(root, "rigswap.yaml"),
      "version: 1\nextends: ./secret.yaml\ninstructions: local\npermissions:\n  deny: [Read]\n",
    );
    const resolved = await resolveHarnessManifest(await readFile(path.join(root, "rigswap.yaml"), "utf8"), {
      root,
      manifestPath: path.join(root, "rigswap.yaml"),
    });
    expect(resolved.findings.some((finding) => finding.id === "inherited-secret")).toBe(true);
    expect(resolved.findings.some((finding) => finding.id === "inherited-deny-stripped")).toBe(true);
  });
});

describe("v0.6.0 cross-platform paths", () => {
  it("normalizes Windows and POSIX separators to posix form", () => {
    expect(toPosix("foo/bar")).toBe("foo/bar");
    expect(toPosix(["foo", "bar"].join(path.sep))).toBe("foo/bar");
    const manifest = parseManifest("version: 1\ninstructions: hi\n");
    expect(manifest.version).toBe(1);
  });

  it("resolves PATH entries with the platform delimiter and Windows PATHEXT shims", async () => {
    expect(pathExtensions("linux")).toEqual([""]);
    expect(pathExtensions("win32", ".EXE;.CMD")).toEqual([".EXE", ".CMD", ".exe", ".cmd", ".bat", ""]);

    const dir = await mkTemp();
    await writeFakeBinary(dir, "opencode", "1.19.6");
    const found = await findOnPath("opencode", ["missing-dir", dir].join(path.delimiter));
    expect(found).toBeTruthy();
    if (process.platform === "win32") {
      expect(found?.toLowerCase().endsWith(".cmd") || found?.toLowerCase().endsWith(".exe")).toBe(true);
    } else {
      expect(found).toBe(path.join(dir, "opencode"));
    }
  });
});

async function mkTemp(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "rigswap-v060-"));
  dirs.push(dir);
  return dir;
}

async function listenText(routes: Record<string, string>): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const body = routes[req.url ?? ""];
    if (!body) {
      res.statusCode = 404;
      res.end("missing");
      return;
    }
    res.setHeader("content-type", "text/yaml");
    res.end(body);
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
