// Shared helpers for the rigswap conformance suite. No dependencies beyond Node 22+.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const RIGSWAP = process.env.RIGSWAP || 'rigswap';

export function which(bin) {
  if (bin.includes('/')) return fs.existsSync(bin) ? bin : null;
  for (const d of (process.env.PATH || '').split(path.delimiter)) {
    const p = path.join(d, bin);
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch {}
  }
  return null;
}
export const OPENCODE = which(process.env.OPENCODE_BIN || 'opencode');
export const CODEX = which(process.env.CODEX_BIN || 'codex');

export function mkCase() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rigswap-conf-'));
  const project = path.join(dir, 'project');
  const home = path.join(dir, 'home');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  return { dir, project, home };
}
export function write(root, rel, content) {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content, null, 2) + '\n');
}
export const read = (root, rel) => { try { return fs.readFileSync(path.join(root, rel), 'utf8'); } catch { return undefined; } };
export const json = (root, rel) => { const t = read(root, rel); if (t === undefined) return undefined; try { return JSON.parse(t); } catch { return null; } };

export function rigswap(args, c, opts = {}) {
  const env = { ...process.env, HOME: c.home, ...(opts.env || {}) };
  const r = spawnSync(RIGSWAP, args, { cwd: opts.cwd || c.project, env, encoding: 'utf8', timeout: 120000 });
  return { rc: r.status, out: (r.stdout || '') + (r.stderr || '') };
}
export function scopeArgs(scope, c) {
  if (scope === 'global') return ['--global', '--home', c.home];
  if (scope === 'all') return ['--scope', 'all'];
  return [];
}

// Snapshot of project + home files (content), ignoring rigswap state and tool runtime caches.
export function snapshot(c) {
  const out = [];
  const walk = (d, base) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      const rel = path.relative(base, p);
      if (/(^|\/)\.rigswap(\/|$)/.test(rel) || /^home\/(\.cache|\.local|\.codex\/tmp|\.codex\/log)(\/|$)/.test(rel)) continue;
      if (e.isDirectory()) walk(p, base);
      else if (e.isFile()) out.push(rel + ' ' + fs.readFileSync(p).toString('base64'));
    }
  };
  walk(c.dir, c.dir);
  return out.sort().join('\n');
}
export function snapshotDiff(a, b) {
  const A = new Set(a.split('\n')), Bs = new Set(b.split('\n'));
  const d = [];
  for (const x of A) if (!Bs.has(x)) d.push('- ' + x.split(' ')[0]);
  for (const x of Bs) if (!A.has(x)) d.push('+ ' + x.split(' ')[0]);
  return d;
}

// Normalize OpenCode permissions (V1 object or V2 array) to [{action, resource, effect}].
export function ocRules(j) {
  const out = [];
  if (!j || typeof j !== 'object') return out;
  const norm = a => (a === 'bash' ? 'shell' : a === 'task' ? 'subagent' : a);
  if (j.permission && typeof j.permission === 'object') {
    for (const [a, v] of Object.entries(j.permission)) {
      if (typeof v === 'string') out.push({ action: norm(a), resource: '*', effect: v });
      else if (v && typeof v === 'object') for (const [r, e] of Object.entries(v)) out.push({ action: norm(a), resource: r, effect: e });
    }
  } else if (typeof j.permission === 'string') out.push({ action: '*', resource: '*', effect: j.permission });
  if (Array.isArray(j.permissions)) for (const p of j.permissions) if (p && typeof p === 'object') out.push({ action: norm(p.action), resource: p.resource, effect: p.effect });
  return out;
}
export function ocDialect(j) {
  if (!j) return 'none';
  const v1 = j.permission !== undefined, v2 = j.permissions !== undefined;
  return v1 && v2 ? 'mixed' : v1 ? 'v1' : v2 ? 'v2' : 'noperm';
}
export const hasRule = (rules, r) => rules.some(x => x.action === r.action && x.resource === r.resource && x.effect === r.effect);

// Real OpenCode validation. OPENCODE_CONFIG pins the file under test; HOME isolates the user config.
export function opencodeDebug(file, cwd, home) {
  if (!OPENCODE) return { skipped: true };
  const r = spawnSync(OPENCODE, ['debug', 'config', '--pure'], { cwd, env: { ...process.env, HOME: home, OPENCODE_CONFIG: file }, encoding: 'utf8', timeout: 15000 });
  const out = ((r.stdout || '') + (r.stderr || '')).replace(/\x1b\[[0-9;]*m/g, '');
  const bad = r.status !== 0 || /Configuration is invalid|Error:/.test(out);
  return { ok: !bad, out: out.split('\n').filter(l => /invalid|↳|not supported|Error/.test(l)).slice(0, 3).join(' | ').slice(0, 300) };
}

// Real Codex checks.
export function codexSandbox(project, profile, file, realHome) {
  if (!CODEX) return { skipped: true };
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rigswap-codexhome-'));
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  // Load the profile the way the earlier QA path matrix did: copy the config that defines it into an isolated CODEX_HOME.
  const candidates = [path.join(project, '.codex/config.toml'), path.join(project, 'config.toml')];
  const src = candidates.find(f => fs.existsSync(f) && fs.readFileSync(f, 'utf8').includes('[permissions.' + profile + ']'));
  if (src) fs.copyFileSync(src, path.join(home, '.codex/config.toml'));
  const r = spawnSync(CODEX, ['sandbox', '-C', project, '-P', profile, '--', 'cat', file], { cwd: project, env: { ...process.env, HOME: realHome || home, CODEX_HOME: path.join(home, '.codex') }, encoding: 'utf8', timeout: 60000 });
  const out = (r.stdout || '') + (r.stderr || '');
  if (/error loading|failed to load|invalid|requires a/i.test(out) && r.status !== 0 && !/Permission denied|denied|not permitted/i.test(out)) return { loaded: false, out: out.slice(0, 200) };
  return { loaded: true, denied: r.status !== 0 };
}
export function codexExecpolicy(rulesFile, cmd) {
  if (!CODEX) return { skipped: true };
  const r = spawnSync(CODEX, ['execpolicy', 'check', '--rules', rulesFile, '--', ...cmd], { encoding: 'utf8', timeout: 60000 });
  const out = (r.stdout || '') + (r.stderr || '');
  return { rc: r.status, forbidden: /"decision"\s*:\s*"forbidden"/.test(out), out: out.slice(0, 200) };
}

// Minimal TOML reader for Codex permission profiles: returns deny paths of the active profile.
export function codexProfileDenies(toml) {
  if (!toml) return { profile: undefined, denies: [] };
  const m = toml.match(/^default_permissions\s*=\s*"([^"]+)"/m);
  const profile = m ? m[1] : undefined;
  const denies = [];
  let section = '';
  for (const line of toml.split('\n')) {
    const s = line.match(/^\s*\[(.+)\]\s*$/);
    if (s) { section = s[1]; continue; }
    const kv = line.match(/^\s*("(?:[^"\\]|\\.)*"|[A-Za-z0-9_.:-]+)\s*=\s*"([^"]*)"/);
    if (kv && /^permissions\./.test(section) && /\.filesystem/.test(section) && kv[2] === 'deny') {
      const key = kv[1].replace(/^"|"$/g, '');
      const prof = section.split('.')[1].replace(/^"|"$/g, '');
      denies.push({ profile: prof, path: key });
    }
  }
  return { profile, denies };
}
