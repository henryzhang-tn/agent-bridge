// Desktop-owned HTTPS endpoint. No listener, credentials, or certificate
// generation until an explicit start. Only selected chat operations cross it.
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { isIPv4 } from 'node:net';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual, X509Certificate } from 'node:crypto';

const privateIP = ip => isIPv4(ip) && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(ip);
const random = n => randomBytes(n).toString('base64url');
const digest = value => createHash('sha256').update(value).digest();
const local = '127.0.0.1';

function address(requested) {
  if (requested === local) return { host: local, allowed: ip => ip === local };
  const interfaces = Object.entries(os.networkInterfaces()).flatMap(([name, list]) =>
    list.filter(n => !n.internal && privateIP(n.address) && (requested ? n.address === requested : /^(en|eth|wl)/.test(name))));
  if (!interfaces.length || requested === '') throw new Error('No matching local private IPv4 interface');
  const { address: host, netmask } = interfaces[0];
  const number = ip => ip.split('.').reduce((n, byte) => (n << 8) | Number(byte), 0);
  const mask = number(netmask);
  return { host, allowed: ip => privateIP(ip) && (number(ip) & mask) === (number(host) & mask) };
}

function credentials(host, certPath, keyPath, root) {
  let cert, key;
  if (certPath || keyPath) {
    for (const file of [certPath, keyPath]) {
      if (!file || !path.isAbsolute(file) || fs.realpathSync(file).startsWith(root + path.sep) ||
          !fs.statSync(file).isFile() || fs.statSync(file).size > 256 * 1024) throw new Error('Invalid TLS paths');
    }
    cert = fs.readFileSync(certPath);
    key = fs.readFileSync(keyPath);
  } else {
    // macOS LibreSSL expects a real file for -keyout. The temporary private
    // directory exists only during certificate creation, before any pairing.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-tls-'));
    try {
      const file = path.join(dir, 'key.pem');
      cert = execFileSync('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
        '-keyout', file, '-days', '1', '-sha256', '-subj', '/CN=Agent Bridge Mobile',
        '-addext', 'subjectAltName=IP:' + host, '-addext', 'basicConstraints=critical,CA:FALSE',
        '-addext', 'extendedKeyUsage=serverAuth', '-addext', 'keyUsage=critical,digitalSignature,keyEncipherment'],
      { cwd: dir, env: { PATH: '/usr/bin:/bin' }, timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] });
      key = fs.readFileSync(file);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
  const leaf = new X509Certificate(cert);
  if (!leaf.checkIP(host) || Date.parse(leaf.validFrom) > Date.now() || Date.parse(leaf.validTo) <= Date.now()) {
    throw new Error('Certificate must be valid for the selected IPv4 address');
  }
  return { key, cert, fingerprint: leaf.fingerprint256, selfSigned: leaf.subject === leaf.issuer && leaf.verify(leaf.publicKey) };
}

const types = { '.frag': 'application/octet-stream', '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm', '.json': 'application/json', '.bin': 'application/octet-stream',
  '.png': 'image/png', '.ttf': 'font/ttf', '.otf': 'font/otf', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8' };
const topLevel = new Set(['index.html', 'flutter.js', 'flutter_bootstrap.js', 'main.dart.js', 'manifest.json',
  'favicon.png', 'version.json', 'NotoSansSC.ttf', 'OFL.txt']);

// Only Flutter build outputs. Never turn the source checkout, a symlink or
// arbitrary relative URL into a file server.
function asset(root, url) {
  const name = url === '/' ? 'index.html' : url.slice(1);
  if (!url.startsWith('/') || !/^[a-z0-9_.\/-]+$/i.test(name) ||
      name.split('/').some(s => !s || s.startsWith('.'))) return;
  if (!topLevel.has(name) && !/^(?:icons\/[^/]+\.png|canvaskit\/.+\.(?:js|wasm)|assets\/(?:shaders\/[a-z_]+\.frag|.+\.(?:bin|ttf|otf|woff2|png)|(?:AssetManifest(?:\.bin)?|FontManifest|NativeAssetsManifest)\.json))$/.test(name)) return;
  const file = path.join(root, name);
  let fd;
  try {
    if (fs.realpathSync(file) !== file) return;
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 48 * 1024 * 1024) return;
    const fileInfo = { type: types[path.extname(name)], fd, size: stat.size };
    fd = undefined;
    return fileInfo;
  } catch { return; }
  finally {
    // The successful caller takes ownership of the open descriptor.
    if (fd !== undefined) fs.closeSync(fd);
  }
}

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const keys = (value, names) => object(value) && Object.keys(value).length === names.length && names.every(n => Object.hasOwn(value, n));
const id = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(value);
const name = value => typeof value === 'string' && value.trim() && value.length <= 100 && !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(value);
function allowed(method, p) {
  switch (method) {
    case 'inbox': case 'mobileUsage': case 'disconnect': return keys(p, []);
    case 'disablePeer': return keys(p, ['id']) && id(p.id);
    case 'createChat': return keys(p, ['bots', 'title', 'hybrid', 'confirmed']) && p.confirmed === true &&
      typeof p.hybrid === 'boolean' && name(p.title) && Array.isArray(p.bots) && p.bots.length > 0 &&
      p.bots.length <= 12 && p.bots.every(id) && new Set(p.bots).size === p.bots.length;
    case 'sendChat': return keys(p, ['id', 'to', 'text', 'requestId', 'confirmed', ...(Object.hasOwn(p ?? {}, 'version') ? ['version'] : [])]) &&
      (p.version === undefined || p.version === '' || typeof p.version === 'string' && /^[a-f0-9]{64}$/.test(p.version)) && p.confirmed === true &&
      id(p.id) && id(p.to) && typeof p.text === 'string' && !!p.text.trim() && p.text.length <= 12000 &&
      typeof p.requestId === 'string' && /^[a-f0-9]{32}$/.test(p.requestId);
    default: return false;
  }
}

const headers = {
  'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
  'Cross-Origin-Resource-Policy': 'same-origin', 'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(),microphone=(),geolocation=()',
  'Content-Security-Policy': "default-src 'none'; base-uri 'self'; connect-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; font-src 'self' data: blob:; worker-src 'self' blob:; img-src 'self' data: blob:; manifest-src 'self'; frame-ancestors 'none'; form-action 'none'",
};

async function handle(hub, req, res) {
  const reply = (code, data) => {
    const body = JSON.stringify(data);
    res.writeHead(code, { ...headers, 'Content-Type': 'application/json; charset=utf-8' });
    res.end(body);
  };
  const deny = (code = 403) => reply(code, { error: code === 401 ? '配对已失效，请重新配对。' : '请求未获允许或操作未完成。' });
  const h = req.headers;
  if (!hub.allowed(req.socket.remoteAddress) || h.host !== hub.authority ||
      (h.origin !== undefined && h.origin !== hub.url) ||
      (h['sec-fetch-site'] && !['none','same-origin'].includes(h['sec-fetch-site'])) ||
      Object.keys(h).some(k => /^(?:forwarded$|x-forwarded-|via$)/.test(k)) ||
      ['authorization','host','origin'].some(k => req.headersDistinct[k]?.length > 1)) return deny();
  if (req.method === 'GET' && !h.authorization) {
    const file = asset(hub.root, req.url);
    if (!file) return deny(404);
    res.writeHead(200, { ...headers, 'Content-Type': file.type, 'Content-Length': file.size });
    const stream = fs.createReadStream(null, { fd: file.fd });
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
    return;
  }
  if (req.method !== 'POST' || h.origin !== hub.url || !['/pair','/rpc'].includes(req.url)) return deny();
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(h['content-type'] || '') || h['content-encoding'] ||
      h['transfer-encoding'] || !h['content-length'] || Number(h['content-length']) > 49152) return deny(400);
  const chunks = [];
  for await (const part of req) chunks.push(part);
  let data;
  try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return deny(400); }
  const now = Date.now();
  hub.expire();
  if (req.url === '/pair') {
    if (!hub.code || h.authorization || !keys(data, ['code','name']) || !name(data.name) ||
        typeof data.code !== 'string' || !timingSafeEqual(digest(data.code), digest(hub.code))) {
      if (hub.code && --hub.attempts <= 0) hub.code = null;
      return deny();
    }
    hub.code = null;
    if (hub.devices.size >= 8) return deny(429);
    const token = random(32), id = random(16);
    hub.devices.set(id, { id, name: data.name.trim(), pairedAt: now, lastSeen: now, expiresAt: now + 8 * 3600000,
      hash: digest(token), calls: 0, window: now, active: 0 });
    return reply(200, { token });
  }
  const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(h.authorization || '');
  if (!match) return deny(401);
  const hash = digest(match[1]);
  const device = [...hub.devices.values()].find(d => timingSafeEqual(hash, d.hash));
  if (!device) return deny(401);
  if (!keys(data, ['method','params']) || !allowed(data.method, data.params)) return deny();
  if (data.method === 'disconnect') {
    hub.devices.delete(device.id);
    return reply(200, { result: {} });
  }
  if (now - device.window >= 10000) { device.window = now; device.calls = 0; }
  if (++device.calls > 60 || device.active >= 4) return deny(429);
  device.lastSeen = now;
  device.active++;
  try {
    const result = await hub.call(data.method, data.params, device.id,
      () => hub.devices.has(device.id) && Date.now() < device.expiresAt);
    if (!hub.devices.has(device.id) || device.expiresAt <= Date.now()) return deny(401);
    reply(200, { result });
  } catch { deny(400); }
  finally { device.active--; }
}

export function createMobileHub({ webRoot, call, host = process.env.AGENT_BRIDGE_MOBILE_HOST,
  certPath = process.env.AGENT_BRIDGE_MOBILE_CERT, keyPath = process.env.AGENT_BRIDGE_MOBILE_KEY }) {
  let current;
  function status() {
    const h = current;
    h?.expire();
    return { running: !!h?.url, url: h?.url ?? null, host: h?.host ?? null, port: h?.port ?? null,
      code: h?.code ?? null, expiresAt: h?.code ? h.expiresAt : null,
      fingerprint: h?.fingerprint ?? null, selfSigned: h?.selfSigned ?? null,
      devices: h ? [...h.devices.values()].map(({ id, name, pairedAt, lastSeen, expiresAt }) =>
        ({ id, name, pairedAt, lastSeen, expiresAt })) : [] };
  }
  function revoke(id) { current?.devices.delete(id); return status(); }
  async function stop() {
    const hub = current;
    current = null;
    if (!hub) return status();
    hub.devices.clear();
    hub.code = null;
    clearInterval(hub.timer);
    for (const socket of hub.sockets) socket.destroy();
    await new Promise(resolve => hub.server.close(resolve));
    return status();
  }
  async function start() {
    if (current && !current.url) throw new Error('Mobile listener is starting');
    if (!current) {
      const root = fs.realpathSync(webRoot);
      if (root !== path.resolve(webRoot) || !fs.statSync(root).isDirectory()) throw new Error('Invalid web root');
      const index = asset(root, '/');
      if (!index) throw new Error('Build the mobile web client first');
      fs.closeSync(index.fd);
      const network = address(host);
      const { key, cert, fingerprint, selfSigned } = credentials(network.host, certPath, keyPath, root);
      const hub = { ...network, root, fingerprint, selfSigned, call, devices: new Map(), sockets: new Set(),
        expire() {
          if (Date.now() >= hub.expiresAt) hub.code = null;
          for (const d of hub.devices.values()) if (Date.now() >= d.expiresAt) hub.devices.delete(d.id);
        } };
      const server = hub.server = https.createServer({ key, cert, minVersion: 'TLSv1.2', maxHeaderSize: 8192,
        headersTimeout: 10000, requestTimeout: 15000, handshakeTimeout: 8000 },
      (req, res) => { void handle(hub, req, res).catch(() => res.destroy()); });
      server.maxConnections = 48;
      server.on('connection', socket => {
        if (!hub.allowed(socket.remoteAddress)) return socket.destroy();
        hub.sockets.add(socket);
        socket.once('close', () => hub.sockets.delete(socket));
      });
      current = hub;
      try {
        server.listen(0, network.host);
        await once(server, 'listening');
        if (hub !== current) throw new Error('Mobile listener stopped');
        hub.port = server.address().port;
        hub.authority = hub.host + ':' + hub.port;
        hub.url = 'https://' + hub.authority;
        hub.timer = setInterval(hub.expire, 10000);
        hub.timer.unref();
      } catch (error) {
        if (current === hub) await stop();
        throw error;
      }
    }
    current.code = random(16);
    current.expiresAt = Date.now() + 180000;
    current.attempts = 5;
    return status();
  }
  return { status, start, revoke, stop };
}
