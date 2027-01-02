import { existsSync, mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

if (!process.env.RIGSWAP_HOME) {
  process.env.RIGSWAP_HOME = mkdtempSync(path.join(os.tmpdir(), "rigswap-test-home-"));
}

process.env.HOME = process.env.RIGSWAP_HOME;
process.env.USERPROFILE = process.env.RIGSWAP_HOME;

const blockedBinaries = ["opencode", "opencode2", "opencode.exe", "opencode2.exe"];
process.env.PATH = (process.env.PATH ?? "")
  .split(path.delimiter)
  .filter((entry) => entry && !blockedBinaries.some((name) => existsSync(path.join(entry, name))))
  .join(path.delimiter);
