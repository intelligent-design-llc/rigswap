import { findSecretsInObject, findSecretsInText, redactSecrets } from "./secrets.js";
import { INSTRUCTION_SIZE_LIMIT_BYTES } from "./version.js";
import type { LintFinding, ProjectIR } from "./types.js";
import { pathExists, readJsonIfExists, readTextIfExists } from "./fsutil.js";

export async function lintProject(ir: ProjectIR): Promise<LintFinding[]> {
  const findings: LintFinding[] = [];

  for (const doc of ir.instructions) {
    if (doc.bytes > INSTRUCTION_SIZE_LIMIT_BYTES) {
      findings.push({
        id: "oversized-instructions",
        severity: "warning",
        path: doc.source.path,
        message: `Instruction file is ${doc.bytes} bytes, above the ${INSTRUCTION_SIZE_LIMIT_BYTES} byte portability budget.`,
        hint: "Split durable rules into AGENTS.md sections or path-scoped files so local models keep a usable context window.",
      });
    }
    findings.push(...secretFindings(doc.source.path, doc.content));
  }

  for (const rule of ir.rules) {
    if (rule.frontmatterError) {
      findings.push({
        id: "invalid-frontmatter",
        severity: "error",
        path: rule.source.path,
        message: rule.frontmatterError,
      });
    }
    if (rule.usedGlobsKey) {
      findings.push({
        id: "paths-vs-globs",
        severity: "warning",
        path: rule.source.path,
        message: "Rule uses `globs:` instead of Claude Code `paths:`.",
        hint: "rigswap normalizes `globs:` to `paths:` during migration.",
      });
    }
    findings.push(...secretFindings(rule.source.path, rule.body));
  }

  for (const skill of ir.skills) {
    if (skill.frontmatterError) {
      findings.push({
        id: "invalid-frontmatter",
        severity: "error",
        path: skill.source.path,
        message: skill.frontmatterError,
      });
    }
    if (skill.allowedTools) {
      findings.push({
        id: "claude-only-skill-field",
        severity: "info",
        path: skill.source.path,
        message: "Skill sets Claude-only `allowed-tools`.",
        hint: "OpenCode and Codex ignore this field; review tool permissions after migration.",
      });
    }
    if (skill.hooks) {
      findings.push({
        id: "skill-hooks",
        severity: "warning",
        path: skill.source.path,
        message: "Skill defines inline hooks that do not map 1:1 onto portable SKILL.md.",
        hint: "Port hook behavior into an OpenCode plugin stub after migration.",
      });
    }
    findings.push(...secretFindings(skill.source.path, skill.body));
  }

  for (const command of ir.commands) {
    if (command.frontmatterError) {
      findings.push({
        id: "invalid-frontmatter",
        severity: "error",
        path: command.source.path,
        message: command.frontmatterError,
      });
    }
    findings.push(...secretFindings(command.source.path, command.body));
  }

  for (const agent of ir.agents) {
    if (agent.frontmatterError) {
      findings.push({
        id: "invalid-frontmatter",
        severity: "error",
        path: agent.source.path,
        message: agent.frontmatterError,
      });
    }
    findings.push(...secretFindings(agent.source.path, agent.body));
  }

  for (const hook of ir.hooks) {
    findings.push({
      id: "nonportable-hook",
      severity: "warning",
      path: hook.source.path,
      message: `Claude hook \`${hook.event}\`${hook.matcher ? ` (${hook.matcher})` : ""} needs a JS/TS plugin on OpenCode and a manual port on Codex.`,
      hint: "rigswap emits `.opencode/plugins/claude-hooks-compat.ts` with TODO markers; hooks are never dropped silently.",
    });
  }

  for (const server of ir.mcpServers) {
    findings.push(...objectSecretFindings(server.source.path, server.raw, server.id));
  }

  const settingsPaths = new Set(ir.hooks.map((hook) => hook.source.path));
  for (const settingsPath of settingsPaths) {
    if (await pathExists(settingsPath)) {
      try {
        const json = await readJsonIfExists(settingsPath);
        findings.push(...objectSecretFindings(settingsPath, json));
      } catch {
        findings.push({
          id: "invalid-json",
          severity: "error",
          path: settingsPath,
          message: "Settings file is not valid JSON.",
        });
      }
    }
  }

  for (const mcpPath of new Set(ir.mcpServers.map((server) => server.source.path))) {
    const text = await readTextIfExists(mcpPath);
    if (text) {
      findings.push(...secretFindings(mcpPath, text));
    }
  }

  return dedupeFindings(findings);
}

export function scoreCompatibility(ir: ProjectIR, findings: LintFinding[]): number {
  let score = 100;
  for (const finding of findings) {
    if (finding.severity === "error") score -= 12;
    else if (finding.severity === "warning") score -= 4;
    else score -= 1;
  }
  if (ir.hooks.length > 0) score -= 6;
  if (ir.permissions.allow.length + ir.permissions.deny.length > 0) score -= 3;
  if (ir.agents.length > 0) score -= 2;
  if (ir.instructions.some((doc) => doc.local)) score -= 2;
  return Math.max(0, Math.min(100, score));
}

function secretFindings(filePath: string, text: string): LintFinding[] {
  return findSecretsInText(filePath, text).map((hit) => ({
    id: "plaintext-secret",
    severity: "warning" as const,
    path: filePath,
    message: `Possible plaintext secret ${hit.redacted} found.`,
    hint: hit.hint,
  }));
}

function objectSecretFindings(filePath: string, value: unknown, prefix?: string): LintFinding[] {
  return findSecretsInObject(filePath, value, prefix).map((hit) => ({
    id: "plaintext-secret",
    severity: "warning" as const,
    path: filePath,
    message: `Possible plaintext secret at ${hit.key ?? "value"}: ${hit.redacted}.`,
    hint: hit.hint,
  }));
}

function dedupeFindings(findings: LintFinding[]): LintFinding[] {
  const seen = new Set<string>();
  const result: LintFinding[] = [];
  for (const finding of findings) {
    const key = `${finding.id}|${finding.path}|${finding.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({
      ...finding,
      message: redactSecrets(finding.message),
    });
  }
  return result;
}
