import path from "node:path";
import { resolveHomeDir } from "./home.js";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { initHarness } from "./engine/init.js";
import { parseBackend, parsePreset, resolveTargets } from "./engine/options.js";
import { planMigration } from "./engine/plan.js";
import { scanProject } from "./engine/scan.js";
import { syncHarness } from "./engine/sync.js";
import { readTextIfExists, writeText } from "./fsutil.js";
import { MANIFEST_FILENAME, parseManifest, stringifyManifest } from "./harness/manifest.js";
import { BACKEND_PRESETS } from "./mappers.js";
import { detectSources } from "./parsers/detect.js";
import { probeModels, recommendRoles } from "./probe.js";
import { formatPlan } from "./report.js";
import type { BackendId, PresetId } from "./types.js";

export function isInteractiveTty(): boolean {
  return Boolean(stdin.isTTY && stdout.isTTY);
}

export async function runWizard(targetPath = "."): Promise<number> {
  if (!isInteractiveTty()) {
    stdout.write("rigswap wizard requires an interactive TTY. Run `rigswap --help` for commands.\n");
    return 2;
  }

  const rl = createInterface({ input: stdin, output: stdout });
  const ask = async (prompt: string, fallback: string): Promise<string> => {
    const answer = (await rl.question(`${prompt} [${fallback}]: `)).trim();
    return answer || fallback;
  };

  try {
    const root = path.resolve(targetPath);
    stdout.write("\x1b[1mrigswap wizard\x1b[0m — unify this repo into a portable harness\n\n");
    const sources = await detectSources(root, "repo", resolveHomeDir());
    stdout.write(`Detected sources: ${sources.join(", ") || "none"}\n`);

    const presetAnswer = await ask(
      "Preset (portable-all, open-source, open-source-all, cursor, aider, windsurf, cline, continue, goose)",
      "open-source",
    );
    const preset = parsePreset(presetAnswer) as PresetId;
    const targetsAnswer = await ask("Targets CSV (blank keeps preset)", "");
    const backendAnswer = await ask(
      "Backend (llama-swap, ollama, vllm, litellm, openrouter, venice, custom)",
      "llama-swap",
    );
    const backend = parseBackend(backendAnswer) as BackendId;
    let endpoint: string | undefined;
    if (backend === "custom") {
      endpoint = await ask("Custom OpenAI-compatible endpoint", "http://127.0.0.1:4000/v1");
    }

    const probeAnswer = (await ask("Probe the backend live for models? (y/N)", "N")).toLowerCase();
    let modelOverrides: { "local-reasoning": string; "local-coder": string; "local-fast": string } | undefined;
    if (probeAnswer === "y" || probeAnswer === "yes") {
      const probe = await probeModels({
        endpoint: endpoint ?? BACKEND_PRESETS[backend].apiBase,
        backend,
      });
      if (probe.ok) {
        stdout.write(`Discovered models: ${probe.models.join(", ")}\n`);
        modelOverrides = recommendRoles(probe.models);
        stdout.write(
          `Recommended roles: reasoning=${modelOverrides["local-reasoning"]}, coder=${modelOverrides["local-coder"]}, fast=${modelOverrides["local-fast"]}\n`,
        );
      } else {
        stdout.write(`${probe.error ?? "Backend unreachable"}\n${probe.hint ?? ""}\n`);
      }
    }

    const scan = await scanProject(root, "repo");
    const plan = await planMigration(scan, {
      preset,
      backend,
      ...(targetsAnswer ? { target: targetsAnswer } : {}),
      ...(endpoint ? { endpoint } : {}),
      ...(modelOverrides ? { modelOverrides } : {}),
    });
    stdout.write("\nPreview:\n");
    stdout.write(formatPlan(plan));

    const confirm = (await ask("Write rigswap.yaml and sync target harnesses? (y/N)", "N")).toLowerCase();
    if (confirm !== "y" && confirm !== "yes") {
      stdout.write("Cancelled. No files written.\n");
      return 0;
    }

    const targets = resolveTargets(preset, targetsAnswer || undefined);
    await initHarness(root, {
      preset,
      backend,
      target: targets.join(","),
      force: true,
      ...(endpoint ? { endpoint } : {}),
    });
    if (modelOverrides) {
      const manifestPath = path.join(root, MANIFEST_FILENAME);
      const text = await readTextIfExists(manifestPath);
      if (text) {
        const manifest = parseManifest(text);
        manifest.models = modelOverrides;
        await writeText(manifestPath, stringifyManifest(manifest));
      }
    }
    const synced = await syncHarness(root);
    stdout.write(`Wrote rigswap.yaml and synced ${synced.written.length} file(s).\n`);
    stdout.write("Next: `rigswap drift` and `rigswap verify`.\n");
    return 0;
  } finally {
    rl.close();
  }
}
