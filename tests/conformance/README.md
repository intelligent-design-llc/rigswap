# rigswap conformance suite

Self-contained black-box tests for the rigswap CLI. Requires Node 22+ and has no dependencies beyond Node built-ins.

## Run

```sh
RIGSWAP=/path/to/rigswap node run.mjs --json results.json
RIGSWAP=/path/to/repo/dist/cli.js node run.mjs --only repro
```

- `RIGSWAP`: rigswap executable (default: `rigswap` on PATH). It must be executable.
- `OPENCODE_BIN`, `CODEX_BIN`: optional explicit paths; defaults are `opencode` and `codex` on PATH.
- `TMPDIR`: where fixtures are created. Use a directory with no `opencode.json` in any parent, because OpenCode discovers parent configs.
- `--json <file>`: write machine-readable results.
- `--only <substring>`: print and record only matching cases. Other cases still execute.
- Exit code: 1 if any case fails, otherwise 0.

If `opencode` is absent, the OpenCode combination matrix and repros that require it are reported as SKIP. If `codex` is absent, runtime `codex sandbox` checks are skipped and the static assertions still run.

The OpenCode checks assume the installed `opencode` is V1 (tested with 1.19.6). V2 output is checked structurally, because OpenCode V1 rejects V2 configs.

## Files

| File | Contents |
|---|---|
| `cases.mjs` | Data tables: existing OpenCode configs (none, V1, V2, mixed), existing Codex profiles and rules, path-semantics cases, list of repros. |
| `run.mjs` | Runs the OpenCode matrix (3 scopes × 4 existing configs × 3 versions = 36), the Codex matrix (2 scopes × 4 = 8), and the path matrix (3 scopes × 11 patterns = 33), then the repros. |
| `repros.mjs` | One implementation per repro from QA rounds 1–6, plus source, HOME, rollback and idempotency checks. |
| `lib.mjs` | Fixtures, CLI runner, snapshots, OpenCode rule normalization, real `opencode debug config` and `codex sandbox` wrappers. |

To add a case, add an entry to one of the tables in `cases.mjs`. For a new repro, also add a function with the same id to `reproImpl` in `repros.mjs`.

## Porting into the rigswap vitest suite

1. Copy this directory to `tests/conformance/`.
2. Add `tests/conformance/conformance.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import path from "node:path";

describe("conformance", () => {
  it("passes against the built CLI", () => {
    const r = spawnSync(process.execPath, [path.join(__dirname, "run.mjs")], {
      encoding: "utf8",
      env: { ...process.env, RIGSWAP: process.env.RIGSWAP ?? path.resolve("dist/cli.js") },
      maxBuffer: 20 * 1024 * 1024,
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
  }, 900_000);
});
```

For per-case vitest results, export the case loops from `run.mjs` and use `it.each` over the tables in `cases.mjs`, with `it.skipIf(!OPENCODE)` / `it.skipIf(!CODEX)`. The full run takes several minutes with real binaries, so run it as a separate CI job or raise the default `testTimeout`.

## Current results

A full run with OpenCode 1.19.6 and Codex 0.180.0 is expected to pass. Cases that need a missing binary are reported as SKIP. The default vitest suite skips `conformance.test.ts` unless `RIGSWAP_CONFORMANCE=1`.
