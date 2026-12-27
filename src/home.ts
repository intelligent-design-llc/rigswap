import os from "node:os";
import path from "node:path";

export function resolveHomeDir(explicit?: string): string {
  if (explicit && explicit.trim()) {
    return path.resolve(explicit);
  }
  const fromEnv = process.env.RIGSWAP_HOME;
  if (fromEnv && fromEnv.trim()) {
    return path.resolve(fromEnv);
  }
  return os.homedir();
}
