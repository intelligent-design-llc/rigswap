import path from "node:path";
import { isSimpleDirGlob } from "../mappers.js";
import { demoteMarkdownHeadings } from "../markdown.js";
import type { AgentDoc, CommandDoc, InstructionDoc, PlanItem, PlannedFile, ProjectIR, RuleDoc } from "../types.js";
import { MANAGED_END, MANAGED_START } from "../version.js";

export interface AgentsMdEmission {
  files: PlannedFile[];
  items: PlanItem[];
}

export function emitAgentsMd(ir: ProjectIR): AgentsMdEmission {
  const files: PlannedFile[] = [];
  const items: PlanItem[] = [];
  const rulesByDir = new Map<string, RuleDoc[]>();
  const rootRules: RuleDoc[] = [];

  for (const rule of ir.rules) {
    const simple = rule.paths.length === 1 ? isSimpleDirGlob(rule.paths[0] ?? "") : undefined;
    if (simple) {
      const list = rulesByDir.get(simple) ?? [];
      list.push(rule);
      rulesByDir.set(simple, list);
    } else {
      rootRules.push(rule);
    }
  }

  const repoCommands = ir.commands.filter((command) => command.source.scope === "repo");
  const rootInstructions = ir.instructions.filter(
    (doc) => doc.source.scope === "repo" && !doc.relativePath.includes("/") && !doc.local,
  );
  const nestedInstructions = ir.instructions.filter(
    (doc) => doc.source.scope === "repo" && doc.relativePath.includes("/") && !doc.local,
  );
  const localInstructions = ir.instructions.filter((doc) => doc.local);
  const globalInstructions = ir.instructions.filter((doc) => doc.source.scope === "global" && !doc.local);

  if (rootInstructions.length > 0 || rootRules.length > 0 || repoCommands.length > 0 || hasGuidance(ir)) {
    const content = renderAgentsMd({
      title: "Project instructions",
      instructions: rootInstructions,
      rules: rootRules,
      commands: repoCommands,
      permissions: ir.permissions,
      agents: ir.agents.filter((agent) => agent.source.scope === "repo"),
    });
    const sourceLabel = rootInstructions[0]?.relativePath ?? "project instructions";
    files.push(planned(ir.root, "AGENTS.md", content, "exact", sourceLabel, "Canonical portable instructions"));
    items.push({
      source: sourceLabel,
      destination: "AGENTS.md",
      fidelity: rootRules.length > 0 ? "partial" : "exact",
      notes: `${sourceLabel} is left untouched. AGENTS.md is the portable copy.`,
    });
  }

  for (const doc of nestedInstructions) {
    const dest = doc.relativePath.replace(/CLAUDE\.md$/, "AGENTS.md");
    files.push(
      planned(ir.root, dest, renderAgentsMd({ title: "Project instructions", instructions: [doc], rules: [] }), "exact", doc.relativePath, "Nested instructions"),
    );
    items.push({
      source: doc.relativePath,
      destination: dest,
      fidelity: "exact",
      notes: "Nested CLAUDE.md copied to nested AGENTS.md.",
    });
  }

  for (const [dir, rules] of rulesByDir) {
    const dest = `${dir}/AGENTS.md`;
    files.push(
      planned(
        ir.root,
        dest,
        renderAgentsMd({ title: `${dir} instructions`, instructions: [], rules }),
        "partial",
        rules.map((rule) => rule.source.path).join(", "),
        "Path-scoped Claude rules",
      ),
    );
    items.push({
      source: rules.map((rule) => path.basename(rule.source.path)).join(", "),
      destination: dest,
      fidelity: "partial",
      notes: "Simple directory globs become nested AGENTS.md files.",
    });
  }

  for (const doc of localInstructions) {
    const dest = doc.relativePath.replace(/CLAUDE\.local\.md$/, "AGENTS.local.md");
    files.push(
      planned(
        ir.root,
        dest,
        renderAgentsMd({ title: "Local instructions", instructions: [doc], rules: [] }),
        "partial",
        doc.relativePath,
        "Personal notes; keep untracked",
      ),
    );
    items.push({
      source: doc.relativePath,
      destination: dest,
      fidelity: "partial",
      notes: "Local instructions are not standardized; gitignore AGENTS.local.md.",
    });
  }

  for (const doc of globalInstructions) {
    const content = renderAgentsMd({
      title: "User instructions",
      instructions: [doc],
      rules: [],
      permissions: ir.globalPermissions ?? ir.permissions,
      agents: ir.agents.filter((agent) => agent.source.scope === "global"),
    });
    files.push({
      path: "~/.config/opencode/AGENTS.md",
      absolutePath: path.join(ir.homeDir, ".config", "opencode", "AGENTS.md"),
      content,
      encoding: "utf8",
      fidelity: "exact",
      source: doc.source.path,
      target: "agents-md",
      reason: "Global user instructions",
    });
    files.push({
      path: "~/.codex/AGENTS.md",
      absolutePath: path.join(ir.homeDir, ".codex", "AGENTS.md"),
      content,
      encoding: "utf8",
      fidelity: "exact",
      source: doc.source.path,
      target: "codex",
      reason: "Codex user-level instructions",
    });
    items.push({
      source: doc.source.path,
      destination: "~/.config/opencode/AGENTS.md",
      fidelity: "exact",
      notes: "Global CLAUDE.md maps to OpenCode user AGENTS.md.",
    });
  }

  return { files, items };
}

function renderAgentsMd(input: {
  title: string;
  instructions: InstructionDoc[];
  rules: RuleDoc[];
  commands?: CommandDoc[];
  permissions?: ProjectIR["permissions"];
  agents?: ProjectIR["agents"];
}): string {
  const firstInstruction = input.instructions[0]?.content.trimStart() ?? "";
  const skipGeneratedTitle = /^#\s+/.test(firstInstruction);
  const parts = [MANAGED_START];
  if (!skipGeneratedTitle) {
    parts.push(`# ${input.title}`, "");
  }
  for (const doc of input.instructions) {
    parts.push(doc.content.trimEnd(), "");
  }
  if (input.rules.length > 0) {
    parts.push("## Rules");
    for (const rule of input.rules) {
      const scope = rule.paths.length > 0 ? ` (${rule.paths.join(", ")})` : "";
      parts.push(`### ${rule.name}${scope}`, demoteMarkdownHeadings(rule.body.trim()), "");
    }
  }
  if (input.commands && input.commands.length > 0) {
    parts.push("## Commands");
    for (const command of input.commands) {
      const body = command.body.trim();
      parts.push(`### ${command.name}`);
      if (command.description) {
        parts.push(command.description, "");
      }
      parts.push(demoteMarkdownHeadings(stripLeadingCommandHeading(body, command.name)), "");
    }
  }
  if (input.permissions && (input.permissions.deny.length > 0 || input.permissions.ask.length > 0 || input.permissions.allow.length > 0)) {
    parts.push("## Permissions");
    if (input.permissions.deny.length > 0) {
      parts.push("Do not perform these denied actions:");
      for (const rule of input.permissions.deny) {
        parts.push(`- ${rule}`);
      }
      parts.push("");
    }
    if (input.permissions.ask.length > 0) {
      parts.push("Ask before:");
      for (const rule of input.permissions.ask) {
        parts.push(`- ${rule}`);
      }
      parts.push("");
    }
    if (input.permissions.allow.length > 0) {
      parts.push("Allowed:");
      for (const rule of input.permissions.allow) {
        parts.push(`- ${rule}`);
      }
      parts.push("");
    }
  }
  if (input.agents && input.agents.length > 0) {
    parts.push("## Subagents");
    for (const agent of input.agents) {
      parts.push(`### ${agent.name}`);
      if (agent.description) {
        parts.push(agent.description, "");
      }
      if (agent.tools && agent.tools.length > 0) {
        parts.push(`Tools: ${agent.tools.join(", ")}`, "");
      }
      parts.push(agent.body.trim(), "");
    }
  }
  parts.push(MANAGED_END, "");
  return parts.join("\n");
}

function hasGuidance(ir: ProjectIR): boolean {
  return ir.permissions.deny.length > 0 || ir.permissions.ask.length > 0 || ir.agents.length > 0;
}

function normalizeHeading(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ");
}

function commandBodyStartsWithHeading(body: string, name: string): boolean {
  const first = body.split(/\r?\n/).find((line) => line.trim() !== "");
  const heading = first?.match(/^#{1,6}\s+(.+?)\s*$/);
  return Boolean(heading?.[1] && normalizeHeading(heading[1]) === normalizeHeading(name));
}

function stripLeadingCommandHeading(body: string, name: string): string {
  if (!commandBodyStartsWithHeading(body, name)) {
    return body;
  }
  const lines = body.split(/\r?\n/);
  const index = lines.findIndex((line) => line.trim() !== "");
  return lines.slice(index + 1).join("\n").trim();
}

function planned(
  root: string,
  relativePath: string,
  content: string,
  fidelity: PlannedFile["fidelity"],
  source: string,
  reason: string,
): PlannedFile {
  return {
    path: relativePath,
    absolutePath: path.join(root, relativePath),
    content,
    encoding: "utf8",
    fidelity,
    source,
    target: "agents-md",
    reason,
  };
}
