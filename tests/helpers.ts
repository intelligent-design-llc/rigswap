import { cp, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const fixturesRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

export async function copyFixture(name: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), `rigswap-${name}-`));
  await cp(path.join(fixturesRoot, name), dir, { recursive: true });
  return dir;
}

export async function cleanupDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}
