import path from "node:path";
import { pathExists, readJsonIfExists, readTextIfExists } from "./fsutil.js";
import { MANAGED_START, STATE_DIR } from "./version.js";

export async function isManagedOutput(root: string, filePath: string): Promise<boolean> {
  const resolved = path.resolve(filePath);
  const relative = path.relative(path.resolve(root), resolved).split(path.sep).join("/");
  if (await listedInState(root, relative)) {
    return true;
  }
  const text = await readTextIfExists(resolved);
  return Boolean(text && (text.includes(MANAGED_START) || text.includes("rigswap:managed")));
}

async function listedInState(root: string, relative: string): Promise<boolean> {
  for (const name of ["state.json", "manifest.json"]) {
    const filePath = path.join(root, STATE_DIR, name);
    if (!(await pathExists(filePath))) {
      continue;
    }
    try {
      const parsed = (await readJsonIfExists(filePath)) as { files?: Record<string, string> } | undefined;
      if (parsed?.files && relative in parsed.files) {
        return true;
      }
    } catch {
      continue;
    }
  }
  return false;
}
