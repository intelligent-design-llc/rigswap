import path from "node:path";
import type { MigrationPlan, PlannedFile } from "../types.js";

export function relocatePlanForGlobal(plan: MigrationPlan, homeDir: string): MigrationPlan {
  return {
    ...plan,
    root: homeDir,
    files: plan.files.map((file) => relocateFile(file, homeDir)),
    items: plan.items.map((item) => ({
      ...item,
      destination: relocateRelative(item.destination),
    })),
  };
}

function relocateFile(file: PlannedFile, homeDir: string): PlannedFile {
  const relative = relocateRelative(file.path);
  return {
    ...file,
    path: relative,
    absolutePath: path.join(homeDir, ...relative.split("/")),
  };
}

export function relocateRelative(relativePath: string): string {
  const normalized = relativePath.replace(/\\/g, "/");
  if (normalized === "AGENTS.md") return ".config/opencode/AGENTS.md";
  if (normalized === "opencode.json") return ".config/opencode/opencode.json";
  if (normalized.startsWith(".opencode/")) return `.config/opencode/${normalized.slice(".opencode/".length)}`;
  if (normalized === ".goosehints") return ".config/goose/.goosehints";
  if (normalized.startsWith(".goose/")) return `.config/goose/${normalized.slice(".goose/".length)}`;
  if (normalized === "litellm-config.yaml" || normalized === "llama-swap.yaml" || normalized === "CONVENTIONS.md" || normalized === ".aider.conf.yml") {
    return `.rigswap/generated/${normalized}`;
  }
  return normalized;
}
