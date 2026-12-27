# Contributing to rigswap

Thanks for helping make rigswap a portable, team-ready agent harness.

## Development

```bash
npm ci
npm run typecheck
npm run build
npm test
```

Use Node 22+. Tests isolate the user home directory with `RIGSWAP_HOME` and temporary folders. Do not point tests at a real `$HOME`.

## Adapter Authoring Guide

A source or target harness (for example Zed, Amp, or JetBrains Junie) can land in one pull request if it follows the existing adapter shape.

1. **IR mapping.** Decide which `ProjectIR` fields the harness owns: instructions, rules, skills, commands, subagents, MCP servers, hooks, permissions, and model aliases. Record anything that cannot round-trip in `unconverted`.
2. **Parser.** Add `src/parsers/<name>.ts` that reads the harness files into the IR. Reuse helpers in `src/parsers/shared.ts`. Detect the source in `src/parsers/detect.ts` and register it in `src/parsers/index.ts` `SOURCE_ORDER`.
3. **Emitter.** Add `src/emitters/<name>.ts` that writes deterministic files from the IR. Mark managed Markdown with `<!-- rigswap:managed -->`. Never write plaintext secrets; emit environment-variable references only.
4. **Registration.** Add the source/target id to `src/types.ts`, CLI `--from` / `--target` help, presets in `src/engine/options.ts` when the adapter should be selectable as a preset, and `planMigration()` in `src/engine/plan.ts`.
5. **Tests.** Add a fixture under `tests/fixtures/<name>-repo/` plus unit coverage for parse + emit, and an integration path through `scan` / `init` / `sync` / `verify`. Keep paths POSIX in assertions via `toPosix()` or `/` splits so Windows stays green.
6. **Docs.** Update `README.md` source/target tables and `docs/SPEC.md`.

Keep adapters non-destructive: original source files stay in place, generated files are snapshotted under `.rigswap/backups/`, and re-running `sync` is idempotent.

## Pull requests

- Use a focused branch and conventional commits (`feat`, `fix`, `docs`, `test`, `chore`).
- Preserve backward compatibility for existing CLI commands unless the change is an intentional major version.
- Run `npm run typecheck`, `npm run build`, and `npm test` before requesting review.
