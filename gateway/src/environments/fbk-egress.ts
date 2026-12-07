// Egress of Firebrick sandboxes through Huddle (docs/host-pipe.md, "fbk egress").
//
// Firebrick enforces a network policy per sandbox on the host (microsandbox's
// proxy): with `network.enforce: true` only the destinations in `network.allow`
// are reachable. Huddle makes its own gateway the only one: the IP address of the
// gateway container (IP rules cover every port, but that address only carries the
// gateway's listeners). The sandbox then reaches the internet only through the
// proxy listener below, which knows it by a secret of its own and applies the
// firewall rules of scope `fbk:<name>`.
//
// Firebrick's IP rules have no port, so the host's own loopback
// (host.microsandbox.internal) is never allowed: that would open every local
// service. The container address needs a host that can route to container IPs,
// so this works on Linux, not with Docker Desktop.
//
// Pure helpers and the identify hook; the provider (fbk.ts) runs the commands.

import { parseProxyAuthorization, hashProxySecret, sameSecret } from './sbx-egress';

/** Port of the Firebrick egress listener inside the gateway container. */
export const FBK_PROXY_PORT = 3129;

/** What Huddle needs from a `.firebrick.yml`: its network section. */
export interface FbkNetwork {
  /** network.enabled; absent means true. */
  enabled: boolean;
  enforce: boolean;
  allow: string[];
  deny: string[];
}

function unquote(v: string): string {
  const t = v.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return t.slice(1, -1);
  return t;
}

/** A value without its trailing comment (a `#` after whitespace, outside quotes). */
function stripComment(line: string): string {
  let q: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === q) q = null; continue; }
    if (c === '"' || c === "'") q = c;
    else if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

function parseBool(v: string): boolean | null {
  const t = unquote(v).toLowerCase();
  if (t === 'true') return true;
  if (t === 'false') return false;
  return null;
}

/**
 * The network section of a `.firebrick.yml`, or null when Huddle cannot read it
 * with certainty (then it refuses rather than guess). Reads the block style
 * Firebrick writes itself (`allow:` + `- item` lines) and flow lists (`[a, b]`).
 */
export function parseFbkNetwork(text: string): FbkNetwork | null {
  const out: FbkNetwork = { enabled: true, enforce: false, allow: [], deny: [] };
  const lines = text.split(/\r?\n/).map(stripComment);
  const start = lines.findIndex((l) => /^network\s*:\s*$/.test(l.trimEnd()));
  if (start < 0) {
    // No network section, or one written inline: `network: {...}` is not read.
    return lines.some((l) => /^network\s*:/.test(l)) ? null : out;
  }
  let list: 'allow' | 'deny' | null = null;
  let keyIndent = -1;
  for (let i = start + 1; i < lines.length; i++) {
    const raw = lines[i];
    if (!raw.trim()) continue;
    const indent = raw.length - raw.trimStart().length;
    if (indent === 0) break; // next top-level key
    const line = raw.trim();
    if (line.startsWith('- ')) {
      if (!list || indent < keyIndent) return null;
      const item = unquote(line.slice(2));
      if (!item) return null;
      out[list].push(item);
      continue;
    }
    const m = /^([A-Za-z_]+)\s*:\s*(.*)$/.exec(line);
    if (!m) return null;
    if (keyIndent < 0) keyIndent = indent;
    if (indent !== keyIndent) return null;
    const [, key, value] = m;
    list = null;
    if (key === 'enabled' || key === 'enforce') {
      const b = parseBool(value);
      if (b === null) return null;
      out[key] = b;
    } else if (key === 'allow' || key === 'deny') {
      const v = value.trim();
      if (v === '') { list = key; continue; }
      const flow = /^\[(.*)\]$/.exec(v);
      if (!flow) return null;
      out[key] = flow[1].split(',').map(unquote).filter(Boolean);
    } else {
      return null; // a key Huddle does not know: do not guess what it means
    }
  }
  return out;
}

/** The proxy URL a sandbox gets: the gateway's address as seen from the host. */
export function fbkProxyUrl(name: string, secret: string, gatewayIp: string, port = FBK_PROXY_PORT): string {
  return `http://${encodeURIComponent(name)}:${secret}@${gatewayIp}:${port}`;
}

/**
 * Root script run in the sandbox (`fbk run sudo sh -c SCRIPT huddle <proxy url>
 * <CA pem>`): trust the Huddle CA and point every common client at the proxy.
 * Login shells (terminals, VS Code over ssh) read /etc/profile.d; the rest reads
 * its own config. A program that ignores all of it gets no network at all, since
 * the gateway is the only destination Firebrick lets through.
 */
export const FBK_PROVISION_SCRIPT = String.raw`set -eu
P="$1"
NP="localhost,127.0.0.1,::1"
umask 022
printf '%s\n' "$2" > /usr/local/share/ca-certificates/huddle-ca.crt
update-ca-certificates >/dev/null 2>&1 || true
B=/etc/ssl/certs/ca-certificates.crt
umask 077
{
  for v in http_proxy https_proxy HTTP_PROXY HTTPS_PROXY all_proxy ALL_PROXY; do printf 'export %s=%s\n' "$v" "$P"; done
  printf 'export no_proxy=%s NO_PROXY=%s\n' "$NP" "$NP"
  printf 'export NODE_EXTRA_CA_CERTS=%s REQUESTS_CA_BUNDLE=%s SSL_CERT_FILE=%s\n' "$B" "$B" "$B"
} > /etc/profile.d/huddle-proxy.sh
chmod 644 /etc/profile.d/huddle-proxy.sh
sed -i '/^# huddle-proxy$/,/^# end huddle-proxy$/d' /etc/environment 2>/dev/null || true
{
  echo '# huddle-proxy'
  for v in http_proxy https_proxy HTTP_PROXY HTTPS_PROXY; do printf '%s=%s\n' "$v" "$P"; done
  printf 'no_proxy=%s\nNO_PROXY=%s\n' "$NP" "$NP"
  echo '# end huddle-proxy'
} >> /etc/environment
if [ -d /etc/apt/apt.conf.d ]; then
  printf 'Acquire::http::Proxy "%s";\nAcquire::https::Proxy "%s";\n' "$P" "$P" > /etc/apt/apt.conf.d/95huddle-proxy
fi
if command -v git >/dev/null 2>&1; then
  git config --system http.proxy "$P"
  # Send the credentials with the CONNECT: Huddle closes the connection on its 407.
  git config --system http.proxyAuthMethod basic
fi
if command -v npm >/dev/null 2>&1; then
  printf 'proxy=%s\nhttps-proxy=%s\ncafile=%s\n' "$P" "$P" "$B" > /etc/npmrc
fi
printf '[global]\nproxy = %s\ncert = %s\n' "$P" "$B" > /etc/pip.conf
# Docker in the VM: Firebrick starts dockerd itself (not systemd), with
# /etc/docker/daemon.json, so the proxy goes there and dockerd is restarted.
if command -v dockerd >/dev/null 2>&1 && command -v python3 >/dev/null 2>&1; then
  mkdir -p /etc/docker
  python3 - "$P" "$NP" <<'PY'
import json, os, sys
p = '/etc/docker/daemon.json'
d = json.load(open(p)) if os.path.exists(p) else {}
d['proxies'] = {'http-proxy': sys.argv[1], 'https-proxy': sys.argv[1], 'no-proxy': sys.argv[2]}
tmp = p + '.huddle'
with open(tmp, 'w') as f:
    json.dump(d, f, indent=2)
os.chmod(tmp, 0o600)
os.replace(tmp, p)
PY
  if pgrep -x dockerd >/dev/null 2>&1; then
    pkill -x dockerd || true
    i=0; while pgrep -x dockerd >/dev/null 2>&1 && [ $i -lt 20 ]; do sleep 1; i=$((i+1)); done
    rm -f /var/run/docker.pid
    if [ -x /etc/init.d/docker ]; then /etc/init.d/docker start >/dev/null 2>&1 || true
    else (nohup dockerd >/var/log/docker.log 2>&1 &) ; fi
  fi
fi
`;

/**
 * Shell probe (in the sandbox) that the proxy answers and knows the sandbox: the
 * gateway answers a request for its own name with 403 without filing a request
 * (407: wrong secret, 000: not reached).
 */
export const FBK_PROBE_SCRIPT = String.raw`curl -s -o /dev/null -m 15 -w '%{http_code}' -x "$1" http://huddle/ || true`;

/** What the identify hook needs from the store. */
export interface FbkIdentityStore {
  enabled(): boolean;
  /** The sandbox whose proxy secret hashes to this, if any. */
  byHash(secretHash: string): string | null;
}

/** The `identify` of the Firebrick egress listener: scope `fbk:<name>`, or null (407). */
export function fbkEgressIdentify(store: FbkIdentityStore) {
  return (req: { headers: Record<string, string | string[] | undefined> }): string | null => {
    if (!store.enabled()) return null;
    const cred = parseProxyAuthorization(req.headers['proxy-authorization']);
    if (!cred || !cred.pass) return null;
    const name = store.byHash(hashProxySecret(cred.pass));
    if (!name) return null;
    let user: string;
    try {
      user = decodeURIComponent(cred.user);
    } catch {
      return null; // malformed percent-encoding: an unknown caller, not a crash
    }
    return sameSecret(name, user) ? `fbk:${name}` : null;
  };
}

/**
 * The gateway's address for Firebrick sandboxes: HUDDLE_FBK_EGRESS_HOST when set,
 * else its IPv4 address on devcontainer-net (or another network) from `docker
 * inspect`.
 */
export function pickGatewayIp(inspect: any, env: NodeJS.ProcessEnv = process.env): string | null {
  const override = env.HUDDLE_FBK_EGRESS_HOST?.trim();
  if (override) return /^\d{1,3}(\.\d{1,3}){3}$/.test(override) ? override : null;
  const nets: Record<string, { IPAddress?: string }> = inspect?.NetworkSettings?.Networks ?? {};
  const ip = (n?: { IPAddress?: string }) => (n?.IPAddress && /^\d{1,3}(\.\d{1,3}){3}$/.test(n.IPAddress) ? n.IPAddress : null);
  return ip(nets['devcontainer-net']) ?? ip(nets['bridge']) ?? Object.values(nets).map(ip).find(Boolean) ?? null;
}
