import path from "node:path";
import type { MigrationPlan, PlannedFile } from "../types.js";

export function relocatePlanForGlobal(plan: MigrationPlan, homeDir: string): MigrationPlan {
  const relocated = plan.files.map((file) => relocateFile(file, homeDir, plan.targets));
  const files = dedupeByPath(relocated);
  if (plan.targets.includes("codex")) {
    const agents = files.find(
      (file) =>
        file.path === ".codex/AGENTS.md" ||
        file.path === ".config/opencode/AGENTS.md" ||
        file.path === "AGENTS.md" ||
        file.path === "~/.config/opencode/AGENTS.md",
    );
    if (agents && !files.some((file) => file.path === ".codex/AGENTS.md")) {
      files.push({
        ...agents,
        path: ".codex/AGENTS.md",
        absolutePath: path.join(homeDir, ".codex", "AGENTS.md"),
        target: "codex",
        reason: "Codex user-level instructions",
      });
    }
  }
  return {
    ...plan,
    root: homeDir,
    files,
    items: plan.items.map((item) => ({
      ...item,
      destination: relocateRelative(item.destination, plan.targets),
    })),
  };
}

function relocateFile(file: PlannedFile, homeDir: string, targets: MigrationPlan["targets"]): PlannedFile {
  const relative = relocateRelative(file.path, targets);
  return {
    ...file,
    path: relative,
    absolutePath: path.join(homeDir, ...relative.split("/")),
  };
}

export function relocateRelative(relativePath: string, targets: MigrationPlan["targets"] = []): string {
  const normalized = relativePath.replace(/\\/g, "/").replace(/^~\//, "");
  if (normalized === "AGENTS.md") {
    if (targets.includes("codex") && !targets.includes("opencode") && !targets.includes("agents-md")) {
      return ".codex/AGENTS.md";
    }
    return ".config/opencode/AGENTS.md";
  }
  if (normalized === "opencode.json") return ".config/opencode/opencode.json";
  if (normalized.startsWith(".opencode/")) return `.config/opencode/${normalized.slice(".opencode/".length)}`;
  if (normalized === ".goosehints") return ".config/goose/.goosehints";
  if (normalized.startsWith(".goose/")) return `.config/goose/${normalized.slice(".goose/".length)}`;
  if (normalized === ".zed/settings.json") return ".config/zed/settings.json";
  if (normalized === ".amp/settings.json") return ".config/amp/settings.json";
  if (normalized === "litellm-config.yaml" || normalized === "llama-swap.yaml" || normalized === "CONVENTIONS.md" || normalized === ".aider.conf.yml") {
    return `.rigswap/generated/${normalized}`;
  }
  return normalized;
}

function dedupeByPath(files: PlannedFile[]): PlannedFile[] {
  const seen = new Map<string, PlannedFile>();
  for (const file of files) {
    seen.set(file.path, file);
  }
  return [...seen.values()];
}
