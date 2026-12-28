import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { pathExists, writeText } from "./fsutil.js";
import type { LintFinding } from "./types.js";

export const SCHEMA_FILENAME = "rigswap.schema.json";
export const SCHEMA_CANONICAL_URL =
  "https://raw.githubusercontent.com/intelligent-design-llc/rigswap/main/schemas/rigswap.schema.json";
export const SCHEMA_COMMENT = `# yaml-language-server: $schema=${SCHEMA_CANONICAL_URL}`;

export async function resolveSchemaPath(): Promise<string> {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "..", "schemas", SCHEMA_FILENAME),
    path.resolve(here, "..", "..", "schemas", SCHEMA_FILENAME),
  ];
  for (const candidate of candidates) {
    if (await pathExists(candidate)) {
      return candidate;
    }
  }
  throw new Error("rigswap JSON Schema is missing from this install.");
}

export async function readSchemaText(): Promise<string> {
  return readFile(await resolveSchemaPath(), "utf8");
}

export async function readSchema(): Promise<Record<string, unknown>> {
  return JSON.parse(await readSchemaText()) as Record<string, unknown>;
}

export async function writeSchema(outPath: string): Promise<string> {
  const resolved = path.resolve(outPath);
  await writeText(resolved, await readSchemaText());
  return resolved;
}

export async function validateManifestText(text: string, filePath = "rigswap.yaml"): Promise<LintFinding[]> {
  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return [
      {
        id: "invalid-manifest",
        severity: "error",
        path: filePath,
        message: `rigswap.yaml failed to parse: ${message}`,
      },
    ];
  }
  return validateManifestValue(parsed, filePath);
}

export async function validateManifestValue(value: unknown, filePath = "rigswap.yaml"): Promise<LintFinding[]> {
  const schema = await readSchema();
  const errors = validateAgainstSchema(value, schema, schema, "$");
  return errors.map((message) => ({
    id: "invalid-manifest-schema",
    severity: "error" as const,
    path: filePath,
    message,
  }));
}

function validateAgainstSchema(
  value: unknown,
  schema: Record<string, unknown>,
  root: Record<string, unknown>,
  pointer: string,
): string[] {
  if (typeof schema.$ref === "string") {
    const resolved = resolveRef(root, schema.$ref);
    return validateAgainstSchema(value, resolved, root, pointer);
  }

  const errors: string[] = [];
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter((entry) => {
      if (!entry || typeof entry !== "object") return false;
      return validateAgainstSchema(value, entry as Record<string, unknown>, root, pointer).length === 0;
    });
    if (matches.length !== 1) {
      errors.push(`${pointer} must match exactly one allowed shape.`);
    }
    return errors;
  }
  if (Array.isArray(schema.anyOf)) {
    const ok = schema.anyOf.some((entry) => {
      if (!entry || typeof entry !== "object") return false;
      return validateAgainstSchema(value, entry as Record<string, unknown>, root, pointer).length === 0;
    });
    if (!ok) {
      errors.push(`${pointer} must match at least one allowed shape.`);
    }
    return errors;
  }

  if (schema.const !== undefined && value !== schema.const) {
    errors.push(`${pointer} must equal ${JSON.stringify(schema.const)}.`);
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value as never)) {
    errors.push(`${pointer} must be one of ${schema.enum.map((item) => JSON.stringify(item)).join(", ")}.`);
  }

  const expectedType = schema.type;
  if (typeof expectedType === "string" && !matchesType(value, expectedType)) {
    errors.push(`${pointer} must be a ${expectedType}.`);
    return errors;
  }
  if (Array.isArray(expectedType) && !expectedType.some((item) => typeof item === "string" && matchesType(value, item))) {
    errors.push(`${pointer} must be one of types ${expectedType.join(", ")}.`);
    return errors;
  }

  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      errors.push(`${pointer} must be at least ${schema.minLength} characters.`);
    }
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern).test(value)) {
      errors.push(`${pointer} must match ${schema.pattern}.`);
    }
  }

  if (Array.isArray(value) && schema.items && typeof schema.items === "object") {
    value.forEach((item, index) => {
      errors.push(...validateAgainstSchema(item, schema.items as Record<string, unknown>, root, `${pointer}[${index}]`));
    });
  }

  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const properties = asSchemaMap(schema.properties);
    const required = Array.isArray(schema.required) ? schema.required.filter((item): item is string => typeof item === "string") : [];
    for (const key of required) {
      if (!(key in record)) {
        errors.push(`${pointer} is missing required property ${key}.`);
      }
    }
    if (schema.propertyNames && typeof schema.propertyNames === "object") {
      for (const key of Object.keys(record)) {
        errors.push(
          ...validateAgainstSchema(key, schema.propertyNames as Record<string, unknown>, root, `${pointer} property ${key}`),
        );
      }
    }
    for (const [key, child] of Object.entries(record)) {
      const childSchema = properties[key];
      if (childSchema) {
        errors.push(...validateAgainstSchema(child, childSchema, root, `${pointer}.${key}`));
        continue;
      }
      if (schema.additionalProperties === false) {
        errors.push(`${pointer} has unexpected property ${key}.`);
      } else if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
        errors.push(
          ...validateAgainstSchema(
            child,
            schema.additionalProperties as Record<string, unknown>,
            root,
            `${pointer}.${key}`,
          ),
        );
      }
    }
  }

  return errors;
}

function matchesType(value: unknown, type: string): boolean {
  switch (type) {
    case "object":
      return Boolean(value) && typeof value === "object" && !Array.isArray(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    default:
      return true;
  }
}

function resolveRef(root: Record<string, unknown>, ref: string): Record<string, unknown> {
  if (!ref.startsWith("#/")) {
    throw new Error(`Unsupported schema $ref ${ref}`);
  }
  let current: unknown = root;
  for (const part of ref.slice(2).split("/")) {
    if (!current || typeof current !== "object") {
      throw new Error(`Unresolved schema $ref ${ref}`);
    }
    current = (current as Record<string, unknown>)[part];
  }
  if (!current || typeof current !== "object") {
    throw new Error(`Unresolved schema $ref ${ref}`);
  }
  return current as Record<string, unknown>;
}

function asSchemaMap(value: unknown): Record<string, Record<string, unknown>> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  const result: Record<string, Record<string, unknown>> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      result[key] = entry as Record<string, unknown>;
    }
  }
  return result;
}
