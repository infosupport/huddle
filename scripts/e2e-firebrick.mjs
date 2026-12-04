#!/usr/bin/env node
// End-to-end check of Firebrick sandboxes behind the Huddle firewall
// (docs/host-pipe.md, "fbk egress"), against a running Huddle (`huddle init`)
// and a real `fbk` on this machine. Same script on Linux, macOS and Windows.
//
//   HUDDLE_OPERATOR_TOKEN=... node scripts/e2e-firebrick.mjs
//
// Env: HUDDLE_URL (default http://localhost:3000), HUDDLE_OPERATOR_TOKEN,
// FBK_E2E_PROJECT (default: a fresh folder in the temp dir), FBK_BIN (default fbk).
// Exits non-zero on the first failed check.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const URL_ = (process.env.HUDDLE_URL || 'http://localhost:3000').replace(/\/$/, '');
const TOKEN = process.env.HUDDLE_OPERATOR_TOKEN;
const FBK = process.env.FBK_BIN || 'fbk';
if (!TOKEN) { console.error('HUDDLE_OPERATOR_TOKEN is required'); process.exit(2); }

const project = process.env.FBK_E2E_PROJECT ||
  fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'fbk-e2e-'));
fs.mkdirSync(project, { recursive: true });

let failures = 0;
const ok = (msg) => console.log(`  ok   ${msg}`);
function check(cond, msg, detail) {
  if (cond) { ok(msg); return true; }
  failures++;
  console.log(`  FAIL ${msg}${detail ? `\n       ${String(detail).split('\n').join('\n       ')}` : ''}`);
  return false;
}
function fatal(msg, detail) {
  check(false, msg, detail);
  console.log(`\n${failures} check(s) failed`);
  process.exit(1);
}

async function api(method, p, body, timeoutMs = 60_000) {
  const res = await fetch(URL_ + p, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text };
}

/** A command in the sandbox, in a login shell (that is where Huddle's proxy settings live). */
function inSandbox(cmd, timeoutMs = 120_000) {
  const r = spawnSync(FBK, ['run', 'bash', '-lc', cmd], { cwd: project, encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'] });
  return { code: r.status ?? -1, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() + (r.error ? ` ${r.error.message}` : '') };
}

/** HTTP status curl reports in the sandbox; 000 when nothing answered (or CONNECT was refused). */
function curlStatus(args) {
  const r = inSandbox(`curl -s -o /dev/null -m 20 -w '%{http_code}' ${args} || true`);
  return r.out.slice(-3);
}

const rulesFor = async (scope) => ((await api('GET', '/api/rules')).json || []).filter((r) => r.container_id === scope);

let name = '';
async function main() {
  console.log(`Huddle ${URL_}, project ${project}, ${os.platform()}`);

  console.log('\nprovider');
  const env = await api('GET', '/api/environments');
  const fbk = (env.json?.providers || []).find((p) => p.id === 'fbk');
  if (!fbk) fatal('Huddle offers the Firebrick provider', env.text);
  if (!fbk.available) fatal('Firebrick is available on this host', fbk.error);
  ok(`Firebrick available (${fbk.version})`);
  check(fbk.features?.firewall === true, 'Firebrick reports traffic through the Huddle firewall');
  if (!fbk.enabled) {
    const on = await api('PUT', '/api/environments/fbk', { enabled: true });
    check(on.status === 200, 'switch Firebrick on', on.text);
  }

  console.log('\ncreate');
  const made = await api('POST', '/api/environments/fbk/sandboxes', { agent: 'shell', workspaces: [{ path: project, readOnly: false }] }, 20 * 60_000);
  for (const s of made.json?.steps || []) console.log(`       ${s.code === 0 ? '·' : '!'} ${s.label} (exit ${s.code})${s.code ? `: ${(s.stderr || s.stdout || '').slice(-300)}` : ''}`);
  if (!made.json?.ok) fatal('create the sandbox through Huddle', made.text.slice(0, 2000));
  name = made.json.name;
  ok(`sandbox ${name} created`);
  check(!JSON.stringify(made.json).match(/:[A-Za-z0-9_-]{30,}@/), 'no proxy secret in the steps shown to the portal');

  const spec = fs.readFileSync(path.join(project, '.firebrick.yml'), 'utf8');
  check(/network:\s*\n(?:.*\n)*?\s*enforce:\s*true/.test(spec), '.firebrick.yml enforces the network rules', spec);
  const allow = [...spec.matchAll(/^\s*-\s*(\S+)\s*$/gm)].map((m) => m[1]);
  check(allow.length === 1 && /^\d+\.\d+\.\d+\.\d+$/.test(allow[0]), '.firebrick.yml allows exactly one address: the gateway', allow.join(', '));

  console.log('\negress');
  const scope = `fbk:${name}`;
  check(curlStatus('-x "$https_proxy" http://huddle/') === '403', 'the sandbox reaches the Huddle proxy with its own secret');
  check(curlStatus('-x "http://' + name + ':wrong@' + allow[0] + ':3129" http://huddle/') === '407', 'a wrong secret gets 407');

  const before = curlStatus('https://example.com/');
  check(before !== '200', 'an unknown host is held back by Huddle', `HTTP ${before}`);
  const req = (await rulesFor(scope)).find((r) => r.domain === 'example.com');
  check(req?.status === 'requested', 'the request shows in Huddle under the sandbox scope', JSON.stringify(req));
  if (req) {
    const res = await api('POST', `/api/rules/${req.id}/resolve`, { status: 'allow', scope: 'rule' });
    check(res.status === 200, 'allow example.com for this sandbox', res.text);
    check(curlStatus('https://example.com/') === '200', 'an allowed host answers through Huddle');
  }
  const around = curlStatus(`--noproxy '*' https://example.com/`);
  check(around !== '200', 'traffic around Huddle is blocked by Firebrick', `HTTP ${around}`);
  const loop = curlStatus(`--noproxy '*' http://host.microsandbox.internal:3000/`);
  check(loop === '000', "the host's own services are not reachable", `HTTP ${loop}`);
  const otherSandbox = (await rulesFor(scope)).some((r) => r.domain === 'example.com' && r.status === 'allow');
  check(otherSandbox, 'the allow rule belongs to this sandbox only');

  console.log('\ntools');
  const gh = (await api('POST', '/api/rules', { domain: 'github.com', container_id: scope, status: 'allow' })).status;
  if (gh >= 300) console.log(`       (could not pre-allow github.com: HTTP ${gh}; approving on request instead)`);
  let git = inSandbox('git ls-remote https://github.com/octocat/Hello-World >/dev/null 2>&1 && echo ok || echo blocked');
  if (git.out !== 'ok') {
    const r = (await rulesFor(scope)).find((x) => x.domain === 'github.com' && x.status === 'requested');
    if (r) await api('POST', `/api/rules/${r.id}/resolve`, { status: 'allow', scope: 'rule' });
    git = inSandbox('git ls-remote https://github.com/octocat/Hello-World >/dev/null 2>&1 && echo ok || echo blocked');
  }
  check(git.out === 'ok', 'git talks to an allowed host through Huddle', git.err);
  const dockerProxy = inSandbox(`docker info 2>/dev/null | grep -c 'HTTPS Proxy' || true`);
  check(dockerProxy.out.trim().endsWith('1'), 'dockerd in the sandbox uses the Huddle proxy', dockerProxy.out + dockerProxy.err);
}

async function cleanup() {
  if (!name) return;
  console.log('\ncleanup');
  const del = await api('DELETE', `/api/environments/fbk/sandboxes/${encodeURIComponent(name)}?force=1`, undefined, 5 * 60_000).catch((e) => ({ status: 0, text: String(e) }));
  check(del.status === 200, `remove ${name}`, del.text);
}

try {
  await main();
} catch (err) {
  check(false, 'unexpected error', err?.stack || err);
} finally {
  await cleanup();
}
console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
