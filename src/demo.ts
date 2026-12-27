import { cp, mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { detectDrift, formatDrift } from "./engine/drift.js";
import { initHarness } from "./engine/init.js";
import { scanProject } from "./engine/scan.js";
import { syncHarness } from "./engine/sync.js";
import { verifyProject } from "./engine/verify.js";
import { pathExists } from "./fsutil.js";
import { formatScan } from "./report.js";

export async function runDemo(options: { dir?: string } = {}): Promise<{ root: string; ok: boolean; log: string }> {
  const source = await resolveDemoSource();
  const root = options.dir ? path.resolve(options.dir) : await mkdtemp(path.join(os.tmpdir(), "rigswap-demo-"));
  await cp(source, root, { recursive: true });

  const lines: string[] = [`rigswap demo — sandbox at ${root}`, ""];
  const scan = await scanProject(root, "repo", path.join(root, "missing-home"));
  lines.push("1. scan", formatScan(scan).trimEnd(), "");

  const initialized = await initHarness(root, {
    preset: "open-source-all",
    backend: "llama-swap",
    force: true,
    homeDir: path.join(root, "missing-home"),
  });
  lines.push("2. init", `Wrote ${initialized.path} from sources: ${initialized.sources.join(", ")}`, "");

  const synced = await syncHarness(root, { homeDir: path.join(root, "missing-home") });
  lines.push("3. sync", `Wrote ${synced.written.length} file(s). Backup: ${synced.backupId ?? "none"}`, "");

  const drift = await detectDrift(root);
  lines.push("4. drift", formatDrift(drift).trimEnd(), "");

  const verified = await verifyProject(root);
  lines.push("5. verify", verified.ok ? "Verify passed." : "Verify failed.", "");
  lines.push("Sandbox is ready. Original commercial rigs were left in place.");
  lines.push("Rollback with `rigswap rollback --yes` from the sandbox directory.");

  return { root, ok: drift.ok && verified.ok, log: `${lines.join("\n")}\n` };
}

export async function resolveDemoSource(): Promise<string> {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "..", "examples", "multi-rig-sandbox"),
    path.resolve(here, "..", "..", "examples", "multi-rig-sandbox"),
  ];
  for (const candidate of candidates) {
    if (await pathExists(candidate)) {
      return candidate;
    }
  }
  throw new Error("Bundled demo assets are missing. Reinstall rigswap or run from the repository checkout.");
}
