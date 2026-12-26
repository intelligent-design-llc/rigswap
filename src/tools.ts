/**
 * Parenthesis-aware parsing for Claude Code tool / permission specifiers.
 * `Bash(git diff:*)` must stay one token even though it contains a space.
 */
export function parseClaudeToolList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item) => (typeof item === "string" ? parseClaudeToolList(item) : []));
  }
  if (typeof value !== "string") {
    return [];
  }
  return splitRespectingParens(value);
}

export function splitRespectingParens(value: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let depth = 0;
  for (const char of value) {
    if (char === "(") {
      depth += 1;
      current += char;
      continue;
    }
    if (char === ")") {
      depth = Math.max(0, depth - 1);
      current += char;
      continue;
    }
    if (depth === 0 && (char === "," || /\s/.test(char))) {
      const trimmed = current.trim();
      if (trimmed) {
        tokens.push(trimmed);
      }
      current = "";
      continue;
    }
    current += char;
  }
  const trimmed = current.trim();
  if (trimmed) {
    tokens.push(trimmed);
  }
  return tokens;
}

export interface ClaudeToolSpec {
  tool: string;
  specifier: string;
}

export function parseClaudeToolSpec(spec: string): ClaudeToolSpec {
  const trimmed = spec.trim();
  const match = trimmed.match(/^([A-Za-z0-9_]+)(?:\((.*)\))?$/);
  if (!match?.[1]) {
    return { tool: trimmed, specifier: "*" };
  }
  const rawSpecifier = match[2];
  return {
    tool: match[1],
    specifier: normalizeClaudeSpecifier(rawSpecifier),
  };
}

export function normalizeClaudeSpecifier(specifier: string | undefined): string {
  if (specifier === undefined || specifier.trim() === "") {
    return "*";
  }
  const trimmed = specifier.trim();
  if (trimmed.endsWith(":*")) {
    const prefix = trimmed.slice(0, -2).trim();
    return prefix ? `${prefix} *` : "*";
  }
  return trimmed;
}
