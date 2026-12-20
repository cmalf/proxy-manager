// Proxy Manager — local web app to manage, check and auto-group proxies by country.
// Zero dependencies, Node >= 18. Binds 127.0.0.1 only; every /api call requires
// the per-run token injected into the served page, and the Host header must be
// loopback, so other websites cannot call this local API.
import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import tls from "node:tls";
import dns from "node:dns";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import { spawn } from "node:child_process";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(DIR, "public");
const PROXY_DIR = path.join(DIR, "proxy");
const STATE_FILE = path.join(PROXY_DIR, ".proxy-manager-state.json");
const PORT_FILE = path.join(DIR, ".port");
const TRASH_DIR = process.platform === "darwin" ? path.join(os.homedir(), ".Trash") : path.join(DIR, ".trash");
const CHECK_HOST = process.env.IP_API_HOST || "ip-api.com";
const CHECK_PORT = parseInt(process.env.IP_API_PORT || "80", 10);
const CHECK_TIMEOUT_MS = 10_000;
const CONCURRENCY = 5;
const PORT_EXPLICIT = process.env.PORT !== undefined && process.env.PORT !== "";
const PORT_START = PORT_EXPLICIT ? Number(process.env.PORT) : 3457;
if (!Number.isInteger(PORT_START) || PORT_START < 0 || PORT_START > 65535) {
  console.error(`Invalid PORT: ${process.env.PORT}`);
  process.exit(1);
}
const NO_OPEN = process.argv.includes("--no-open") || process.env.NO_OPEN === "1"
  || process.env.CI === "true" || Boolean(process.env.SSH_CONNECTION)
  || !process.stdout.isTTY;
const API_TOKEN = crypto.randomBytes(24).toString("hex");
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const MAX_CHECK_RESPONSE_BYTES = 64 * 1024;

const regionNames = (() => {
  try { return new Intl.DisplayNames(["en"], { type: "region" }); }
  catch { return null; }
})();
function countryName(code) {
  if (!code) return "Other";
  if (code === "UK") return "United Kingdom";
  try { return (regionNames && regionNames.of(code)) || code; }
  catch { return code; }
}

const log = (...a) => console.log("[proxy-manager]", ...a);

function isManagedFile(name) {
  return /\.txt$/i.test(name) && !name.startsWith("dead-") && !name.endsWith(".bak");
}
function validFileName(name) {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*\.txt$/.test(name)
    && !name.includes("..") && !name.startsWith("dead-") && !name.endsWith(".bak");
}
function ensureProxyDir() {
  fs.mkdirSync(PROXY_DIR, { recursive: true });
}
function resolveFile(name) {
  if (!validFileName(name)) { const e = new Error("Invalid file name"); e.status = 400; throw e; }
  ensureProxyDir();
  const p = path.join(PROXY_DIR, name);
  if (!p.startsWith(PROXY_DIR + path.sep)) { const e = new Error("Invalid file name"); e.status = 400; throw e; }
  return p;
}
function readLines(filePath) {
  const raw = fs.readFileSync(filePath, "utf8");
  return raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
}
function cleanLines(lines) {
  const seen = new Set();
  const out = [];
  for (const l of lines) {
    const t = String(l).trim();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}
function writeLines(filePath, lines) {
  ensureProxyDir();
  fs.writeFileSync(filePath, lines.length ? lines.join("\n") + "\n" : "");
}
function detectCountry(name, lines) {
  for (const l of lines) {
    const m = l.match(/country-([a-z]{2})/i);
    if (m) return m[1].toUpperCase();
  }
  let m = name.match(/^([a-z]{2})\.txt$/i);
  if (m) return m[1].toUpperCase();
  m = name.match(/proxy[-_]?([a-z]{2,4})\.txt$/i);
  if (m) return m[1].slice(0, 2).toUpperCase();
  return null;
}

const ROOT_KEEP = new Set(["gitignore.txt"]); // not a proxy file
function migrateRootProxyFiles() {
  ensureProxyDir();
  let names = [];
  try { names = fs.readdirSync(DIR); } catch { return; }
  for (const name of names) {
    const isProxyFile =
      (/\.txt$/i.test(name) && !ROOT_KEEP.has(name.toLowerCase())) ||
      /\.bak$/i.test(name) ||
      name === ".proxy-manager-state.json";
    if (!isProxyFile) continue;
    const src = path.join(DIR, name);
    try {
      if (!fs.statSync(src).isFile()) continue;
    } catch { continue; }
    let dest = path.join(PROXY_DIR, name);
    if (fs.existsSync(dest)) {
      const ext = name.endsWith(".bak") ? ".bak" : path.extname(name);
      const base = name.slice(0, name.length - ext.length);
      let n = 1;
      while (fs.existsSync(dest)) dest = path.join(PROXY_DIR, `${base}-${n++}${ext}`);
      log(`migrating ${name} -> proxy/${path.basename(dest)} (name already existed in proxy/, kept both)`);
    } else {
      log(`migrating ${name} -> proxy/${name}`);
    }
    try {
      fs.renameSync(src, dest);
    } catch (e) {
      log(`could not migrate ${name}: ${e.message} (left in app root)`);
    }
  }
}
migrateRootProxyFiles();

let state = { files: {} };
try {
  state = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  if (!state.files) state = { files: {} };
} catch { /* not created yet */ }
function saveState() {
  ensureProxyDir();
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

const PROTOCOLS = new Set(["http", "https", "socks4", "socks5", "socks5h"]);

function validHostPort(host, portStr) {
  if (!host || /\s/.test(host)) return false;
  if (!/^[A-Za-z0-9._-]+$/.test(host) && !/^\[[0-9a-fA-F:]+\]$/.test(host)) return false;
  const port = Number(portStr);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}
function makeProxy(protocol, username, password, hostname, port) {
  protocol = String(protocol || "http").toLowerCase();
  if (!PROTOCOLS.has(protocol)) return null;
  hostname = String(hostname || "").replace(/^\[(.*)\]$/, "$1");
  port = Number(port);
  if (!validHostPort(hostname, port)) return null;
  username = username ? safeDecode(username) : "";
  password = password ? safeDecode(password) : "";
  const auth = username
    ? `${encodeURIComponent(username)}${password ? `:${encodeURIComponent(password)}` : ""}@`
    : "";
  const hostPart = hostname.includes(":") ? `[${hostname}]` : hostname;
  return {
    protocol, username, password, hostname, port,
    normalized: `${protocol}://${auth}${hostPart}:${port}`,
  };
}
function safeDecode(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

function parseProxy(line, forcedProtocol = null) {
  let raw = String(line || "").trim()
    .replace(/^["']+|["',;]+$/g, "").trim();
  if (!raw || /\s/.test(raw)) return null;

  const schemeMatch = raw.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):(?:\/\/)?(.+)$/);
  if (!forcedProtocol && schemeMatch && PROTOCOLS.has(schemeMatch[1].toLowerCase())
      && (raw.includes("://") || schemeMatch[2].includes(":"))) {
    const protocol = schemeMatch[1].toLowerCase();
    const rest = schemeMatch[2];
    if (raw.includes("://") && !rest.includes("@")) {
      const colon = parseProxy(rest, protocol);
      if (colon) return colon;
    }
    if (raw.includes("://")) {
      try {
        const u = new URL(raw);
        if (u.hostname) {
          return makeProxy(protocol, u.username, u.password, u.hostname, u.port || defaultPort(protocol));
        }
      } catch { /* fall through to colon parsing */ }
    }
    return parseProxy(rest, protocol);
  }
  const protocol = forcedProtocol || "http";

  if (raw.includes("@")) {
    const at = raw.lastIndexOf("@");
    const left = raw.slice(0, at);
    const right = raw.slice(at + 1);
    const rightParts = right.split(":");
    const leftParts = left.split(":");
    if (leftParts.length === 2 && /^\d+$/.test(leftParts[1]) && looksLikeHost(leftParts[0])
        && !(rightParts.length === 2 && /^\d+$/.test(rightParts[1]) && looksLikeHost(rightParts[0]))) {
      const [user, ...pass] = rightParts;
      return makeProxy(protocol, user, pass.join(":"), leftParts[0], leftParts[1]);
    }
    if (rightParts.length >= 2 && /^\d+$/.test(rightParts[rightParts.length - 1])) {
      const host = rightParts.slice(0, -1).join(":");
      const port = rightParts[rightParts.length - 1];
      const [user, ...pass] = leftParts;
      return makeProxy(protocol, user, pass.join(":"), host, port);
    }
    return null;
  }

  const parts = raw.split(":");
  if (parts.length === 2) return makeProxy(protocol, "", "", parts[0], parts[1]);
  if (parts.length >= 4 && /^\d+$/.test(parts[1]) && looksLikeHost(parts[0])) {
    return makeProxy(protocol, parts[2], parts.slice(3).join(":"), parts[0], parts[1]);
  }
  if (parts.length >= 4 && /^\d+$/.test(parts[parts.length - 1])
      && looksLikeHost(parts[parts.length - 2])) {
    return makeProxy(protocol, parts[0], parts.slice(1, -2).join(":"),
      parts[parts.length - 2], parts[parts.length - 1]);
  }
  return null;
}
function looksLikeHost(s) {
  return /^[A-Za-z0-9._-]+$/.test(s);
}
function defaultPort(protocol) {
  return protocol === "https" ? 443 : protocol.startsWith("socks") ? 1080 : 80;
}
function normalizeLine(line) {
  const p = parseProxy(line);
  return p ? p.normalized : null;
}
function maskRawLine(line) {
  const p = parseProxy(line);
  if (p) return maskProxy(line);
  return String(line).replace(/(:)[^:@/\s]+(@)/g, "$1•••$2")
    .replace(/^([^:\s]+):([^:\s]+):/, "$1:•••:");
}
function maskProxy(line) {
  const p = parseProxy(line);
  if (!p) return String(line);
  const host = p.hostname.includes(":") ? `[${p.hostname}]` : p.hostname;
  return `${p.protocol}://${p.username ? `${p.username}:•••@` : ""}${host}:${p.port}`;
}

function openHttpTunnel(parsed, timeoutMs, cb) {
  const auth = "Basic " + Buffer.from(`${parsed.username}:${parsed.password}`).toString("base64");
  let sock;
  let settled = false;
  const fail = (e) => { if (!settled) { settled = true; try { sock && sock.destroy(); } catch {} cb(e); } };
  const onReady = () => {
    sock.write(
      `CONNECT ${CHECK_HOST}:${CHECK_PORT} HTTP/1.1\r\n` +
      `Host: ${CHECK_HOST}:${CHECK_PORT}\r\n` +
      (parsed.username ? `Proxy-Authorization: ${auth}\r\n` : "") +
      `Proxy-Connection: keep-alive\r\n\r\n`
    );
    let buf = Buffer.alloc(0);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf("\r\n\r\n");
      if (idx === -1) return;
      const head = buf.slice(0, idx).toString("latin1");
      const status = parseInt(head.split(" ")[1] || "0", 10);
      sock.removeListener("data", onData);
      if (status !== 200) return fail(new Error(`Proxy rejected CONNECT (HTTP ${status})`));
      if (!settled) {
        settled = true;
        const rest = buf.slice(idx + 4);
        if (rest.length) sock.unshift(rest);
        cb(null, sock);
      }
    };
    sock.on("data", onData);
  };
  if (parsed.protocol === "https") {
    sock = tls.connect({ host: parsed.hostname, port: parsed.port, servername: parsed.hostname });
    sock.once("secureConnect", onReady);
  } else {
    sock = net.connect(parsed.port, parsed.hostname);
    sock.once("connect", onReady);
  }
  sock.setTimeout(timeoutMs, () => fail(new Error(`Timeout ${timeoutMs / 1000}s`)));
  sock.on("error", (e) => fail(new Error(`Cannot connect to proxy (${e.code || e.message})`)));
}

function resolveIPv4(host) {
  return new Promise((resolve) => {
    if (net.isIPv4(host)) return resolve(host);
    dns.lookup(host, { family: 4 }, (err, addr) => resolve(err ? null : addr));
  });
}

async function openSocks5Tunnel(parsed, timeoutMs, cb) {
  const sock = net.connect(parsed.port, parsed.hostname);
  let settled = false;
  const fail = (e) => { if (!settled) { settled = true; try { sock.destroy(); } catch {} cb(e); } };
  sock.setTimeout(timeoutMs, () => fail(new Error(`Timeout ${timeoutMs / 1000}s`)));
  sock.on("error", (e) => fail(new Error(`Cannot connect to proxy (${e.code || e.message})`)));

  let buf = Buffer.alloc(0);
  const waiters = [];
  sock.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (waiters.length && buf.length >= waiters[0].n) {
      const w = waiters.shift();
      const out = buf.slice(0, w.n);
      buf = buf.slice(w.n);
      w.resolve(out);
    }
  });
  const read = (n) => new Promise((resolve, reject) => {
    if (buf.length >= n) {
      const out = buf.slice(0, n);
      buf = buf.slice(n);
      return resolve(out);
    }
    const w = { n, resolve };
    waiters.push(w);
    sock.once("close", () => {
      const i = waiters.indexOf(w);
      if (i !== -1) { waiters.splice(i, 1); reject(new Error("Proxy closed the connection")); }
    });
  });

  try {
    await new Promise((resolve, reject) => {
      sock.once("connect", resolve);
      sock.once("error", reject);
    });
    const methods = parsed.username ? [0x00, 0x02] : [0x00];
    sock.write(Buffer.from([0x05, methods.length, ...methods]));
    const greet = await read(2);
    if (greet[0] !== 0x05 || greet[1] === 0xff) throw new Error("SOCKS5: no acceptable auth method");
    if (greet[1] === 0x02) {
      const user = Buffer.from(parsed.username);
      const pass = Buffer.from(parsed.password);
      if (user.length > 255 || pass.length > 255) throw new Error("SOCKS5: credentials too long");
      sock.write(Buffer.concat([
        Buffer.from([0x01, user.length]), user,
        Buffer.from([pass.length]), pass,
      ]));
      const authRes = await read(2);
      if (authRes[1] !== 0x00) throw new Error("SOCKS5: authentication failed");
    }
    let addrPart;
    const ip = parsed.protocol === "socks5" ? await resolveIPv4(CHECK_HOST) : null;
    if (ip) {
      addrPart = Buffer.from([0x01, ...ip.split(".").map(Number)]);
    } else {
      const hostBuf = Buffer.from(CHECK_HOST);
      addrPart = Buffer.concat([Buffer.from([0x03, hostBuf.length]), hostBuf]);
    }
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(CHECK_PORT);
    sock.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrPart, portBuf]));
    const head = await read(4);
    if (head[1] !== 0x00) throw new Error(`SOCKS5: connect rejected (code ${head[1]})`);
    const atyp = head[3];
    if (atyp === 0x01) await read(4 + 2);
    else if (atyp === 0x03) { const len = (await read(1))[0]; await read(len + 2); }
    else if (atyp === 0x04) await read(16 + 2);
    else throw new Error("SOCKS5: bad reply address type");
    if (!settled) {
      settled = true;
      sock.removeAllListeners("data");
      sock.setTimeout(0);
      if (buf.length) sock.unshift(buf);
      cb(null, sock);
    }
  } catch (e) {
    fail(e instanceof Error && /SOCKS5|closed/.test(e.message) ? e
      : new Error(`Cannot connect to proxy (${e.code || e.message})`));
  }
}

async function openSocks4Tunnel(parsed, timeoutMs, cb) {
  const sock = net.connect(parsed.port, parsed.hostname);
  let settled = false;
  const fail = (e) => { if (!settled) { settled = true; try { sock.destroy(); } catch {} cb(e); } };
  sock.setTimeout(timeoutMs, () => fail(new Error(`Timeout ${timeoutMs / 1000}s`)));
  sock.on("error", (e) => fail(new Error(`Cannot connect to proxy (${e.code || e.message})`)));
  sock.once("connect", async () => {
    const ip = await resolveIPv4(CHECK_HOST);
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(CHECK_PORT);
    const user = Buffer.from(parsed.username || "");
    let req;
    if (ip) {
      req = Buffer.concat([
        Buffer.from([0x04, 0x01]), portBuf,
        Buffer.from(ip.split(".").map(Number)), user, Buffer.from([0x00]),
      ]);
    } else {
      req = Buffer.concat([
        Buffer.from([0x04, 0x01]), portBuf,
        Buffer.from([0, 0, 0, 1]), user, Buffer.from([0x00]),
        Buffer.from(CHECK_HOST), Buffer.from([0x00]),
      ]);
    }
    let buf = Buffer.alloc(0);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length < 8) return;
      sock.removeListener("data", onData);
      if (buf[1] !== 0x5a) return fail(new Error(`SOCKS4: request rejected (code ${buf[1]})`));
      if (!settled) {
        settled = true;
        sock.setTimeout(0);
        const rest = buf.slice(8);
        if (rest.length) sock.unshift(rest);
        cb(null, sock);
      }
    };
    sock.on("data", onData);
    sock.write(req);
  });
}

function openTunnel(parsed, timeoutMs, cb) {
  if (parsed.protocol === "socks5" || parsed.protocol === "socks5h") {
    openSocks5Tunnel(parsed, timeoutMs, cb);
  } else if (parsed.protocol === "socks4") {
    openSocks4Tunnel(parsed, timeoutMs, cb);
  } else {
    openHttpTunnel(parsed, timeoutMs, cb);
  }
}

function checkOne(proxyLine, timeoutMs = CHECK_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const parsed = parseProxy(proxyLine);
    if (!parsed) {
      return resolve({ status: "dead", ms: 0, error: "Invalid proxy format" });
    }
    let done = false;
    let connectMs = null;
    let sock = null;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { sock && sock.destroy(); } catch { /* ignore */ }
      resolve({ ...r, ms: Date.now() - t0 });
    };
    const timer = setTimeout(
      () => finish({ status: "dead", connectMs, error: `Timeout ${timeoutMs / 1000}s` }),
      timeoutMs
    );
    openTunnel(parsed, timeoutMs, (err, tunnel) => {
      if (done) { try { tunnel && tunnel.destroy(); } catch {} return; }
      if (err) return finish({ status: "dead", connectMs, error: err.message });
      sock = tunnel;
      connectMs = Date.now() - t0;
      let buf = Buffer.alloc(0);
      sock.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (buf.length > MAX_CHECK_RESPONSE_BYTES) {
          finish({ status: "alive", connectMs, error: "Proxy is up, IP response too large" });
        }
      });
      sock.on("error", () => finish({ status: "alive", connectMs, error: "Proxy is up, IP response unreadable" }));
      sock.on("end", () => {
        if (done) return;
        const idx = buf.indexOf("\r\n\r\n");
        if (idx === -1) return finish({ status: "alive", connectMs, error: "Proxy is up, IP response unreadable" });
        const head = buf.slice(0, idx).toString("latin1");
        const httpStatus = parseInt(head.split(" ")[1] || "0", 10);
        if (httpStatus !== 200) {
          return finish({ status: "alive", connectMs, error: `Proxy is up, IP check failed (HTTP ${httpStatus})` });
        }
        let body = buf.slice(idx + 4).toString("utf8");
        if (/transfer-encoding:\s*chunked/i.test(head)) {
          let pos = 0;
          let out = "";
          while (true) {
            const eol = body.indexOf("\r\n", pos);
            if (eol === -1) break;
            const size = parseInt(body.slice(pos, eol), 16);
            if (!size) break;
            out += body.slice(eol + 2, eol + 2 + size);
            pos = eol + 2 + size + 2;
          }
          body = out;
        }
        try {
          const j = JSON.parse(body);
          if (j.status === "success") {
            return finish({
              status: "alive", connectMs,
              ip: j.query || null, country: j.country || null,
              countryCode: j.countryCode || null, city: j.city || null,
              isp: j.isp || null, org: j.org || null,
            });
          }
          return finish({ status: "alive", connectMs, error: `Proxy is up, IP info failed (${j.message || "unknown"})` });
        } catch {
          return finish({ status: "alive", connectMs, error: "Proxy is up, IP response unreadable" });
        }
      });
      sock.write(
        `GET /json/?fields=status,message,country,countryCode,city,isp,org,as,query HTTP/1.1\r\n` +
        `Host: ${CHECK_HOST}\r\n` +
        `Accept-Encoding: identity\r\n` +
        `Connection: close\r\n\r\n`
      );
    });
  });
}

async function runChecks(lines, onResult) {
  const results = new Array(lines.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(CONCURRENCY, lines.length) }, async () => {
    while (next < lines.length) {
      const i = next++;
      const r = await checkOne(lines[i]);
      results[i] = r;
      onResult(i, lines[i], r);
    }
  });
  await Promise.all(workers);
  return results;
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body) });
  res.end(body);
}
async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY_BYTES) { const e = new Error("Request body too large"); e.status = 413; throw e; }
    chunks.push(c);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return {};
  try { return JSON.parse(text); }
  catch { const e = new Error("Invalid JSON body"); e.status = 400; throw e; }
}
function listFiles() {
  ensureProxyDir();
  return fs.readdirSync(PROXY_DIR)
    .filter((n) => isManagedFile(n) && fs.statSync(path.join(PROXY_DIR, n)).isFile())
    .sort((a, b) => a.localeCompare(b))
    .map((name) => {
      const lines = readLines(path.join(PROXY_DIR, name));
      const country = detectCountry(name, lines);
      const st = state.files[name] || {};
      return {
        name, country, countryName: countryName(country),
        lines: lines.length,
        mtime: fs.statSync(path.join(PROXY_DIR, name)).mtimeMs,
        lastCheck: st.lastCheck || null,
        alive: st.alive ?? null, dead: st.dead ?? null,
      };
    });
}
function parsePasted(content) {
  const valid = [];
  const invalid = [];
  const entries = []; // per pasted line: {raw, masked, normalized|null, duplicate}
  const seen = new Set();
  for (const rawLine of String(content || "").split(/\r?\n/)) {
    const t = rawLine.trim();
    if (!t) continue;
    const normalized = normalizeLine(t);
    if (!normalized) {
      invalid.push(t);
      entries.push({ raw: t, masked: maskRawLine(t), normalized: null, duplicate: false });
      continue;
    }
    const duplicate = seen.has(normalized);
    if (!duplicate) { seen.add(normalized); valid.push(normalized); }
    entries.push({ raw: t, masked: maskProxy(normalized), normalized, duplicate });
  }
  return { valid, invalid, entries };
}

let operationRunning = false;
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://127.0.0.1");
    const parts = url.pathname.split("/").filter(Boolean);

    const host = String(req.headers.host || "").toLowerCase();
    if (!/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host)) {
      return sendJson(res, 403, { error: "Forbidden host" });
    }
    if (url.pathname.startsWith("/api/")) {
      const given = req.headers["x-proxy-manager-token"] || url.searchParams.get("token") || "";
      const a = Buffer.from(String(given));
      const b = Buffer.from(API_TOKEN);
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        return sendJson(res, 403, { error: "Forbidden (missing API token)" });
      }
    }

    if (req.method === "GET" && url.pathname === "/") {
      const html = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8")
        .replaceAll("__PROXY_MANAGER_TOKEN__", API_TOKEN);
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Length": Buffer.byteLength(html) });
      return res.end(html);
    }
    if (req.method === "GET" && url.pathname === "/api/health") {
      return sendJson(res, 200, { ok: true, dir: PROXY_DIR, appDir: DIR, checkHost: CHECK_HOST });
    }

    if (req.method === "GET" && url.pathname === "/api/files") {
      return sendJson(res, 200, { files: listFiles() });
    }

    if (req.method === "GET" && parts[0] === "api" && parts[1] === "files" && parts.length === 3) {
      const name = decodeURIComponent(parts[2]);
      const fp = resolveFile(name);
      if (!fs.existsSync(fp)) return sendJson(res, 404, { error: "File not found" });
      const lines = readLines(fp);
      const st = state.files[name] || {};
      return sendJson(res, 200, {
        name, country: detectCountry(name, lines),
        lines: lines.map((l, i) => ({
          index: i, raw: l, masked: maskProxy(l),
          result: (st.results || {})[maskProxy(l)] || null,
        })),
      });
    }

    if (req.method === "POST" && url.pathname === "/api/files") {
      const body = await readJsonBody(req);
      const name = String(body.name || "").trim();
      if (!validFileName(name)) return sendJson(res, 400, { error: "Invalid file name (letters/numbers/-/_ only, must end in .txt)" });
      const filePath = resolveFile(name);
      if (fs.existsSync(filePath)) return sendJson(res, 409, { error: `File ${name} already exists` });
      const { valid, invalid } = parsePasted(body.content || "");
      writeLines(filePath, valid);
      return sendJson(res, 201, { name, lines: valid.length, invalid: invalid.length, country: detectCountry(name, valid) });
    }

    if (req.method === "PUT" && parts[0] === "api" && parts[1] === "files" && parts.length === 3) {
      const name = decodeURIComponent(parts[2]);
      const filePath = resolveFile(name);
      if (!fs.existsSync(filePath)) return sendJson(res, 404, { error: "File not found" });
      const body = await readJsonBody(req);
      const lines = cleanLines(String(body.content || "").split(/\r?\n/).map((l) => normalizeLine(l) || l.trim()));
      const invalid = lines.filter((l) => !parseProxy(l));
      fs.copyFileSync(filePath, filePath + ".bak");
      writeLines(filePath, lines);
      delete state.files[name];
      saveState();
      return sendJson(res, 200, { name, lines: lines.length, invalid: invalid.length, country: detectCountry(name, lines) });
    }

    if (req.method === "POST" && parts[0] === "api" && parts[1] === "files" && parts.length === 4 && parts[3] === "rename") {
      const name = decodeURIComponent(parts[2]);
      const body = await readJsonBody(req);
      const to = String(body.name || "").trim();
      if (!validFileName(to)) return sendJson(res, 400, { error: "Invalid new name" });
      const fromPath = resolveFile(name);
      const toPath = resolveFile(to);
      if (!fs.existsSync(fromPath)) return sendJson(res, 404, { error: "File not found" });
      if (to === name) return sendJson(res, 200, { from: name, to });
      if (fs.existsSync(toPath)) return sendJson(res, 409, { error: `File ${to} already exists` });
      fs.renameSync(fromPath, toPath);
      if (fs.existsSync(fromPath + ".bak") && !fs.existsSync(toPath + ".bak")) {
        try { fs.renameSync(fromPath + ".bak", toPath + ".bak"); } catch { /* keep going */ }
      }
      if (state.files[name]) { state.files[to] = state.files[name]; delete state.files[name]; saveState(); }
      return sendJson(res, 200, { from: name, to });
    }

    if (req.method === "DELETE" && parts[0] === "api" && parts[1] === "files" && parts.length === 3) {
      const name = decodeURIComponent(parts[2]);
      const filePath = resolveFile(name);
      if (!fs.existsSync(filePath)) return sendJson(res, 404, { error: "File not found" });
      fs.mkdirSync(TRASH_DIR, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      const dest = path.join(TRASH_DIR, `${name.replace(/\.txt$/i, "")}-${stamp}.txt`);
      fs.renameSync(filePath, dest);
      delete state.files[name];
      saveState();
      return sendJson(res, 200, { deleted: name, trashedAs: path.basename(dest) });
    }

    if (req.method === "POST" && parts[0] === "api" && parts[1] === "files" && parts.length === 4 && parts[3] === "lines") {
      const name = decodeURIComponent(parts[2]);
      const filePath = resolveFile(name);
      if (!fs.existsSync(filePath)) return sendJson(res, 404, { error: "File not found" });
      const body = await readJsonBody(req);
      const { valid, invalid } = parsePasted(body.content || body.line || "");
      if (!valid.length) {
        return sendJson(res, 400, { error: "No valid proxy lines found", invalid });
      }
      const before = readLines(filePath);
      const lines = cleanLines([...before, ...valid]);
      fs.copyFileSync(filePath, filePath + ".bak");
      writeLines(filePath, lines);
      return sendJson(res, 200, {
        name, added: lines.length - before.length, lines: lines.length,
        invalid: invalid.length, invalidLines: invalid,
      });
    }

    if (req.method === "DELETE" && parts[0] === "api" && parts[1] === "files" && parts.length === 5 && parts[3] === "lines") {
      const name = decodeURIComponent(parts[2]);
      const idx = parseInt(parts[4], 10);
      const filePath = resolveFile(name);
      if (!fs.existsSync(filePath)) return sendJson(res, 404, { error: "File not found" });
      const lines = readLines(filePath);
      if (Number.isNaN(idx) || idx < 0 || idx >= lines.length) return sendJson(res, 400, { error: "Invalid line index" });
      const removed = lines.splice(idx, 1)[0];
      fs.copyFileSync(filePath, filePath + ".bak");
      writeLines(filePath, lines);
      return sendJson(res, 200, { name, removed: maskProxy(removed), lines: lines.length });
    }

    if (req.method === "GET" && url.pathname === "/api/check-one") {
      const u = url.searchParams.get("url") || "";
      const r = await checkOne(u);
      return sendJson(res, 200, { url: maskProxy(u), ...r });
    }

    if (req.method === "POST" && url.pathname === "/api/import") {
      if (operationRunning) return sendJson(res, 409, { error: "Another check/import is already running" });
      operationRunning = true;
      try {
      const body = await readJsonBody(req);
      const { valid, invalid, entries } = parsePasted(body.content || "");
      if (entries.length > 2000) return sendJson(res, 400, { error: "Too many proxies (max 2000 per import)" });
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      const duplicates = entries.filter((e) => e.duplicate).length;
      send({
        type: "start", total: entries.length, toCheck: valid.length,
        invalid: invalid.length, duplicates,
        lines: entries.map((e, i) => ({
          index: i, masked: e.masked,
          outcome: !e.normalized ? "invalid" : e.duplicate ? "duplicate" : "pending",
        })),
      });
      const byCountry = {};
      let alive = 0;
      let dead = 0;
      let saved = 0;
      const pending = new Map(); // file -> [{line, result}]
      const resultByNormalized = new Map();
      await runChecks(valid, (i, line, r) => {
        let file = null;
        if (r.status === "alive") {
          alive++;
          const cc = (r.countryCode || "unknown").toLowerCase();
          file = `${cc}.txt`;
          byCountry[cc] = (byCountry[cc] || 0) + 1;
          if (!pending.has(file)) pending.set(file, []);
          pending.get(file).push({ line, result: r });
        } else {
          dead++;
        }
        resultByNormalized.set(line, { file, ...r });
        entries.forEach((e, idx) => {
          if (e.normalized !== line) return;
          send({
            type: "result", index: idx, masked: e.masked, file,
            duplicate: e.duplicate, ...r,
          });
        });
      });
      entries.forEach((e, idx) => {
        if (!e.normalized) {
          send({
            type: "result", index: idx, masked: e.masked, file: null,
            status: "invalid", error: "Unrecognized proxy format",
          });
        }
      });
      for (const [file, items] of pending) {
        const filePath = resolveFile(file);
        const existing = fs.existsSync(filePath) ? readLines(filePath) : [];
        if (existing.length) fs.copyFileSync(filePath, filePath + ".bak");
        const merged = cleanLines([...existing, ...items.map((x) => x.line)]);
        saved += merged.length - existing.length;
        writeLines(filePath, merged);
        const st = state.files[file] || { results: {} };
        st.results = st.results || {};
        for (const { line, result } of items) st.results[maskProxy(line)] = result;
        st.lastCheck = new Date().toISOString();
        st.alive = Object.values(st.results).filter((x) => x.status === "alive").length;
        st.dead = Object.values(st.results).filter((x) => x.status === "dead").length;
        st.total = merged.length;
        state.files[file] = st;
      }
      if (pending.size) saveState();
      send({ type: "done", alive, dead, invalid: invalid.length, duplicates, total: entries.length, saved, byCountry });
      return res.end();
      } finally { operationRunning = false; }
    }

    if (req.method === "GET" && (url.pathname === "/api/check" || url.pathname === "/api/check-all")) {
      if (operationRunning) return sendJson(res, 409, { error: "Another check/import is already running" });
      operationRunning = true;
      try {
      const autoRemove = url.searchParams.get("autoRemove") !== "0";
      let targets;
      if (url.pathname === "/api/check-all") {
        targets = listFiles().map((f) => f.name);
      } else {
        const f = url.searchParams.get("file") || "";
        if (!f || !validFileName(f) || !fs.existsSync(resolveFile(f))) {
          return sendJson(res, 400, { error: "Invalid file parameter" });
        }
        targets = [f];
      }
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      let totalAlive = 0;
      let totalDead = 0;
      let totalRemoved = 0;
      for (const file of targets) {
        const filePath = resolveFile(file);
        const lines = readLines(filePath);
        send({ type: "file-start", file, total: lines.length });
        const results = {};
        let alive = 0;
        let dead = 0;
        const deadIdx = [];
        await runChecks(lines, (i, line, r) => {
          results[maskProxy(line)] = r;
          if (r.status === "alive") alive++;
          else { dead++; deadIdx.push(i); }
          send({ type: "result", file, index: i, masked: maskProxy(line), ...r });
        });
        let removed = 0;
        if (autoRemove && deadIdx.length > 0) {
          const deadLines = deadIdx.map((i) => lines[i]);
          fs.copyFileSync(filePath, filePath + ".bak");
          writeLines(filePath, lines.filter((_, i) => !deadIdx.includes(i)));
          const stamp = new Date().toISOString().slice(0, 19).replace("T", " ");
          const deadPath = path.join(PROXY_DIR, `dead-${file}`);
          fs.appendFileSync(deadPath, `# --- ${stamp} — ${deadLines.length} dead proxies ---\n${deadLines.join("\n")}\n`);
          removed = deadLines.length;
        }
        state.files[file] = { lastCheck: new Date().toISOString(), alive, dead, total: lines.length, results };
        saveState();
        totalAlive += alive;
        totalDead += dead;
        totalRemoved += removed;
        send({ type: "file-done", file, alive, dead, removed });
      }
      send({ type: "done", alive: totalAlive, dead: totalDead, removed: totalRemoved });
      return res.end();
      } finally { operationRunning = false; }
    }

    return sendJson(res, 404, { error: "Unknown route" });
  } catch (e) {
    log("error:", e.message);
    if (!res.headersSent) return sendJson(res, e.status || 500, { error: e.message || "Server error" });
    try { res.end(); } catch { /* ignore */ }
  }
});

function openBrowser(url) {
  if (NO_OPEN) return;
  const cmd = process.platform === "darwin" ? ["open", [url]]
    : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]]
    : ["xdg-open", [url]];
  try {
    const child = spawn(cmd[0], cmd[1], { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
  } catch { /* URL is printed either way */ }
}
function listen(port, attempts = PORT_EXPLICIT ? 1 : 10) {
  const onError = (e) => {
    if (e.code === "EADDRINUSE" && attempts > 1) {
      log(`port ${port} is taken, trying ${port + 1}...`);
      listen(port + 1, attempts - 1);
    } else {
      console.error("Failed to start:", e.message);
      process.exit(1);
    }
  };
  server.once("error", onError);
  server.listen(port, "127.0.0.1", () => {
    server.removeListener("error", onError);
    const actual = server.address().port;
    fs.writeFileSync(PORT_FILE, String(actual));
    const url = `http://localhost:${actual}`;
    log(`running at ${url}  (proxy files: ${PROXY_DIR})`);
    if (NO_OPEN) log(`open ${url} in your browser`);
    openBrowser(url);
  });
}
listen(PORT_START);
