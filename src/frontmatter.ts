import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

export interface FrontmatterResult {
  data: Record<string, unknown>;
  body: string;
  error?: string;
  hadFrontmatter: boolean;
}

export function parseFrontmatter(raw: string): FrontmatterResult {
  if (!raw.startsWith("---\n") && !raw.startsWith("---\r\n")) {
    return { data: {}, body: raw, hadFrontmatter: false };
  }

  const normalized = raw.replace(/\r\n/g, "\n");
  const end = normalized.indexOf("\n---", 4);
  if (end === -1) {
    return {
      data: {},
      body: raw,
      error: "Unclosed YAML frontmatter block",
      hadFrontmatter: true,
    };
  }

  const yamlBlock = normalized.slice(4, end);
  const body = normalized.slice(end + 4).replace(/^\n/, "");

  try {
    const parsed = parseYaml(yamlBlock);
    if (parsed === null || parsed === undefined) {
      return { data: {}, body, hadFrontmatter: true };
    }
    if (typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        data: recoverSimpleMapping(yamlBlock),
        body,
        error: "YAML frontmatter must be a mapping",
        hadFrontmatter: true,
      };
    }
    return {
      data: parsed as Record<string, unknown>,
      body,
      hadFrontmatter: true,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      data: recoverSimpleMapping(yamlBlock),
      body,
      error: `Invalid YAML frontmatter: ${message}`,
      hadFrontmatter: true,
    };
  }
}

function recoverSimpleMapping(yamlBlock: string): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  for (const line of yamlBlock.split("\n")) {
    const match = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!match?.[1]) {
      continue;
    }
    const rawValue = (match[2] ?? "").trim();
    if (!rawValue || rawValue === "|" || rawValue === ">") {
      continue;
    }
    data[match[1]] = stripQuotes(rawValue);
  }
  return data;
}

function stripQuotes(value: string): string {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

export function stringifyFrontmatter(data: Record<string, unknown>, body: string): string {
  const entries = Object.fromEntries(
    Object.entries(data).filter(([, value]) => value !== undefined),
  );
  const trimmedBody = body.replace(/^\n+/, "");
  const suffix = `${trimmedBody}${trimmedBody.endsWith("\n") ? "" : "\n"}`;
  if (Object.keys(entries).length === 0) {
    return suffix;
  }
  return `---\n${stringifyYaml(entries).trimEnd()}\n---\n\n${suffix}`;
}

export function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function asStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string");
  }
  if (typeof value === "string") {
    return value
      .split(/[,\s]+/)
      .map((part) => part.trim())
      .filter(Boolean);
  }
  return [];
}

export function asBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "string") {
    const lowered = value.toLowerCase();
    if (["true", "yes", "on", "1"].includes(lowered)) {
      return true;
    }
    if (["false", "no", "off", "0"].includes(lowered)) {
      return false;
    }
  }
  return undefined;
}
