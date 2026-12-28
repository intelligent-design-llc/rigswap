import { readTextIfExists } from "../fsutil.js";

export async function mergeJsonSettingsFile(
  absolutePath: string,
  patch: Record<string, unknown>,
): Promise<string> {
  const existingText = await readTextIfExists(absolutePath);
  let existing: Record<string, unknown> = {};
  if (existingText) {
    try {
      const parsed = JSON.parse(existingText) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>;
      }
    } catch {
      existing = {};
    }
  }
  return `${JSON.stringify(deepMerge(existing, patch), null, 2)}\n`;
}

function deepMerge(base: Record<string, unknown>, overlay: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(overlay)) {
    const current = result[key];
    if (isPlainObject(current) && isPlainObject(value)) {
      result[key] = deepMerge(current, value);
    } else {
      result[key] = value;
    }
  }
  return result;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
