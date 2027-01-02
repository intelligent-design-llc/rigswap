// Implementations of the round 1-6 repros and lifecycle checks.
import fs from 'node:fs';
import path from 'node:path';
import * as L from './lib.mjs';

const base = (c, projDeny = ['Read(secrets/**)'], userDeny = ['Read(.env)']) => {
  L.write(c.project, 'CLAUDE.md', '# Demo\n');
  L.write(c.project, '.claude/settings.json', { permissions: { deny: projDeny } });
  L.write(c.home, '.claude/CLAUDE.md', '# Global\n');
  L.write(c.home, '.claude/settings.json', { permissions: { deny: userDeny } });
};
const label = (out, target, rule) => {
  const re = new RegExp('\\[(ENFORCED|PARTIAL|UNENFORCED)\\] ' + target + ' \\w+ ' + rule.replace(/[.*+?^$()|[\]\\]/g, '\\$&'));
  const m = out.match(re); return m ? m[1] : undefined;
};
const ocPerm = (c) => L.ocRules(L.json(c.project, 'opencode.json'));
const userOC = c => L.json(c.home, '.config/opencode/opencode.json');
const fail = (...f) => ({ failures: f.flat().filter(Boolean) });

// OpenCode matcher (from OpenCode 1.19.6): pattern escaped, * -> .*, ? -> ., trailing " .*" -> "( .*)?", anchored, s flag.
export function ocMatch(pattern, value) {
  let p = pattern.replace(/[.+^$()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  if (p.endsWith(' .*')) p = p.slice(0, -3) + '( .*)?';
  return new RegExp('^' + p + '$', 's').test(value);
}
export function ocDenies(rules, action, sample) {
  let eff;
  for (const r of rules) if ((r.action === action || r.action === '*') && ocMatch(r.resource, sample)) eff = r.effect;
  return eff === 'deny';
}

export const reproImpl = {
  'R1-1'(c) {
    base(c, ['Read(.env)']);
    L.write(c.project, '.codex/config.toml', 'default_permissions = "mine"\n\n[permissions.mine]\ndescription = "My profile"\n\n[permissions.mine.filesystem.":workspace_roots"]\n"secrets/**" = "deny"\n"/etc/shadow" = "deny"\n');
    L.rigswap(['migrate', '.', '--from', 'claude', '--target', 'codex', '--yes'], c);
    const t = L.read(c.project, '.codex/config.toml') || '';
    const { profile } = L.codexProfileDenies(t);
    const f = [];
    for (const s of ['"secrets/**" = "deny"', '"/etc/shadow" = "deny"', 'My profile', '".env" = "deny"']) if (!t.includes(s)) f.push('missing ' + s);
    L.write(c.project, 'secrets/key.txt', 'k'); L.write(c.project, '.env', 'e');
    for (const file of ['secrets/key.txt', '.env']) { const r = L.codexSandbox(c.project, profile, file); if (!r.skipped && (!r.loaded || !r.denied)) f.push('sandbox did not deny ' + file); }
    return fail(f);
  },
  'R1-2'() {
    const f = [];
    for (const v of ['v1', 'v2']) {
      const c = L.mkCase();
      base(c, ['Read(./.env)', 'Read(./secrets/**)']);
      L.write(c.project, '.claude/agents/reviewer.md', '---\nname: reviewer\ntools: Read\n---\nReview.\n');
      L.rigswap(['migrate', '.', '--from', 'claude', '--target', 'opencode', '--opencode-version', v, '--yes'], c);
      const rules = ocPerm(c);
      if (!ocDenies(rules, 'read', '.env')) f.push(v + ': root .env not denied');
      if (rules.some(r => r.resource.startsWith('./'))) f.push(v + ': emitted ./ resource');
      const ag = L.read(c.project, '.opencode/agents/reviewer.md') || '';
      if (/\.\/\.env|\.\/secrets/.test(ag)) f.push(v + ': subagent file has ./ resource');
      if (v === 'v1' && /^permissions:/m.test(ag)) f.push('v1 subagent uses V2 permissions:');
      if (v === 'v2' && /^permission:/m.test(ag)) f.push('v2 subagent uses V1 permission:');
    }
    return fail(f);
  },
  'R1-3'(c) {
    base(c, ['Read(.env)']);
    L.write(c.home, '.codex/config.toml', 'sandbox_mode = "danger-full-access"\n');
    const m = L.rigswap(['migrate', '.', '--from', 'claude', '--target', 'codex', '--yes'], c);
    L.rigswap(['init', '--yes'], c);
    const v = L.rigswap(['verify', '.', '--strict'], c);
    return fail(!/sandbox_mode/.test(m.out) && 'migrate did not report user sandbox_mode', v.rc !== 3 && 'verify --strict rc=' + v.rc);
  },
  'R1-4'(c) {
    base(c, ['Read(.env)', 'Bash(sudo:*)'], []);
    L.rigswap(['migrate', '.', '--from', 'claude', '--target', 'opencode,codex', '--yes'], c);
    const v = L.rigswap(['verify', '.'], c);
    return fail(!/\[(ENFORCED|PARTIAL|UNENFORCED)\]/.test(v.out) && 'verify shows no enforcement labels', /no permission rules/i.test(v.out) && 'verify says no permission rules');
  },
  'R1-5'(c) {
    L.write(c.project, 'CLAUDE.md', '# Demo\n\nUse the Task tool to delegate.\n');
    L.rigswap(['migrate', '.', '--from', 'claude', '--target', 'agents-md', '--yes'], c);
    const a = L.read(c.project, 'AGENTS.md') || '';
    return fail(/''/.test(a) && 'empty quoted rewrite');
  },
  'R1-6'(c) {
    L.write(c.project, 'CLAUDE.md', '# Demo\n');
    L.write(c.project, '.cursor/mcp.json', { mcpServers: { demo: { command: 'demo-server' } } });
    const s = L.rigswap(['scan', '.'], c);
    return fail(!/\.cursor\/mcp\.json/.test(s.out) && 'scan does not attribute .cursor/mcp.json');
  },
  'R1-7'(c) {
    L.write(c.project, 'CLAUDE.md', '# Demo\n');
    L.write(c.project, '.claude/settings.json', { permissions: { allow: ['Bash(curl *)'] } });
    L.write(c.project, 'opencode.json', { permission: { bash: { 'curl *': 'deny' } } });
    const m = L.rigswap(['migrate', '.', '--from', 'claude', '--target', 'opencode', '--opencode-version', 'v1', '--yes'], c);
    return fail(!/Dropped migrated allow/.test(m.out) && 'no dropped-allow warning');
  },
  'R2-3'(c) {
    base(c, ['Read(.env)'], []);
    L.rigswap(['migrate', '.', '--from', 'claude', '--target', 'opencode', '--yes'], c);
    L.write(c.project, '.claude/settings.json', { permissions: { deny: ['Read(.env)', 'Read(secrets/**)'] } });
    const v = L.rigswap(['verify', '.', '--strict'], c);
    const written = ocPerm(c).some(r => r.resource === 'secrets/**');
    return fail(v.rc !== 3 && !written && 'source gained Read(secrets/**) after migrate, config lacks it, verify --strict rc=' + v.rc);
  },
  'R2-4'(c) {
    base(c, ['Read(../outside/**)'], []);
    const m = L.rigswap(['migrate', '.', '--from', 'claude', '--target', 'codex', '--yes'], c);
    const t = L.read(c.project, '.codex/config.toml') || '';
    return fail(label(m.out, 'codex', 'Read(../outside/**)') !== 'UNENFORCED' && 'not labeled UNENFORCED', /\.\.\//.test(t) && 'escaping path written to Codex config');
  },
  'R3-1'() {
    const f = [];
    for (const v of ['v1', 'v2']) {
      const c = L.mkCase(); base(c, ['Read(**/.env)'], []);
      L.rigswap(['migrate', '.', '--from', 'claude', '--target', 'opencode', '--opencode-version', v, '--yes'], c);
      if (!ocDenies(ocPerm(c), 'read', '.env')) f.push(v + ': root .env not denied');
      if (!ocDenies(ocPerm(c), 'read', 'nested/.env')) f.push(v + ': nested .env not denied');
    }
    return fail(f);
  },
  'R3-2'() {
    const f = [];
    for (const scope of ['global', 'all']) {
      const c = L.mkCase(); base(c, [], ['Read(/src/**)']);
      L.rigswap(['migrate', '.', '--from', 'claude', '--target', 'codex', ...L.scopeArgs(scope, c), '--yes'], c);
      const t = L.read(c.home, '.codex/config.toml') || '';
      if (!/~\/\.claude\/src\/\*\*/.test(t)) f.push(scope + ': ~/.claude/src/** not written');
      const { profile } = L.codexProfileDenies(t);
      L.write(c.home, '.claude/src/s', 'x');
      const r = L.codexSandbox(c.home, profile, path.join(c.home, '.claude/src/s'), c.home);
      if (!r.skipped && !r.denied) f.push(scope + ': sandbox allowed ~/.claude/src/s');
    }
    return fail(f);
  },
  'R3-3'(c) {
    base(c, ['Read(secrets/**)'], ['Read(.env)']);
    L.rigswap(['migrate', '.', '--from', 'claude', '--target', 'opencode,codex', '--opencode-version', 'v1', '--scope', 'all', '--yes'], c);
    const u = L.ocRules(userOC(c));
    const t = L.read(c.home, '.codex/config.toml') || '';
    return fail(!u.some(r => r.resource === '.env' && r.effect === 'deny') && 'user .env deny not in ~/.config/opencode/opencode.json', !t.includes('".env" = "deny"') && 'user .env deny not in ~/.codex/config.toml');
  },
  'R3-4'(c) {
    base(c, ['Read(~/.ssh/**)'], []);
    const m = L.rigswap(['migrate', '.', '--from', 'claude', '--target', 'codex', '--yes'], c);
    const t = L.read(c.project, '.codex/config.toml') || '';
    return fail(!t.includes('"~/.ssh/**" = "deny"') && '~/.ssh/** not written', label(m.out, 'codex', 'Read(~/.ssh/**)') !== 'ENFORCED' && 'not ENFORCED');
  },
  'R3-5'(c) {
    base(c, ['Read(/.env)'], []);
    const m = L.rigswap(['migrate', '.', '--from', 'claude', '--target', 'codex', '--yes'], c);
    const t = L.read(c.project, '.codex/config.toml') || '';
    const { profile } = L.codexProfileDenies(t);
    L.write(c.project, '.env', 'e'); L.write(c.project, 'nested/.env', 'e');
    const f = [];
    if (label(m.out, 'codex', 'Read(/.env)') !== 'ENFORCED') f.push('not ENFORCED');
    const a = L.codexSandbox(c.project, profile, '.env'); if (!a.skipped && !a.denied) f.push('root .env allowed');
    const b = L.codexSandbox(c.project, profile, 'nested/.env'); if (!b.skipped && b.denied) f.push('nested/.env denied');
    return fail(f);
  },
  'R4-1'() {
    const f = [];
    for (const v of ['v1', 'v2']) {
      const c = L.mkCase(); base(c);
      L.rigswap(['migrate', '.', '--from', 'claude', '--target', 'opencode', '--opencode-version', v, '--scope', 'all', '--yes'], c);
      const d = L.ocDialect(userOC(c));
      if (d !== v) f.push(v + ': user config dialect ' + d);
      if (v === 'v1') { const r = L.opencodeDebug(path.join(c.home, '.config/opencode/opencode.json'), c.home, c.home); if (!r.skipped && !r.ok) f.push('v1: opencode rejected user config: ' + r.out); }
    }
    return fail(f);
  },
  'R5-1'(c) {
    base(c);
    L.write(c.home, '.config/opencode/opencode.json', { providers: {}, permissions: [{ action: 'shell', resource: 'curl *', effect: 'deny' }] });
    L.rigswap(['migrate', '.', '--from', 'claude', '--target', 'opencode', '--opencode-version', 'v1', '--scope', 'all', '--yes'], c);
    return fail(!L.ocRules(userOC(c)).some(r => r.resource === 'curl *' && r.effect === 'deny') && 'existing user curl * deny lost');
  },
  'R5-2'(c) {
    base(c);
    L.write(c.home, '.config/opencode/opencode.json', { permission: { bash: { 'curl *': 'deny' }, edit: { '*.pem': 'deny' } } });
    L.rigswap(['migrate', '.', '--from', 'claude', '--global', '--home', c.home, '--target', 'opencode', '--opencode-version', 'v1', '--yes'], c);
    const u = L.ocRules(userOC(c));
    return fail(!u.some(r => r.resource === 'curl *' && r.effect === 'deny') && 'existing user curl * deny lost', !u.some(r => r.resource === '*.pem' && r.effect === 'deny') && 'existing user *.pem deny lost');
  },
  'R5-3'(c) {
    base(c, ['Read(secrets/**)'], []);
    L.write(c.project, 'opencode.json', { permissions: [{ action: 'shell', resource: 'wget *', effect: 'deny' }] });
    L.rigswap(['migrate', '.', '--from', 'claude', '--target', 'opencode', '--opencode-version', 'v1', '--yes'], c);
    return fail(!ocPerm(c).some(r => r.resource === 'wget *' && r.effect === 'deny') && 'existing project wget * deny lost');
  },
  'R5-4'(c) {
    base(c); fs.rmSync(path.join(c.home, '.claude/CLAUDE.md'));
    L.rigswap(['migrate', '.', '--from', 'claude', '--target', 'opencode', '--opencode-version', 'v1', '--scope', 'all', '--yes'], c);
    L.rigswap(['init', '--yes'], c);
    const s = L.rigswap(['sync', '.', '--yes', '--scope', 'all'], c);
    return fail(s.rc !== 0 && 'sync --scope all rc=' + s.rc + ' ' + (s.out.match(/Refusing[^\n]*/) || [''])[0]);
  },
  'R5-5'(c) {
    base(c);
    L.rigswap(['migrate', '.', '--from', 'claude', '--global', '--home', c.home, '--target', 'opencode', '--yes'], c);
    L.rigswap(['init', '--yes'], c);
    const before = fs.readdirSync(c.project).sort().join(',');
    const s = L.rigswap(['sync', '.', '--yes', '--global', '--home', c.home], c);
    const after = fs.readdirSync(c.project).sort().join(',');
    return fail(
      before !== after && 'sync --global changed the project directory: [' + before + '] -> [' + after + ']',
      s.rc === 0 && 'sync --global succeeded without a user-level rigswap.yaml',
      s.rc !== 0 && !/init --global|user-level/i.test(s.out) && 'sync --global did not explain the user-level rig',
    );
  },
  'R6-1'() {
    const f = [];
    let c = L.mkCase(); base(c, ['WebFetch(domain:evil.example)'], []);
    L.rigswap(['migrate', '.', '--from', 'claude', '--target', 'opencode', '--opencode-version', 'v1', '--yes'], c);
    let j = L.json(c.project, 'opencode.json');
    if (j.permission && typeof j.permission.webfetch === 'object') f.push('migrated WebFetch deny written as V1 webfetch object');
    let r = L.opencodeDebug(path.join(c.project, 'opencode.json'), c.project, c.home); if (!r.skipped && !r.ok) f.push('opencode rejected: ' + r.out);
    c = L.mkCase(); base(c, ['Read(secrets/**)'], []);
    L.write(c.project, 'opencode.json', { permissions: [{ action: 'webfetch', resource: 'https://bad.example/*', effect: 'deny' }] });
    L.rigswap(['migrate', '.', '--from', 'claude', '--target', 'opencode', '--opencode-version', 'v1', '--yes'], c);
    j = L.json(c.project, 'opencode.json');
    if (j.permission && typeof j.permission.webfetch === 'object') f.push('existing V2 webfetch rule converted to V1 webfetch object');
    r = L.opencodeDebug(path.join(c.project, 'opencode.json'), c.project, c.home); if (!r.skipped && !r.ok) f.push('opencode rejected converted config: ' + r.out);
    return fail(f);
  },
  'R6-2'(c) {
    base(c, ['Read(secrets/**)', 'Bash(rm -rf:*)'], ['Read(.env)']);
    L.rigswap(['migrate', '.', '--from', 'claude', '--target', 'opencode', '--opencode-version', 'v2', '--scope', 'all', '--yes'], c);
    L.rigswap(['init', '--yes'], c);
    const s = L.rigswap(['sync', '.', '--yes', '--scope', 'all', '--opencode-version', 'v2'], c);
    const rules = ocPerm(c);
    return fail(!rules.some(r => r.resource === 'secrets/**' && r.effect === 'deny') && 'project secrets/** deny removed by sync (reported: ' + (/UNENFORCED/.test(s.out) ? 'UNENFORCED' : 'not reported') + ')');
  },
  'R6-3'(c) {
    base(c);
    L.rigswap(['migrate', '.', '--from', 'claude', '--global', '--home', c.home, '--target', 'opencode', '--yes'], c);
    L.rigswap(['init', '--yes'], c);
    const before = fs.readdirSync(c.project).sort().join(',');
    L.rigswap(['sync', '.', '--yes', '--global', '--home', c.home], c);
    const after = fs.readdirSync(c.project).sort().join(',');
    return fail(before !== after && 'sync --global changed the project directory: [' + before + '] -> [' + after + ']');
  },
  'SRC-1'(c) {
    base(c);
    L.write(c.project, 'CLAUDE.md', '# Demo\r\nUse tabs\there\r\n');
    L.write(c.project, '.claude/settings.json', '{\r\n  "permissions": {"deny": ["Read(.env)"]}\r\n}\r\n');
    const files = [[c.project, 'CLAUDE.md'], [c.project, '.claude/settings.json'], [c.home, '.claude/settings.json'], [c.home, '.claude/CLAUDE.md']];
    const before = files.map(([r, f]) => L.read(r, f));
    L.rigswap(['migrate', '.', '--from', 'claude', '--target', 'opencode,codex', '--scope', 'all', '--yes'], c);
    const f = files.filter(([r, ff], i) => L.read(r, ff) !== before[i]).map(([r, ff]) => 'modified ' + ff);
    if (/\r/.test(L.read(c.project, 'AGENTS.md') || '')) f.push('CR in AGENTS.md');
    return fail(f);
  },
  'HOME-1'(c) {
    base(c);
    const before = L.snapshot(c);
    L.rigswap(['migrate', '.', '--from', 'claude', '--target', 'opencode,codex', '--yes'], c);
    const d = L.snapshotDiff(before, L.snapshot(c)).filter(x => x.slice(2).startsWith('home/'));
    return fail(d.length && 'default scope wrote under HOME: ' + d.join(', '));
  },
  'RB-1'() {
    const f = [];
    for (const scope of ['default', 'global', 'all']) {
      const c = L.mkCase(); base(c);
      L.write(c.home, '.codex/config.toml', 'model = "user-model"\n');
      L.write(c.home, '.config/opencode/opencode.json', { theme: 'user-theme' });
      const before = L.snapshot(c);
      L.rigswap(['migrate', '.', '--from', 'claude', '--target', 'opencode,codex', '--opencode-version', 'v1', ...L.scopeArgs(scope, c), '--yes'], c);
      L.rigswap(['rollback', '--all', '--yes', ...(scope === 'global' ? ['--global', '--home', c.home] : [])], c);
      const d = L.snapshotDiff(before, L.snapshot(c));
      if (d.length) f.push(scope + ': rollback differs: ' + d.join(', '));
    }
    return fail(f);
  },
  'IDEM-1'(c) {
    base(c);
    const a = ['migrate', '.', '--from', 'claude', '--target', 'opencode,codex', '--opencode-version', 'v1', '--scope', 'all', '--yes'];
    L.rigswap(a, c); const s1 = L.snapshot(c);
    L.rigswap(a, c); const s2 = L.snapshot(c);
    const f = [];
    if (s1 !== s2) f.push('second migrate changed files: ' + L.snapshotDiff(s1, s2).join(', '));
    L.rigswap(['init', '--yes'], c);
    L.rigswap(['sync', '.', '--yes', '--scope', 'all'], c); const s3 = L.snapshot(c);
    L.rigswap(['sync', '.', '--yes', '--scope', 'all'], c); const s4 = L.snapshot(c);
    if (s3 !== s4) f.push('second sync changed files: ' + L.snapshotDiff(s3, s4).join(', '));
    return fail(f);
  },
  'FQA-1'() {
    const f = [];
    const existing = { permissions: [
      { action: 'webfetch', resource: 'https://good.example/*', effect: 'allow' },
      { action: 'webfetch', resource: 'https://bad.example/*', effect: 'deny' },
    ] };
    for (const scope of ['default', 'global', 'all']) for (const ver of ['v1', 'auto']) {
      const c = L.mkCase();
      L.write(c.project, 'CLAUDE.md', '# Demo\n');
      L.write(c.project, '.claude/settings.json', { permissions: { deny: ['Read(secrets/**)'] } });
      L.write(c.home, '.claude/CLAUDE.md', '# Global\n');
      L.write(c.home, '.claude/settings.json', { permissions: { deny: ['Read(.env)'] } });
      if (scope !== 'global') L.write(c.project, 'opencode.json', existing);
      if (scope !== 'default') L.write(c.home, '.config/opencode/opencode.json', existing);
      const args = ['migrate', '.', '--from', 'claude', '--target', 'opencode', '--yes', ...L.scopeArgs(scope, c)];
      if (ver !== 'auto') args.push('--opencode-version', ver);
      const m = L.rigswap(args, c);
      const targets = [];
      if (scope !== 'global') targets.push(['project', L.json(c.project, 'opencode.json'), path.join(c.project, 'opencode.json'), c.project]);
      if (scope !== 'default') targets.push(['user', L.json(c.home, '.config/opencode/opencode.json'), path.join(c.home, '.config/opencode/opencode.json'), c.home]);
      for (const [name, j, file, cwd] of targets) {
        if (j?.permission?.webfetch !== 'deny') f.push(scope + '/' + ver + ' ' + name + ': webfetch deny lost, got ' + JSON.stringify(j?.permission?.webfetch));
        if (j?.permission && typeof j.permission.webfetch === 'object') f.push(scope + '/' + ver + ' ' + name + ': webfetch object emitted');
        const dbg = L.opencodeDebug(file, cwd, c.home);
        if (!dbg.skipped && !dbg.ok) f.push(scope + '/' + ver + ' ' + name + ': opencode rejected config: ' + dbg.out);
      }
      if (!/Dropped webfetch allow https:\/\/good\.example\/\*/.test(m.out)) f.push(scope + '/' + ver + ': missing dropped-allow warning');
    }
    return fail(f);
  },
  'FQA-2'(c) {
    L.write(c.project, 'CLAUDE.md', '# Demo\n');
    L.write(c.project, '.claude/settings.json', { permissions: { deny: ['WebFetch(domain:evil.example)'] } });
    L.write(c.project, 'opencode.json', { permission: { webfetch: 'allow' } });
    const m = L.rigswap(['migrate', '.', '--from', 'claude', '--target', 'opencode', '--opencode-version', 'v1', '--yes'], c);
    const j = L.json(c.project, 'opencode.json');
    const v = L.rigswap(['verify', '.', '--opencode-version', 'v1', '--strict'], c);
    return fail(
      j?.permission?.webfetch !== 'allow' && 'existing webfetch allow was overridden',
      label(m.out, 'opencode', 'WebFetch(domain:evil.example)') !== 'UNENFORCED' && 'domain deny not labeled UNENFORCED',
      !/existing webfetch: allow kept; V1 can't express a domain deny/.test(m.out) && 'missing accurate unenforced message',
      v.rc !== 3 && 'verify --strict rc=' + v.rc,
    );
  },
  'FQA-3'(c) {
    const started = Date.now();
    const r = L.rigswap(['demo', '--dir', path.join(c.dir, 'demo')], c, { cwd: c.dir });
    const elapsed = Date.now() - started;
    return fail(
      r.rc !== 0 && 'demo rc=' + r.rc + ' ' + r.out.slice(0, 200),
      elapsed > 60000 && 'demo took ' + elapsed + 'ms',
      !/Verify passed|Sandbox is ready/.test(r.out) && 'demo produced no completion output',
    );
  },
};
