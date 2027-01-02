#!/usr/bin/env node
// rigswap conformance suite: OpenCode/Codex combination matrix, path-semantics matrix, round 1-6 repros.
// Usage: RIGSWAP=/path/to/rigswap node run.mjs [--json results.json] [--only substring]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as L from './lib.mjs';
import { OC_USER_VARIANTS, OC_PROJECT_VARIANTS, CODEX_EXISTING, PATH_CASES, REPROS } from './cases.mjs';
import { reproImpl, ocDenies } from './repros.mjs';

const results = [];
const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : null;
function record(group, id, failures, skipped) {
  if (only && !(group + ' ' + id).includes(only)) return;
  const status = skipped ? 'SKIP' : failures.length ? 'FAIL' : 'PASS';
  results.push({ group, id, status, failures });
  console.log(status.padEnd(4), group.padEnd(10), id, failures.length ? '\n      ' + failures.join('\n      ') : skipped ? '(' + skipped + ')' : '');
}

const base = (c) => {
  L.write(c.project, 'CLAUDE.md', '# Demo\n');
  L.write(c.project, '.claude/settings.json', { permissions: { deny: ['Read(secrets/**)', 'Bash(rm -rf:*)'] } });
  L.write(c.home, '.claude/CLAUDE.md', '# Global\n');
  L.write(c.home, '.claude/settings.json', { permissions: { deny: ['Read(.env)', 'Bash(sudo:*)'] } });
};
const userFile = c => path.join(c.home, '.config/opencode/opencode.json');
const projFile = c => path.join(c.project, 'opencode.json');

// ---------- OpenCode combination matrix ----------
for (const scope of ['default', 'global', 'all']) for (const ex of Object.keys(OC_USER_VARIANTS)) for (const ver of ['auto', 'v1', 'v2']) {
  const id = scope + '/' + ex + '/' + ver;
  if (!L.OPENCODE) { record('oc-matrix', id, [], 'opencode not on PATH'); continue; }
  const c = L.mkCase(); base(c);
  if (OC_USER_VARIANTS[ex]) { L.write(c.home, '.config/opencode/opencode.json', OC_USER_VARIANTS[ex]); L.write(c.project, 'opencode.json', OC_PROJECT_VARIANTS[ex]); }
  const preUser = L.ocRules(L.json(c.home, '.config/opencode/opencode.json')).filter(r => r.effect === 'deny');
  const preProj = L.ocRules(L.json(c.project, 'opencode.json')).filter(r => r.effect === 'deny');
  const before = L.snapshot(c);
  const vflag = ver === 'auto' ? [] : ['--opencode-version', ver];
  const args = ['migrate', '.', '--from', 'claude', '--target', 'opencode', '--yes', ...vflag, ...L.scopeArgs(scope, c)];
  const f = [];
  const m = L.rigswap(args, c);
  if (m.rc !== 0) f.push('migrate rc=' + m.rc);
  const warned = /drop|not preserved|lost/i.test(m.out);
  const want = ver === 'v2' ? 'v2' : ver === 'v1' ? 'v1' : null; // auto: accept either, but must be valid for the installed binary
  const check = (stage) => {
    const u = L.json(c.home, '.config/opencode/opencode.json'), p = L.json(c.project, 'opencode.json');
    const ur = L.ocRules(u), pr = L.ocRules(p);
    if (scope !== 'default') for (const r of preUser) if (!L.hasRule(ur, r)) f.push(stage + ': ' + (warned ? 'warned but ' : '') + 'user deny lost ' + r.action + ' ' + r.resource);
    if (scope !== 'global') for (const r of preProj) if (!L.hasRule(pr, r)) f.push(stage + ': ' + (warned ? 'warned but ' : '') + 'project deny lost ' + r.action + ' ' + r.resource);
    if (scope !== 'default' && !ur.some(r => r.resource === '.env' && r.effect === 'deny')) f.push(stage + ': user .env deny missing');
    if (scope !== 'global' && !pr.some(r => r.resource === 'secrets/**' && r.effect === 'deny')) f.push(stage + ': project secrets/** deny missing');
    if (scope === 'default' && OC_USER_VARIANTS[ex] && JSON.stringify(u) !== JSON.stringify(OC_USER_VARIANTS[ex])) f.push(stage + ': default scope modified user config');
    const targets = [];
    if (scope !== 'global' && p) targets.push(['project', p, projFile(c), c.project]);
    if (scope !== 'default' && u) targets.push(['user', u, userFile(c), c.home]);
    for (const [name, j, file, cwd] of targets) {
      const d = L.ocDialect(j);
      if (want && d !== 'noperm' && d !== want) f.push(stage + ': ' + name + ' dialect ' + d + ', requested ' + want);
      if (d === 'mixed') f.push(stage + ': ' + name + ' has both permission and permissions');
      if ((want || 'v1') === 'v1' || d === 'v1') {
        const dbg = L.opencodeDebug(file, cwd, path.join(os.tmpdir(), 'rigswap-iso-home'));
        if (!dbg.skipped && !dbg.ok && d !== 'v2') f.push(stage + ': opencode rejected ' + name + ' config: ' + dbg.out);
      }
    }
  };
  check('migrate');
  L.rigswap(args, c); check('rerun');
  L.rigswap(['rollback', '--all', '--yes', ...(scope === 'global' ? ['--global', '--home', c.home] : [])], c);
  const d1 = L.snapshotDiff(before, L.snapshot(c));
  if (d1.length) f.push('rollback after migrate differs: ' + d1.join(', '));
  L.rigswap(args, c);
  L.rigswap(['init', '--yes', ...L.scopeArgs(scope, c)], c);
  const s = L.rigswap(['sync', '.', '--yes', ...vflag, ...L.scopeArgs(scope, c)], c);
  if (s.rc !== 0) f.push('sync rc=' + s.rc + ' ' + ((s.out.match(/(Refusing|No rigswap|Error)[^\n]*/) || [''])[0]));
  else check('sync');
  const v = L.rigswap(['verify', '.', ...L.scopeArgs(scope, c)], c);
  // Default migrate leaves a user's own V2/mixed user-level config untouched, so verify is scoped to the project.
  const leftoverUserDialect = scope === 'default' && (ex === 'v2' || ex === 'mixed');
  if (v.rc !== 0 && want !== 'v2' && !leftoverUserDialect) f.push('verify rc=' + v.rc + ' ' + ((v.out.match(/\[error\][^\n]*/) || [''])[0]).slice(0, 160));
  record('oc-matrix', id, [...new Set(f)]);
}

// ---------- Codex existing profiles/rules ----------
for (const scope of ['global', 'all']) for (const ex of Object.keys(CODEX_EXISTING)) {
  const id = scope + '/' + ex;
  const c = L.mkCase(); base(c);
  const e = CODEX_EXISTING[ex];
  if (e.config) L.write(c.home, '.codex/config.toml', e.config);
  if (e.rules) L.write(c.home, '.codex/rules/default.rules', e.rules);
  L.write(c.project, '.codex/rules/default.rules', 'prefix_rule(pattern = ["docker", "push"], decision = "forbidden")\n');
  const before = L.snapshot(c);
  const f = [];
  L.rigswap(['migrate', '.', '--from', 'claude', '--target', 'codex', '--yes', ...L.scopeArgs(scope, c)], c);
  const check = (stage) => {
    const t = L.read(c.home, '.codex/config.toml') || '';
    const { profile, denies } = L.codexProfileDenies(t);
    if (e.config) for (const p of ['private/**', '/etc/shadow']) if (!denies.some(d => d.path === p)) f.push(stage + ': user Codex deny lost ' + p);
    if (e.config && !t.includes('My profile')) f.push(stage + ': profile description lost');
    if (!denies.some(d => d.path === '.env')) f.push(stage + ': user .env deny missing in ~/.codex/config.toml');
    if (e.rules) { const r = L.read(c.home, '.codex/rules/default.rules') || ''; for (const s of ['terraform', 'kubectl']) if (!r.includes(s)) f.push(stage + ': user Codex rule lost ' + s); }
    if (scope === 'all') {
      const pr = fs.existsSync(path.join(c.project, '.codex/rules')) ? fs.readdirSync(path.join(c.project, '.codex/rules')).map(n => L.read(c.project, '.codex/rules/' + n)).join('\n') : '';
      if (!pr.includes('docker')) f.push(stage + ': project Codex rule docker push lost');
    }
    if (L.CODEX && profile && e.config) {
      L.write(c.home, 'private/x', 'x');
      const r = L.codexSandbox(c.home, profile, 'private/x', c.home);
      if (!r.skipped && (!r.loaded || !r.denied)) f.push(stage + ': codex sandbox did not deny private/x (profile ' + profile + ')');
    }
  };
  check('migrate');
  L.rigswap(['migrate', '.', '--from', 'claude', '--target', 'codex', '--yes', ...L.scopeArgs(scope, c)], c); check('rerun');
  L.rigswap(['init', '--yes', ...L.scopeArgs(scope, c)], c);
  const s = L.rigswap(['sync', '.', '--yes', ...L.scopeArgs(scope, c)], c);
  if (s.rc !== 0) f.push('sync rc=' + s.rc); else check('sync');
  L.rigswap(['rollback', '--all', '--yes', ...(scope === 'global' ? ['--global', '--home', c.home] : [])], c);
  // init's rigswap.yaml is not part of the migration backup; ignore it.
  const d = L.snapshotDiff(before, L.snapshot(c)).filter(x => !/rigswap\.yaml$/.test(x) && !/home\/private\/x$/.test(x));
  if (d.length) f.push('rollback differs: ' + d.join(', '));
  record('codex-matrix', id, [...new Set(f)]);
}

// ---------- Path-semantics matrix ----------
const lbl = (out, target, rule) => {
  const re = new RegExp('\\[(ENFORCED|PARTIAL|UNENFORCED)\\] ' + target + ' \\w+ ' + rule.replace(/[.*+?^$()|[\]\\]/g, '\\$&'));
  const m = out.match(re); return m ? m[1] : undefined;
};
for (const scope of ['project', 'global', 'all']) for (const pc of PATH_CASES) {
  const id = scope + '/' + pc.pat;
  const c = L.mkCase();
  L.write(c.project, 'CLAUDE.md', '# Demo\n');
  L.write(c.home, '.claude/CLAUDE.md', '# Global\n');
  if (scope === 'project') L.write(c.project, '.claude/settings.json', { permissions: { deny: ['Read(' + pc.pat + ')'] } });
  else { L.write(c.project, '.claude/settings.json', { permissions: {} }); L.write(c.home, '.claude/settings.json', { permissions: { deny: ['Read(' + pc.pat + ')'] } }); }
  const m = L.rigswap(['migrate', '.', '--from', 'claude', '--target', 'opencode,codex', '--opencode-version', 'v1', '--yes', ...(scope === 'project' ? [] : L.scopeArgs(scope, c))], c);
  const f = [];
  const codexLabel = lbl(m.out, 'codex', 'Read(' + pc.pat + ')');
  const ocLabel = lbl(m.out, 'opencode', 'Read(' + pc.pat + ')');
  const userScope = scope !== 'project';
  // user /path, // and ~ rules cannot be expressed in OpenCode (worktree-relative); accept UNENFORCED there.
  const expOc = userScope && /^(\/(?!\/)|~)/.test(pc.pat) ? 'UNENFORCED' : pc.opencode;
  if (codexLabel !== pc.codex) f.push('codex label ' + codexLabel + ', expected ' + pc.codex);
  if (ocLabel !== expOc) f.push('opencode label ' + ocLabel + ', expected ' + expOc);
  const tomlRoot = userScope ? c.home : c.project;
  const toml = L.read(tomlRoot, '.codex/config.toml') || '';
  if (pc.notWritten && /\.\.\//.test(toml)) f.push('escaping path written to Codex config');
  if (!userScope && L.CODEX && pc.codex === 'ENFORCED') {
    const { profile } = L.codexProfileDenies(toml);
    for (const s of pc.codexDenied || []) { L.write(c.project, s, 'x'); const r = L.codexSandbox(c.project, profile, s); if (!r.skipped && (!r.loaded || !r.denied)) f.push('codex sandbox allowed ' + s + (r.loaded === false ? ' (profile load error)' : '')); }
    for (const s of pc.codexAllowed || []) { L.write(c.project, s, 'x'); const r = L.codexSandbox(c.project, profile, s); if (!r.skipped && r.denied) f.push('codex sandbox denied ' + s); }
  }
  if (!userScope && pc.opencode === 'ENFORCED') {
    const rules = L.ocRules(L.json(c.project, 'opencode.json'));
    for (const s of pc.ocDenied || []) if (!ocDenies(rules, 'read', s)) f.push('OpenCode rules do not deny ' + s);
    for (const s of pc.ocAllowed || []) if (ocDenies(rules, 'read', s)) f.push('OpenCode rules deny ' + s);
  }
  if (userScope && pc.opencode === 'ENFORCED' && expOc === 'ENFORCED') {
    const rules = L.ocRules(L.json(c.home, '.config/opencode/opencode.json'));
    for (const s of pc.ocDenied || []) if (!ocDenies(rules, 'read', s)) f.push('user OpenCode rules do not deny ' + s);
  }
  record('path-matrix', id, f);
}

// ---------- Round 1-6 repros and lifecycle ----------
for (const r of REPROS) {
  if (r.needs?.includes('opencode') && !L.OPENCODE) { record('repro', r.id + ' ' + r.title, [], 'opencode not on PATH'); continue; }
  const c = L.mkCase();
  let res;
  try { res = reproImpl[r.id](c); } catch (e) { res = { failures: ['threw: ' + e.message] }; }
  record('repro', r.id + ' ' + r.title, res.failures);
}

const count = s => results.filter(r => r.status === s).length;
const requireBinaries = process.env.RIGSWAP_REQUIRE_BINARIES === '1' || process.env.CI === 'true';
if (requireBinaries && (!L.OPENCODE || !L.CODEX)) {
  console.error('Conformance CI requires both opencode and codex on PATH.');
  process.exit(1);
}
if (requireBinaries && count('SKIP')) {
  console.error('Conformance CI does not allow skipped cases.');
  process.exit(1);
}
console.log('\nTotal ' + results.length + ': ' + count('PASS') + ' pass, ' + count('FAIL') + ' fail, ' + count('SKIP') + ' skip');
for (const g of ['oc-matrix', 'codex-matrix', 'path-matrix', 'repro']) {
  const rs = results.filter(r => r.group === g);
  console.log('  ' + g + ': ' + rs.filter(r => r.status === 'PASS').length + '/' + rs.length + ' pass');
}
if (process.argv.includes('--json')) fs.writeFileSync(process.argv[process.argv.indexOf('--json') + 1], JSON.stringify(results, null, 1));
process.exit(count('FAIL') ? 1 : 0);
