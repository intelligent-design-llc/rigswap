import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

if (!process.env.RIGSWAP_HOME) {
  process.env.RIGSWAP_HOME = mkdtempSync(path.join(os.tmpdir(), "rigswap-test-home-"));
}
