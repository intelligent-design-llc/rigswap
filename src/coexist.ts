import { readdir } from "node:fs/promises";
import path from "node:path";
import { isDirectory, pathExists, SKIP_DIR_NAMES } from "./fsutil.js";
import type { LintFinding } from "./types.js";

export interface InstructionFileSpec {
  relative: string;
  family: string;
  label: string;
}

export interface HarnessLoadRule {
  harness: string;
  loads: string;
  ignoresOrDuplicates: string;
}

export const INSTRUCTION_FILE_SPECS: InstructionFileSpec[] = [
  { relative: "CLAUDE.md", family: "claude", label: "CLAUDE.md" },
  { relative: "CLAUDE.local.md", family: "claude", label: "CLAUDE.local.md" },
  { relative: path.join(".claude", "CLAUDE.md"), family: "claude", label: ".claude/CLAUDE.md" },
  { relative: "AGENTS.md", family: "agents", label: "AGENTS.md" },
  { relative: "AGENTS.override.md", family: "codex", label: "AGENTS.override.md" },
  { relative: "AGENT.md", family: "agents", label: "AGENT.md" },
  { relative: "GEMINI.md", family: "gemini", label: "GEMINI.md" },
  { relative: "CONVENTIONS.md", family: "aider", label: "CONVENTIONS.md" },
  { relative: ".cursorrules", family: "cursor", label: ".cursorrules" },
  { relative: ".windsurfrules", family: "windsurf", label: ".windsurfrules" },
  { relative: ".goosehints", family: "goose", label: ".goosehints" },
  { relative: ".rules", family: "zed", label: ".rules" },
  { relative: path.join(".github", "copilot-instructions.md"), family: "copilot", label: ".github/copilot-instructions.md" },
];

export const HARNESS_LOAD_RULES: HarnessLoadRule[] = [
  {
    harness: "Claude Code",
    loads: "CLAUDE.md / CLAUDE.local.md / .claude/CLAUDE.md; AGENTS.md only when no project CLAUDE.md is present (default)",
    ignoresOrDuplicates: "AGENTS.md is ignored while a project CLAUDE.md exists, unless Project instructions is set to load both",
  },
  {
    harness: "Codex",
    loads: "AGENTS.md and AGENTS.override.md from the project root down to the working directory",
    ignoresOrDuplicates: "CLAUDE.md is not loaded",
  },
  {
    harness: "OpenCode",
    loads: "AGENTS.md; CLAUDE.md only as a fallback in a directory that has no AGENTS.md",
    ignoresOrDuplicates: "a directory AGENTS.md wins over that directory's CLAUDE.md",
  },
  {
    harness: "Amp",
    loads: "AGENTS.md, falling back to AGENT.md or CLAUDE.md",
    ignoresOrDuplicates: "AGENTS.md wins in a directory that also has CLAUDE.md",
  },
  {
    harness: "Cursor",
    loads: ".cursor/rules/*.mdc and AGENTS.md; legacy .cursorrules",
    ignoresOrDuplicates: "plain CLAUDE.md is not the primary Cursor rule source",
  },
  {
    harness: "GitHub Copilot",
    loads: ".github/copilot-instructions.md, path instructions, and the nearest AGENTS.md; a root CLAUDE.md can also apply",
    ignoresOrDuplicates: "overlapping files can all be provided, which duplicates guidance",
  },
  {
    harness: "Zed",
    loads: "the first match of .rules, .cursorrules, .windsurfrules, .clinerules, .github/copilot-instructions.md, AGENT.md, AGENTS.md, CLAUDE.md, GEMINI.md",
    ignoresOrDuplicates: "later files in that list are ignored when an earlier file exists",
  },
  {
    harness: "Aider",
    loads: "only files named with --read or read: in .aider.conf.yml (often CONVENTIONS.md)",
    ignoresOrDuplicates: "CLAUDE.md and AGENTS.md are unused unless explicitly loaded",
  },
  {
    harness: "Goose",
    loads: "AGENTS.md and .goosehints",
    ignoresOrDuplicates: "CLAUDE.md is not the Goose project hint file",
  },
  {
    harness: "Windsurf",
    loads: "AGENTS.md plus .windsurf/rules and legacy .windsurfrules",
    ignoresOrDuplicates: "CLAUDE.md is not the Windsurf rule source",
  },
  {
    harness: "Cline",
    loads: ".clinerules / .cline/rules and AGENTS.md when enabled",
    ignoresOrDuplicates: "CLAUDE.md is not the Cline rule source",
  },
  {
    harness: "Continue",
    loads: ".continue/rules",
    ignoresOrDuplicates: "root CLAUDE.md / AGENTS.md are unused unless copied into Continue rules",
  },
];

const EXTRA_DIR_SPECS: Array<{ relative: string; family: string; label: string }> = [
  { relative: path.join(".cursor", "rules"), family: "cursor", label: ".cursor/rules" },
  { relative: ".clinerules", family: "cline", label: ".clinerules" },
  { relative: path.join(".cline", "rules"), family: "cline", label: ".cline/rules" },
  { relative: path.join(".windsurf", "rules"), family: "windsurf", label: ".windsurf/rules" },
  { relative: path.join(".continue", "rules"), family: "continue", label: ".continue/rules" },
];

export async function findInstructionCoexistence(root: string): Promise<LintFinding[]> {
  const findings: LintFinding[] = [];
  await walk(root, root, findings);
  return findings;
}

async function walk(dir: string, root: string, findings: LintFinding[]): Promise<void> {
  if (!(await isDirectory(dir))) {
    return;
  }
  const present = await presentInstructionFiles(dir);
  const families = new Set(present.map((item) => item.family));
  if (families.size >= 2) {
    const relativeDir = path.relative(root, dir).split(path.sep).join("/") || ".";
    findings.push({
      id: "instruction-file-coexistence",
      severity: "warning",
      path: relativeDir,
      message: formatCoexistenceMessage(relativeDir, present),
      hint: "rigswap warns only and never edits or deletes CLAUDE.md, AGENTS.md, or other instruction files.",
    });
  }

  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    if (SKIP_DIR_NAMES.has(entry.name) || entry.name.startsWith(".")) {
      continue;
    }
    await walk(path.join(dir, entry.name), root, findings);
  }
}

async function presentInstructionFiles(
  dir: string,
): Promise<Array<{ family: string; label: string }>> {
  const present: Array<{ family: string; label: string }> = [];
  for (const spec of INSTRUCTION_FILE_SPECS) {
    if (await pathExists(path.join(dir, spec.relative))) {
      present.push({ family: spec.family, label: spec.label });
    }
  }
  for (const spec of EXTRA_DIR_SPECS) {
    if (await directoryHasFiles(path.join(dir, spec.relative))) {
      present.push({ family: spec.family, label: spec.label });
    }
  }
  return present;
}

async function directoryHasFiles(dir: string): Promise<boolean> {
  if (!(await isDirectory(dir))) {
    return false;
  }
  const entries = await readdir(dir, { withFileTypes: true });
  return entries.some((entry) => entry.isFile() || entry.isDirectory());
}

function formatCoexistenceMessage(
  relativeDir: string,
  present: Array<{ family: string; label: string }>,
): string {
  const files = present.map((item) => item.label).join(", ");
  const loadLines = HARNESS_LOAD_RULES.map((rule) => `  ${rule.harness}: ${shortLoad(rule)}`);
  return [`Instruction files coexist in ${relativeDir}: ${files}.`, "Each harness loads:", ...loadLines].join("\n");
}

function shortLoad(rule: HarnessLoadRule): string {
  switch (rule.harness) {
    case "Claude Code":
      return "CLAUDE.md; AGENTS.md only if no project CLAUDE.md";
    case "Codex":
      return "AGENTS.md / AGENTS.override.md; ignores CLAUDE.md";
    case "OpenCode":
      return "AGENTS.md; CLAUDE.md only as a fallback";
    case "Amp":
      return "AGENTS.md; CLAUDE.md fallback";
    case "Cursor":
      return ".cursor/rules and AGENTS.md";
    case "GitHub Copilot":
      return "copilot-instructions, AGENTS.md, and possibly CLAUDE.md";
    case "Zed":
      return "first match of .rules, .cursorrules, AGENTS.md, CLAUDE.md, …";
    case "Aider":
      return "only files named in --read / .aider.conf.yml";
    case "Goose":
      return "AGENTS.md and .goosehints";
    case "Windsurf":
      return "AGENTS.md and .windsurf/rules";
    case "Cline":
      return ".clinerules and AGENTS.md when enabled";
    case "Continue":
      return ".continue/rules";
    default:
      return rule.loads;
  }
}
