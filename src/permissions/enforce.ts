import { codexPrefixMatches, parseCodexPrefixRules } from "../codex-rules.js";
import type { OpenCodeVersion, PermissionSet, TargetId } from "../types.js";
import {
  claudePathMatches as matchClaudePath,
  codexFilesystemPaths,
  openCodePathResources,
  pathMatchMatrix,
  type PathScope,
} from "./paths.js";

export function claudePathMatches(pattern: string, sample: string, options: { scope?: PathScope } = {}): boolean {
  return matchClaudePath(pattern, sample, { effect: "deny", ...(options.scope ? { scope: options.scope } : {}) });
}

export type { PathScope };

export type EnforcementStatus = "ENFORCED" | "PARTIAL" | "UNENFORCED";

export interface PermissionRule {
  raw: string;
  tool: string;
  pattern?: string;
  effect: "allow" | "ask" | "deny";
}

export interface EnforcementResult {
  rule: string;
  effect: PermissionRule["effect"];
  target: TargetId | "opencode" | "codex" | "cursor";
  status: EnforcementStatus;
  unblocked: string[];
  note: string;
}

export interface OpenCodePermissionRule {
  action: string;
  resource: string;
  effect: "allow" | "ask" | "deny";
}

export function parsePermissionRule(raw: string, effect: PermissionRule["effect"]): PermissionRule {
  const trimmed = raw.trim();
  const match = trimmed.match(/^([A-Za-z0-9_]+)(?:\((.*)\))?$/);
  if (!match?.[1]) {
    return { raw: trimmed, tool: trimmed, effect };
  }
  return {
    raw: trimmed,
    tool: match[1],
    ...(match[2] !== undefined ? { pattern: match[2] } : {}),
    effect,
  };
}

export function permissionRules(permissions: PermissionSet): PermissionRule[] {
  return [
    ...permissions.allow.map((rule) => parsePermissionRule(rule, "allow")),
    ...permissions.ask.map((rule) => parsePermissionRule(rule, "ask")),
    ...permissions.deny.map((rule) => parsePermissionRule(rule, "deny")),
  ];
}

export function claudeBashMatches(pattern: string | undefined, command: string): boolean {
  if (pattern === undefined || pattern === "*") {
    return true;
  }
  const normalized = pattern.endsWith(":*") ? `${pattern.slice(0, -2)} *` : pattern;
  return globMatch(normalized, command, { trailingBare: normalized.endsWith(" *") && countStars(normalized) === 1 });
}

export function openCodeMatches(resource: string, value: string): boolean {
  if (resource.endsWith(" *") && value === resource.slice(0, -2)) {
    return true;
  }
  return globMatch(resource, value, { trailingBare: false });
}

export function openCodeDecision(
  rules: OpenCodePermissionRule[],
  action: string,
  resource: string,
): "allow" | "ask" | "deny" | undefined {
  let decision: "allow" | "ask" | "deny" | undefined;
  for (const rule of rules) {
    if ((rule.action === action || rule.action === "*") && openCodeMatches(rule.resource, resource)) {
      decision = rule.effect;
    }
  }
  return decision;
}

export function classifyRule(
  rule: PermissionRule,
  target: "opencode" | "codex" | "cursor",
  options: { scope?: PathScope; opencodeVersion?: OpenCodeVersion; webfetchAllows?: boolean } = {},
): EnforcementResult {
  const scope = options.scope ?? "project";
  if (target === "opencode") {
    return classifyOpenCode(rule, scope, options.opencodeVersion, Boolean(options.webfetchAllows));
  }
  if (target === "codex") {
    return classifyCodex(rule, scope);
  }
  return classifyCursor(rule);
}

export function mapOpenCodeRule(rule: PermissionRule): OpenCodePermissionRule {
  return mapOpenCodeRules(rule)[0] ?? {
    action: openCodeAction(rule.tool),
    resource: openCodeResource(rule),
    effect: rule.effect,
  };
}

export function mapOpenCodeRules(rule: PermissionRule, scope: PathScope = "project"): OpenCodePermissionRule[] {
  if (rule.tool === "Read" || rule.tool === "Edit" || rule.tool === "Write") {
    const resources = rule.pattern ? openCodePathResources(rule.pattern, rule.effect, scope) : ["*"];
    return (resources.length > 0 ? resources : [openCodeResource(rule)]).map((resource) => ({
      action: openCodeAction(rule.tool),
      resource,
      effect: rule.effect,
    }));
  }
  return [{
    action: openCodeAction(rule.tool),
    resource: openCodeResource(rule),
    effect: rule.effect,
  }];
}

export function orderOpenCodePermissions(
  existing: OpenCodePermissionRule[],
  generated: OpenCodePermissionRule[],
): OpenCodePermissionRule[] {
  const existingDenies = existing.filter((rule) => rule.effect === "deny");
  const existingRest = existing.filter((rule) => rule.effect !== "deny");
  const generatedAllows = generated.filter((rule) => rule.effect === "allow");
  const generatedAsks = generated.filter((rule) => rule.effect === "ask");
  const generatedDenies = generated.filter((rule) => rule.effect === "deny");
  return dedupeRules([...existingRest, ...generatedAllows, ...generatedAsks, ...existingDenies, ...generatedDenies]);
}

export function codexPartialPrefix(rule: PermissionRule): string[] | undefined {
  if (rule.tool !== "Bash" || !rule.pattern || !rule.pattern.endsWith("*") || rule.pattern.endsWith(" *") || rule.pattern.endsWith(":*")) {
    return undefined;
  }
  const stem = rule.pattern.slice(0, -1).trim();
  if (!stem || stem.includes("*")) {
    return undefined;
  }
  const tokens = stem.split(/\s+/).filter(Boolean);
  return tokens.length > 0 ? tokens : undefined;
}

export function codexPrefixFor(rule: PermissionRule): string[] | undefined {
  if (rule.tool !== "Bash" || !rule.pattern || rule.pattern === "*") {
    return undefined;
  }
  const normalized = rule.pattern.endsWith(":*") ? `${rule.pattern.slice(0, -2)} *` : rule.pattern;
  if (!normalized.endsWith(" *") && normalized.includes("*")) {
    return undefined;
  }
  const prefix = normalized.endsWith(" *") ? normalized.slice(0, -2) : normalized;
  if (!prefix || prefix.includes("*") || prefix.includes("?")) {
    return undefined;
  }
  return prefix.split(/\s+/).filter(Boolean);
}

export function summarizeEnforcement(results: EnforcementResult[]): string {
  if (results.length === 0) {
    return "Permission enforcement: no permission rules.\n";
  }
  const lines = ["Permission enforcement:"];
  for (const result of results) {
    const extra = result.unblocked.length > 0 ? ` Unblocked examples: ${result.unblocked.join("; ")}.` : "";
    lines.push(`  [${result.status}] ${result.target} ${result.effect} ${result.rule}: ${result.note}${extra}`);
  }
  return `${lines.join("\n")}\n`;
}

export function enforcementFindings(results: EnforcementResult[]): Array<{
  id: string;
  severity: "warning";
  path: string;
  message: string;
}> {
  return results
    .filter((result) => result.effect === "deny" && result.status !== "ENFORCED")
    .map((result) => ({
      id: "permission-enforcement",
      severity: "warning" as const,
      path: result.target,
      message: `${result.status} deny rule ${result.rule} on ${result.target}. ${result.note}${
        result.unblocked.length > 0 ? ` Unblocked examples: ${result.unblocked.join("; ")}.` : ""
      }`,
    }));
}

function classifyOpenCode(
  rule: PermissionRule,
  scope: PathScope,
  version: OpenCodeVersion | undefined,
  webfetchAllows: boolean,
): EnforcementResult {
  if (version === "v1" && (rule.tool === "WebFetch" || rule.tool === "webfetch") && rule.pattern && rule.pattern !== "*") {
    if (rule.effect === "deny" && !webfetchAllows) {
      return {
        rule: rule.raw,
        effect: rule.effect,
        target: "opencode",
        status: "PARTIAL",
        unblocked: [],
        note: "OpenCode V1 webfetch accepts only a single action, so this domain deny is broadened to webfetch deny.",
      };
    }
    return {
      rule: rule.raw,
      effect: rule.effect,
      target: "opencode",
      status: "UNENFORCED",
      unblocked: sampleCommands(rule, scope),
      note: "OpenCode V1 webfetch cannot express a domain-specific rule without emitting an invalid object.",
    };
  }
  if ((rule.tool === "Read" || rule.tool === "Edit" || rule.tool === "Write") && rule.pattern) {
    const resources = openCodePathResources(rule.pattern, rule.effect, scope);
    if (resources.length === 0) {
      return {
        rule: rule.raw,
        effect: rule.effect,
        target: "opencode",
        status: "UNENFORCED",
        unblocked: sampleCommands(rule, scope),
        note: "OpenCode checks worktree-relative paths, so home, absolute, or escaping path rules do not match the emitted resource.",
      };
    }
  }
  const mapped = mapOpenCodeRules(rule, scope);
  const samples = sampleCommands(rule, scope);
  const mismatches = samples.filter((sample) => {
    const claude = ruleMatchesSample(rule, sample, scope);
    const openCode = openCodeDecision(mapped, mapped[0]?.action ?? "read", sample) === rule.effect;
    return claude !== openCode;
  });
  if (mismatches.length === 0) {
    return {
      rule: rule.raw,
      effect: rule.effect,
      target: "opencode",
      status: "ENFORCED",
      unblocked: [],
      note: "OpenCode last-match-wins rule covers the Claude matcher for the sampled commands.",
    };
  }
  return {
    rule: rule.raw,
    effect: rule.effect,
    target: "opencode",
    status: "PARTIAL",
    unblocked: mismatches,
    note: "OpenCode matching differs from the Claude rule for some commands.",
  };
}

function classifyCodex(rule: PermissionRule, scope: PathScope): EnforcementResult {
  if (rule.tool === "Read" || rule.tool === "Edit" || rule.tool === "Write") {
    if (!rule.pattern) {
      return unenforced(rule, "codex", "Codex filesystem profiles need a path.", scope);
    }
    const mapped = codexFilesystemPaths(rule.pattern, scope);
    if (mapped.skipped || (mapped.absolute.length === 0 && mapped.workspace.length === 0)) {
      return unenforced(rule, "codex", mapped.skipped ?? "Codex filesystem profiles need a safe path.", scope);
    }
    const samples = sampleCommands(rule, scope);
    const unblocked = samples.filter((sample) => ruleMatchesSample(rule, sample, scope) && !codexPathBlocked(mapped, sample));
    if (rule.tool !== "Read") {
      return {
        rule: rule.raw,
        effect: rule.effect,
        target: "codex",
        status: unblocked.length > 0 ? "PARTIAL" : "PARTIAL",
        unblocked,
        note: "Codex filesystem deny blocks both reads and writes for this path.",
      };
    }
    if (unblocked.length > 0) {
      return {
        rule: rule.raw,
        effect: rule.effect,
        target: "codex",
        status: "PARTIAL",
        unblocked,
        note: "Codex filesystem matching does not cover every Claude path match.",
      };
    }
    return {
      rule: rule.raw,
      effect: rule.effect,
      target: "codex",
      status: "ENFORCED",
      unblocked: [],
      note: "Mapped to Codex filesystem denies covering the Claude path matcher.",
    };
  }
  const prefix = codexPrefixFor(rule) ?? codexPartialPrefix(rule);
  if (!prefix) {
    return unenforced(rule, "codex", "Codex execpolicy matches ordered literal prefixes and cannot express this rule.", scope);
  }
  const samples = sampleCommands(rule, scope);
  const unblocked = samples.filter((sample) => ruleMatchesSample(rule, sample, scope) && !codexPrefixMatches(prefix, tokenize(sample)));
  const broader = samples.filter((sample) => !ruleMatchesSample(rule, sample, scope) && codexPrefixMatches(prefix, tokenize(sample)));
  if (unblocked.length === 0 && broader.length === 0) {
    return {
      rule: rule.raw,
      effect: rule.effect,
      target: "codex",
      status: "ENFORCED",
      unblocked: [],
      note: `Codex prefix ${JSON.stringify(prefix)} matches the Claude rule for the sampled commands.`,
    };
  }
  return {
    rule: rule.raw,
    effect: rule.effect,
    target: "codex",
    status: "PARTIAL",
    unblocked,
    note: "Codex prefix matching is narrower or broader than the Claude rule.",
  };
}

function classifyCursor(rule: PermissionRule): EnforcementResult {
  const supported = rule.tool === "Bash" || rule.tool === "Read" || rule.tool === "Edit" || rule.tool === "Write" || rule.tool === "WebFetch";
  if (!supported) {
    return unenforced(rule, "cursor", "Cursor CLI permissions accept a limited token set; this rule stays guidance.");
  }
  return {
    rule: rule.raw,
    effect: rule.effect,
    target: "cursor",
    status: "PARTIAL",
    unblocked: [],
    note: "Rule is written to .cursor/cli.json; Cursor CLI matching is not identical to Claude for every pattern.",
  };
}

function unenforced(rule: PermissionRule, target: EnforcementResult["target"], note: string, scope: PathScope = "project"): EnforcementResult {
  return { rule: rule.raw, effect: rule.effect, target, status: "UNENFORCED", unblocked: sampleCommands(rule, scope), note };
}

function ruleMatchesSample(rule: PermissionRule, sample: string, scope: PathScope = "project"): boolean {
  if (rule.tool === "Bash") {
    return claudeBashMatches(rule.pattern, sample);
  }
  if (!rule.pattern) {
    return true;
  }
  return matchClaudePath(rule.pattern, sample, { effect: rule.effect, scope });
}

function sampleCommands(rule: PermissionRule, scope: PathScope = "project"): string[] {
  if (rule.tool !== "Bash") {
    if (!rule.pattern) {
      return ["sample"];
    }
    return pathMatchMatrix(rule.pattern, rule.effect, scope);
  }
  const base = (rule.pattern ?? "*").replace(/:\*$/, "").replace(/\*$/, "").trim() || "command";
  return [
    base,
    `${base} extra`,
    `${base}-suffix`,
    `${base}d`,
    "git push origin main --force",
    "curl https://example.com",
    "rmdir",
    "unrelated",
  ];
}

function openCodeAction(tool: string): string {
  if (tool === "Bash") return "shell";
  if (tool === "Edit" || tool === "Write") return "edit";
  if (tool === "Task" || tool === "Agent") return "subagent";
  return tool.toLowerCase();
}

function openCodeResource(rule: PermissionRule): string {
  if (!rule.pattern) {
    return "*";
  }
  const normalized = rule.pattern.endsWith(":*") ? `${rule.pattern.slice(0, -2)} *` : rule.pattern;
  if (rule.tool === "Read" || rule.tool === "Edit" || rule.tool === "Write") {
    return normalized.replace(/^\.\//, "");
  }
  return normalized;
}

function globMatch(pattern: string, value: string, options: { trailingBare: boolean }): boolean {
  if (options.trailingBare && pattern.endsWith(" *") && value === pattern.slice(0, -2)) {
    return true;
  }
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`).test(value);
}

function countStars(pattern: string): number {
  return [...pattern].filter((char) => char === "*").length;
}

function codexPathBlocked(
  mapped: { absolute: string[]; workspace: string[] },
  sample: string,
): boolean {
  const relative = sample.replace(/^\.\//, "");
  return [...mapped.workspace, ...mapped.absolute].some((pattern) => {
    const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0000/g, ".*");
    return new RegExp(`^${escaped}$`).test(relative) || new RegExp(`^${escaped}$`).test(sample);
  });
}

function tokenize(command: string): string[] {
  return command.split(/\s+/).filter(Boolean);
}

function dedupeRules(rules: OpenCodePermissionRule[]): OpenCodePermissionRule[] {
  const seen = new Set<string>();
  const result: OpenCodePermissionRule[] = [];
  for (const rule of rules) {
    const key = JSON.stringify(rule);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(rule);
  }
  return result;
}

export function codexRulesBlock(rulesText: string, command: string): boolean {
  const tokens = tokenize(command);
  return parseCodexPrefixRules(rulesText).some(
    (rule) => rule.decision === "forbidden" && codexPrefixMatches(rule.pattern, tokens),
  );
}
