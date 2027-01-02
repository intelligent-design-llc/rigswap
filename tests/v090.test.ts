import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { VERSION } from "../src/version.js";
import { cleanupDir, packageVersion } from "./helpers.js";

const dirs: string[] = [];

afterEach(async () => {
  process.exitCode = 0;
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await cleanupDir(dir);
  }
});

describe("v0.9.0 round-6 hardening", () => {
  it("never emits an object for OpenCode V1 webfetch", async () => {
    const { root, home } = await fixture(["WebFetch(domain:evil.example)"]);
    const migrated = await capture([
      "migrate",
      root,
      "--from",
      "claude",
      "--target",
      "opencode",
      "--opencode-version",
      "v1",
      "--backend",
      "ollama",
      "--home",
      home,
      "--yes",
    ]);
    expect(migrated.code, migrated.stderr || migrated.stdout).toBe(0);
    const config = JSON.parse(await readFile(path.join(root, "opencode.json"), "utf8")) as {
      permission?: { webfetch?: unknown };
    };
    expect(typeof config.permission?.webfetch === "object").toBe(false);
    expect(config.permission?.webfetch).toBe("deny");
    expect(migrated.stdout).toMatch(/\[PARTIAL\] opencode deny WebFetch\(domain:evil.example\)/);

    const convertedFixture = await fixture(["Read(secrets/**)"]);
    await writeFile(
      path.join(convertedFixture.root, "opencode.json"),
      JSON.stringify({ permissions: [{ action: "webfetch", resource: "https://bad.example/*", effect: "deny" }] }),
    );
    const converted = await capture([
      "migrate",
      convertedFixture.root,
      "--from",
      "claude",
      "--target",
      "opencode",
      "--opencode-version",
      "v1",
      "--backend",
      "ollama",
      "--home",
      convertedFixture.home,
      "--yes",
    ]);
    expect(converted.code, converted.stderr || converted.stdout).toBe(0);
    const next = JSON.parse(await readFile(path.join(convertedFixture.root, "opencode.json"), "utf8")) as {
      permission?: { webfetch?: unknown };
    };
    expect(typeof next.permission?.webfetch === "object").toBe(false);
  });

  it("keeps project denies after sync --scope all --opencode-version v2", async () => {
    const { root, home } = await fixture(["Read(secrets/**)", "Bash(rm -rf:*)"], ["Read(.env)"]);
    expect(
      (
        await capture([
          "migrate",
          root,
          "--from",
          "claude",
          "--target",
          "opencode",
          "--opencode-version",
          "v2",
          "--scope",
          "all",
          "--backend",
          "ollama",
          "--home",
          home,
          "--yes",
        ])
      ).code,
    ).toBe(0);
    expect((await capture(["init", root, "--yes", "--from", "claude", "--home", home, "--backend", "ollama"])).code).toBe(0);
    const synced = await capture(["sync", root, "--yes", "--scope", "all", "--opencode-version", "v2", "--home", home]);
    expect(synced.code, synced.stderr || synced.stdout).toBe(0);
    const config = JSON.parse(await readFile(path.join(root, "opencode.json"), "utf8")) as {
      permissions?: Array<{ resource: string; effect: string }>;
    };
    expect(config.permissions?.some((rule) => rule.resource === "secrets/**" && rule.effect === "deny")).toBe(true);
  });

  it("does not label a newly added source deny ENFORCED when the target file lacks it", async () => {
    const { root, home } = await fixture(["Read(.env)"]);
    expect(
      (
        await capture([
          "migrate",
          root,
          "--from",
          "claude",
          "--target",
          "opencode",
          "--backend",
          "ollama",
          "--home",
          home,
          "--yes",
        ])
      ).code,
    ).toBe(0);
    await writeFile(
      path.join(root, ".claude", "settings.json"),
      JSON.stringify({ permissions: { deny: ["Read(.env)", "Read(secrets/**)"] } }),
    );
    const verified = await capture(["verify", root, "--home", home, "--strict"]);
    expect(verified.code).toBe(3);
    expect(verified.stdout).toMatch(/\[UNENFORCED\] opencode deny Read\(secrets\/\*\*\)/);
  });

  it("keeps sync --global from writing project files", async () => {
    const { root, home } = await fixture(["Read(secrets/**)"], ["Read(.env)"]);
    expect(
      (
        await capture([
          "migrate",
          root,
          "--from",
          "claude",
          "--global",
          "--home",
          home,
          "--target",
          "opencode",
          "--backend",
          "ollama",
          "--yes",
        ])
      ).code,
    ).toBe(0);
    expect((await capture(["init", root, "--yes", "--from", "claude", "--home", home, "--backend", "ollama"])).code).toBe(0);
    const before = await readOptional(path.join(root, "opencode.json"));
    const synced = await capture(["sync", root, "--yes", "--global", "--home", home]);
    expect(synced.code).not.toBe(0);
    expect(synced.stderr + synced.stdout).toMatch(/init --global|user-level/i);
    expect(await readOptional(path.join(root, "opencode.json"))).toBe(before);
  });

  it("keeps a V2 webfetch deny when converting to V1 alongside a webfetch allow", async () => {
    const { root, home } = await fixture(["Read(secrets/**)"]);
    await writeFile(
      path.join(root, "opencode.json"),
      JSON.stringify({
        permissions: [
          { action: "webfetch", resource: "https://good.example/*", effect: "allow" },
          { action: "webfetch", resource: "https://bad.example/*", effect: "deny" },
        ],
      }),
    );
    const migrated = await capture([
      "migrate",
      root,
      "--from",
      "claude",
      "--target",
      "opencode",
      "--opencode-version",
      "v1",
      "--backend",
      "ollama",
      "--home",
      home,
      "--yes",
    ]);
    expect(migrated.code, migrated.stderr || migrated.stdout).toBe(0);
    const config = JSON.parse(await readFile(path.join(root, "opencode.json"), "utf8")) as {
      permission?: { webfetch?: unknown };
    };
    expect(config.permission?.webfetch).toBe("deny");
    expect(migrated.stdout + migrated.stderr).toMatch(/Dropped webfetch allow https:\/\/good\.example\/\*/);
  });

  it("keeps an existing V1 webfetch allow and labels a migrated domain deny UNENFORCED", async () => {
    const { root, home } = await fixture(["WebFetch(domain:evil.example)"]);
    await writeFile(path.join(root, "opencode.json"), JSON.stringify({ permission: { webfetch: "allow" } }));
    const migrated = await capture([
      "migrate",
      root,
      "--from",
      "claude",
      "--target",
      "opencode",
      "--opencode-version",
      "v1",
      "--backend",
      "ollama",
      "--home",
      home,
      "--yes",
    ]);
    expect(migrated.code, migrated.stderr || migrated.stdout).toBe(0);
    const config = JSON.parse(await readFile(path.join(root, "opencode.json"), "utf8")) as {
      permission?: { webfetch?: unknown };
    };
    expect(config.permission?.webfetch).toBe("allow");
    expect(migrated.stdout).toMatch(/\[UNENFORCED\] opencode deny WebFetch\(domain:evil.example\)/);
    expect(migrated.stdout).toMatch(/existing webfetch: allow kept; V1 can't express a domain deny/);
    const verified = await capture(["verify", root, "--home", home, "--opencode-version", "v1", "--strict"]);
    expect(verified.code).toBe(3);
  });

  it("suggests rigswap demo when plan finds no source rig", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "rigswap-090-empty-"));
    dirs.push(home);
    const root = path.join(home, "empty");
    await mkdir(root, { recursive: true });
    const planned = await capture(["plan", root, "--home", home]);
    expect(planned.code).not.toBe(0);
    expect(planned.stderr + planned.stdout).toMatch(/rigswap demo/);
  });

  it("reports the package.json version", async () => {
    expect(VERSION).toBe(await packageVersion());
    expect(VERSION).toBe("0.9.0");
  });
});

async function fixture(
  projectDeny: string[],
  userDeny: string[] = [],
): Promise<{ root: string; home: string }> {
  const home = await mkdtemp(path.join(os.tmpdir(), "rigswap-090-"));
  dirs.push(home);
  const root = path.join(home, "project");
  await mkdir(path.join(root, ".claude"), { recursive: true });
  await mkdir(path.join(home, ".claude"), { recursive: true });
  await writeFile(path.join(root, "CLAUDE.md"), "# Demo\n");
  await writeFile(path.join(root, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: projectDeny } }));
  await writeFile(path.join(home, ".claude", "CLAUDE.md"), "# Global\n");
  await writeFile(path.join(home, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: userDeny } }));
  return { root, home };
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

async function readOptional(file: string): Promise<string> {
  try {
    return await readFile(file, "utf8");
  } catch {
    return "";
  }
}
