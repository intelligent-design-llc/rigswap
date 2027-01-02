import { findInstructionCoexistence } from "./coexist.js";
import { pathExists, readJsonIfExists, readTextIfExists } from "./fsutil.js";
import { stripFencedCodeBlocks } from "./markdown.js";
import { findSecretsInObject, findSecretsInText, redactSecrets } from "./secrets.js";
import { DEFAULT_TOOL_LINT_TARGETS, findToolNameHits } from "./tool-names.js";
import type { LintFinding, ProjectIR, TargetId } from "./types.js";
import { INSTRUCTION_SIZE_LIMIT_BYTES, WINDSURF_RULE_CHAR_LIMIT } from "./version.js";

export interface LintOptions {
  targets?: Array<TargetId | string>;
}

export async function lintProject(ir: ProjectIR, options: LintOptions = {}): Promise<LintFinding[]> {
  const findings: LintFinding[] = [...(ir.parseFindings ?? [])];
  const targets = options.targets && options.targets.length > 0 ? options.targets : DEFAULT_TOOL_LINT_TARGETS;

  for (const doc of ir.instructions) {
    if (doc.content.length > WINDSURF_RULE_CHAR_LIMIT) {
      findings.push({
        id: "windsurf-rule-size",
        severity: "warning",
        path: doc.source.path,
        message: `Instruction file is ${doc.content.length} characters, above Windsurf's ${WINDSURF_RULE_CHAR_LIMIT} character rule limit.`,
        hint: "Split durable instructions before migrating to Windsurf.",
      });
    }
    if (doc.bytes > INSTRUCTION_SIZE_LIMIT_BYTES) {
      findings.push({
        id: "oversized-instructions",
        severity: "warning",
        path: doc.source.path,
        message: `Instruction file is ${doc.bytes} bytes, above the ${INSTRUCTION_SIZE_LIMIT_BYTES} byte portability budget.`,
        hint: "Split durable rules into AGENTS.md sections or path-scoped files so local models keep a usable context window.",
      });
    }
    if (hasClaudeAtImport(doc.content)) {
      findings.push({
        id: "claude-at-import",
        severity: "warning",
        path: doc.source.path,
        message: "Claude `@path` imports are Claude-specific and should be reviewed or inlined.",
        hint: "Inline the imported file into AGENTS.md or replace the `@` import with a normal Markdown link.",
      });
    }
    findings.push(...secretFindings(doc.source.path, doc.content));
    findings.push(...toolNameFindings(doc.source.path, doc.content, targets));
  }

  for (const rule of ir.rules) {
    if (rule.frontmatterError) {
      findings.push({
        id: "malformed-frontmatter",
        severity: "warning",
        path: rule.source.path,
        message: rule.frontmatterError,
        hint: "Fix the YAML frontmatter. rigswap recovered simple `key: value` fields when possible.",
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
    if (rule.body.length > WINDSURF_RULE_CHAR_LIMIT) {
      findings.push({
        id: "windsurf-rule-size",
        severity: "warning",
        path: rule.source.path,
        message: `Rule is ${rule.body.length} characters, above Windsurf's ${WINDSURF_RULE_CHAR_LIMIT} character limit.`,
        hint: "Split the rule before migrating to Windsurf.",
      });
    }
    findings.push(...secretFindings(rule.source.path, rule.body));
    findings.push(...(await toolNameFindingsForFile(rule.source.path, rule.body, targets)));
  }

  for (const skill of ir.skills) {
    if (skill.frontmatterError) {
      findings.push({
        id: "malformed-frontmatter",
        severity: "warning",
        path: skill.source.path,
        message: skill.frontmatterError,
        hint: "Fix the YAML frontmatter. rigswap recovered simple `key: value` fields when possible.",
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
    findings.push(...(await toolNameFindingsForFile(skill.source.path, skill.body, targets)));
  }

  for (const command of ir.commands) {
    if (command.frontmatterError) {
      findings.push({
        id: "malformed-frontmatter",
        severity: "warning",
        path: command.source.path,
        message: command.frontmatterError,
        hint: "Fix the YAML frontmatter. rigswap recovered simple `key: value` fields when possible.",
      });
    }
    if (command.body.includes(".claude/rules/")) {
      findings.push({
        id: "stale-claude-rule-path",
        severity: "warning",
        path: command.source.path,
        message: "Command body references `.claude/rules/`, which will not exist as a portable path after migration.",
        hint: "Point the command at AGENTS.md or inline the referenced rule.",
      });
    }
    if (command.allowedTools) {
      findings.push({
        id: "unconverted-command-allowed-tools",
        severity: "warning",
        path: command.source.path,
        message: "Command `allowed-tools` cannot be losslessly converted.",
        hint: "Review OpenCode command permissions after migration.",
      });
    }
    if (command.argumentHint) {
      findings.push({
        id: "unconverted-command-argument-hint",
        severity: "warning",
        path: command.source.path,
        message: "Command `argument-hint` cannot be losslessly converted.",
        hint: "Keep the hint in the command description if OpenCode should show it.",
      });
    }
    findings.push(...secretFindings(command.source.path, command.body));
    findings.push(...(await toolNameFindingsForFile(command.source.path, command.body, targets)));
  }

  for (const agent of ir.agents) {
    if (agent.frontmatterError) {
      findings.push({
        id: "malformed-frontmatter",
        severity: "warning",
        path: agent.source.path,
        message: agent.frontmatterError,
        hint: "Fix the YAML frontmatter. rigswap recovered simple `key: value` fields when possible.",
      });
    }
    if (agent.mcpServers !== undefined) {
      findings.push({
        id: "unconverted-agent-mcp",
        severity: "warning",
        path: agent.source.path,
        message: "Agent `mcpServers` cannot be losslessly converted.",
        hint: "Move those MCP servers into project `.mcp.json` or OpenCode MCP config.",
      });
    }
    findings.push(...secretFindings(agent.source.path, agent.body));
    findings.push(...(await toolNameFindingsForFile(agent.source.path, agent.body, targets)));
  }

  for (const hook of ir.hooks) {
    findings.push({
      id: "nonportable-hook",
      severity: "warning",
      path: hook.source.path,
      message: `Claude hook \`${hook.event}\`${hook.matcher ? ` (${hook.matcher})` : ""} needs a JS/TS plugin on OpenCode and a manual port on Codex, Cursor, Aider, and Windsurf.`,
      hint: "rigswap emits `.opencode/plugins/claude-hooks-compat.ts`; command and HTTP PreToolUse/PostToolUse hooks execute, prompt hooks and some lifecycle events stay [PARTIAL].",
    });
    for (const handler of hook.handlers) {
      if (handler.type === "prompt") {
        findings.push({
          id: "partial-prompt-hook",
          severity: "warning",
          path: hook.source.path,
          message: `[PARTIAL] Claude prompt hook on \`${hook.event}\` cannot call an LLM from the generated OpenCode plugin.`,
          hint: "Review the serialized prompt in the plugin and reimplement evaluation in the target harness.",
        });
      }
      if (handler.type === "http" && !handler.url) {
        findings.push({
          id: "partial-http-hook",
          severity: "warning",
          path: hook.source.path,
          message: `[PARTIAL] Claude HTTP hook on \`${hook.event}\` is missing a URL.`,
        });
      }
      if (
        hook.event !== "PreToolUse" &&
        hook.event !== "PostToolUse" &&
        hook.event !== "SessionStart" &&
        hook.event !== "UserPromptSubmit" &&
        hook.event !== "Stop" &&
        hook.event !== "SubagentStop" &&
        hook.event !== "Notification"
      ) {
        findings.push({
          id: "partial-hook-event",
          severity: "warning",
          path: hook.source.path,
          message: `[PARTIAL] Claude hook event \`${hook.event}\` has no OpenCode equivalent and needs manual review.`,
        });
      }
    }
  }

  for (const server of ir.mcpServers) {
    findings.push(...objectSecretFindings(server.source.path, server.raw, server.id));
    if (server.transport === "sse") {
      findings.push({
        id: "mcp-sse-transport",
        severity: "info",
        path: server.source.path,
        message: `MCP server \`${server.id}\` uses SSE. Targets that only speak Streamable HTTP may need a manual transport check.`,
      });
    }
    if (server.cwd) {
      findings.push({
        id: "unconverted-mcp-cwd",
        severity: "info",
        path: server.source.path,
        message: `MCP server \`${server.id}\` sets \`cwd\`, which is copied into OpenCode and Codex when those targets support it.`,
        hint: "Confirm the working directory after migration if the server requires it.",
      });
    }
    if (server.oauth !== undefined) {
      findings.push({
        id: "unconverted-mcp-oauth",
        severity: "warning",
        path: server.source.path,
        message: `MCP server \`${server.id}\` has an \`oauth\` block. Client IDs are rewritten to env placeholders; complete the OAuth login in the target harness.`,
        hint: "Re-run the target's MCP OAuth flow after migration. Secrets stay in environment variables.",
      });
    }
  }

  for (const feature of ir.unconverted) {
    findings.push({
      id: feature.id,
      severity: "warning",
      path: feature.path,
      message: feature.message,
      ...(feature.hint ? { hint: feature.hint } : {}),
    });
  }

  for (const settingsFile of ir.settingsFiles) {
    if (!settingsFile.local) {
      continue;
    }
    findings.push({
      id: "local-settings",
      severity: "warning",
      path: settingsFile.path,
      message: "`.claude/settings.local.json` is machine-local and is not merged into shared `opencode.json`.",
      hint: "Review local allow/ask/deny rules separately; keep committed harness config limited to shared settings.",
    });
  }

  const settingsPaths = new Set([
    ...ir.hooks.map((hook) => hook.source.path),
    ...ir.settingsFiles.map((file) => file.path),
  ]);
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
    if (mcpPath.endsWith(".json") && (await pathExists(mcpPath))) {
      try {
        await readJsonIfExists(mcpPath);
      } catch {
        findings.push({
          id: "invalid-json",
          severity: "error",
          path: mcpPath,
          message: "MCP config is not valid JSON.",
        });
      }
    }
  }

  findings.push(...(await findInstructionCoexistence(ir.root)));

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

const CLAUDE_AT_IMPORT =
  /(^|[^A-Za-z0-9._%+-])@((?:\.{1,2}\/)?(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._~/-]*|[A-Za-z0-9._-]+\.[A-Za-z0-9]+)/m;

export function hasClaudeAtImport(content: string): boolean {
  return CLAUDE_AT_IMPORT.test(stripFencedCodeBlocks(content));
}

async function toolNameFindingsForFile(
  filePath: string,
  fallback: string,
  targets: Array<TargetId | string>,
): Promise<LintFinding[]> {
  const text = (await readTextIfExists(filePath)) ?? fallback;
  return toolNameFindings(filePath, text, targets);
}

function toolNameFindings(filePath: string, text: string, targets: Array<TargetId | string>): LintFinding[] {
  const grouped = new Map<string, { line: number; tool: string; targets: string[]; rewrite?: string }>();
  for (const hit of findToolNameHits(text, targets)) {
    if (isGeneratedGuidanceHit(text, hit.line)) {
      continue;
    }
    const key = `${hit.line}:${hit.tool}`;
    const current = grouped.get(key) ?? { line: hit.line, tool: hit.tool, targets: [] };
    if (!current.targets.includes(hit.target)) {
      current.targets.push(hit.target);
    }
    if (!current.rewrite && hit.rewrite) {
      current.rewrite = hit.rewrite.equivalent ?? hit.rewrite.neutral;
    }
    grouped.set(key, current);
  }
  return [...grouped.values()].map((group) => ({
    id: "harness-tool-name",
    severity: "warning" as const,
    path: filePath,
    line: group.line,
    tool: group.tool,
    target: group.targets.join(","),
    message: `Line ${group.line}: \`${group.tool}\` is not a native tool on ${group.targets.join(", ")}.`,
    hint: group.rewrite
      ? `Safe rewrite: ${group.rewrite}. Re-run plan/migrate with --rewrite-tools to preview a dry-run diff before writing target files.`
      : "No safe automatic rewrite; review the reference manually.",
  }));
}

function isGeneratedGuidanceHit(text: string, line: number): boolean {
  const lines = text.split(/\r?\n/);
  let section = "";
  for (let index = 0; index < line && index < lines.length; index += 1) {
    const heading = lines[index]?.match(/^##\s+(.+)$/);
    if (heading?.[1]) {
      section = heading[1].trim().toLowerCase();
    }
  }
  const current = lines[line - 1] ?? "";
  return section === "permissions" || section === "subagents" || /^Tools:\s*/i.test(current);
}

function secretFindings(filePath: string, text: string): LintFinding[] {
  return findSecretsInText(filePath, text).map((hit) => ({
    id: "plaintext-secret",
    severity: "error" as const,
    path: filePath,
    message: `Possible plaintext secret ${hit.redacted} found.`,
    hint: hit.hint,
  }));
}

function objectSecretFindings(filePath: string, value: unknown, prefix?: string): LintFinding[] {
  return findSecretsInObject(filePath, value, prefix).map((hit) => ({
    id: "plaintext-secret",
    severity: "error" as const,
    path: filePath,
    message: `Possible plaintext secret at ${hit.key ?? "value"}: ${hit.redacted}.`,
    hint: hit.hint,
  }));
}

function secretDedupeToken(message: string): string {
  const redacted = message.match(/(?:[A-Za-z0-9._-]{2,8}…)?\[REDACTED\]/);
  return redacted?.[0] ?? message;
}

function dedupeFindings(findings: LintFinding[]): LintFinding[] {
  const seen = new Set<string>();
  const result: LintFinding[] = [];
  for (const finding of findings) {
    const key =
      finding.id === "plaintext-secret"
        ? `${finding.id}|${finding.path}|${secretDedupeToken(finding.message)}`
        : `${finding.id}|${finding.path}|${finding.line ?? ""}|${finding.tool ?? ""}|${finding.target ?? ""}|${finding.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({
      ...finding,
      message: redactSecrets(finding.message),
    });
  }
  return result;
}
