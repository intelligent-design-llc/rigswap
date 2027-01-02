import type {
  AgentDoc,
  CommandDoc,
  InstructionDoc,
  LintFinding,
  McpServer,
  ProjectIR,
  RuleDoc,
  SkillDoc,
  SourceId,
} from "../types.js";
import { buildGenericInventory, emptyIr } from "./shared.js";

export function mergeProjectIrs(parts: Array<{ source: SourceId; ir: ProjectIR }>): ProjectIR {
  if (parts.length === 0) {
    throw new Error("Cannot merge an empty source list.");
  }
  const first = parts[0];
  if (!first) {
    throw new Error("Cannot merge an empty source list.");
  }
  if (parts.length === 1 && first.source === "claude") {
    return first.ir;
  }

  const merged = emptyIr(first.ir.root, first.ir.homeDir, first.ir.scope);
  merged.sources = parts.map((part) => part.source);
  const findings: LintFinding[] = [];

  for (const part of parts) {
    findings.push(...(part.ir.parseFindings ?? []));
    merged.unconverted.push(...part.ir.unconverted);
    merged.settingsFiles.push(...part.ir.settingsFiles);
    merged.hooks.push(...part.ir.hooks);
    merged.permissions.allow.push(...part.ir.permissions.allow);
    merged.permissions.ask.push(...part.ir.permissions.ask);
    merged.permissions.deny.push(...part.ir.permissions.deny);
    mergePermissionSet(merged.repoPermissions, part.ir.repoPermissions);
    mergePermissionSet(merged.globalPermissions, part.ir.globalPermissions);
    if (part.ir.permissions.defaultMode && !merged.permissions.defaultMode) {
      merged.permissions.defaultMode = part.ir.permissions.defaultMode;
    }
    for (const [key, value] of Object.entries(part.ir.env)) {
      if (merged.env[key] === undefined) {
        merged.env[key] = value;
      }
    }
    if (part.ir.model && !merged.model) {
      merged.model = part.ir.model;
    } else if (part.ir.model && merged.model && part.ir.model.raw !== merged.model.raw) {
      findings.push({
        id: "source-conflict",
        severity: "warning",
        path: part.ir.model.raw,
        message: `Model conflict: keeping \`${merged.model.raw}\` and ignoring \`${part.ir.model.raw}\` from ${part.source}.`,
        hint: "Review the merged model tier after migration.",
      });
    }
    mergeInstructions(merged, part, findings);
    mergeNamed(merged.rules, part.ir.rules, "rule", part.source, findings, (rule) => rule.name);
    mergeNamed(merged.skills, part.ir.skills, "skill", part.source, findings, (skill) => skill.dirName);
    mergeNamed(merged.commands, part.ir.commands, "command", part.source, findings, (command) => command.name);
    mergeNamed(merged.agents, part.ir.agents, "agent", part.source, findings, (agent) => agent.name);
    mergeMcp(merged, part, findings);
    for (const protectedPath of part.ir.protectedPaths ?? collectSourcePaths(part.ir)) {
      merged.protectedPaths = merged.protectedPaths ?? [];
      if (!merged.protectedPaths.includes(protectedPath)) {
        merged.protectedPaths.push(protectedPath);
      }
    }
  }

  merged.parseFindings = findings;
  merged.artifacts = parts.length === 1 && first.source === "claude" ? first.ir.artifacts : buildGenericInventory(merged);
  return merged;
}

function mergePermissionSet(
  target: ProjectIR["permissions"] | undefined,
  source: ProjectIR["permissions"] | undefined,
): void {
  if (!target || !source) {
    return;
  }
  target.allow.push(...source.allow);
  target.ask.push(...source.ask);
  target.deny.push(...source.deny);
  if (source.defaultMode && !target.defaultMode) {
    target.defaultMode = source.defaultMode;
  }
}

function mergeInstructions(
  merged: ProjectIR,
  part: { source: SourceId; ir: ProjectIR },
  findings: LintFinding[],
): void {
  for (const doc of part.ir.instructions) {
    const duplicate = merged.instructions.find(
      (existing) => existing.relativePath === doc.relativePath && existing.source.scope === doc.source.scope,
    );
    if (duplicate) {
      findings.push({
        id: duplicate.content === doc.content ? "source-duplicate" : "source-conflict",
        severity: "warning",
        path: doc.source.path,
        message:
          duplicate.content === doc.content
            ? `Duplicate instruction \`${doc.relativePath}\` from ${part.source}; keeping ${duplicate.source.path}.`
            : `Instruction conflict for \`${doc.relativePath}\` from ${part.source}; keeping ${duplicate.source.path}.`,
        hint: "Review both instruction files so no source content is dropped silently.",
      });
      if (duplicate.content !== doc.content) {
        merged.instructions.push(doc);
      }
      continue;
    }
    merged.instructions.push(doc);
  }
}

function mergeNamed<T extends InstructionDoc | RuleDoc | SkillDoc | CommandDoc | AgentDoc>(
  target: T[],
  incoming: T[],
  kind: string,
  source: SourceId,
  findings: LintFinding[],
  keyOf: (item: T) => string,
): void {
  for (const item of incoming) {
    const existing = target.find((candidate) => keyOf(candidate) === keyOf(item));
    if (existing) {
      findings.push({
        id: "source-conflict",
        severity: "warning",
        path: item.source.path,
        message: `Duplicate ${kind} \`${keyOf(item)}\` from ${source}; keeping ${existing.source.path}.`,
        hint: "Rename or reconcile overlapping source artifacts before migrating.",
      });
      continue;
    }
    target.push(item);
  }
}

function mergeMcp(
  merged: ProjectIR,
  part: { source: SourceId; ir: ProjectIR },
  findings: LintFinding[],
): void {
  for (const server of part.ir.mcpServers) {
    const existing = merged.mcpServers.find((candidate) => candidate.id === server.id);
    if (!existing) {
      merged.mcpServers.push(server);
      continue;
    }
    const same = mcpSignature(existing) === mcpSignature(server);
    findings.push({
      id: same ? "source-duplicate" : "source-conflict",
      severity: "warning",
      path: server.source.path,
      message: same
        ? `Duplicate MCP server \`${server.id}\` from ${part.source}; keeping ${existing.source.path}.`
        : `MCP server \`${server.id}\` differs between ${existing.source.path} and ${server.source.path}; keeping the first definition.`,
      hint: "Reconcile MCP server definitions so credentials and transports stay consistent.",
    });
  }
}

function mcpSignature(server: McpServer): string {
  return JSON.stringify({
    transport: server.transport,
    command: server.command,
    args: server.args,
    url: server.url,
    env: server.env,
    headers: server.headers,
  });
}

export function collectSourcePaths(ir: ProjectIR): string[] {
  const paths = new Set<string>(ir.protectedPaths ?? []);
  for (const doc of ir.instructions) paths.add(doc.source.path);
  for (const rule of ir.rules) paths.add(rule.source.path);
  for (const skill of ir.skills) paths.add(skill.source.path);
  for (const command of ir.commands) paths.add(command.source.path);
  for (const agent of ir.agents) paths.add(agent.source.path);
  for (const server of ir.mcpServers) paths.add(server.source.path);
  for (const hook of ir.hooks) paths.add(hook.source.path);
  for (const settings of ir.settingsFiles) paths.add(settings.path);
  return [...paths];
}
