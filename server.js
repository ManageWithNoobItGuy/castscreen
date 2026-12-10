// CastScreen server: serves the pages over HTTPS (browsers only allow screen
// sharing on secure pages), relays WebRTC signaling over WebSocket, and runs a
// tiny STUN server so browsers learn each other's real LAN address.
// Video itself flows directly between browsers on the LAN, not through here.
import https from 'node:https';
import http from 'node:http';
import dgram from 'node:dgram';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import selfsigned from 'selfsigned';

const dir = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 8443;
const STUN_PORT = Number(process.env.STUN_PORT) || 3478;

const time = () => new Date().toLocaleTimeString('th-TH', { hour12: false });
const log = (...a) => console.log(`[${time()}]`, ...a);

// This server must stay up for the whole event: log anything unexpected instead of exiting.
process.on('uncaughtException', (err) => log('⚠ ข้อผิดพลาด (ระบบยังทำงานต่อ):', err.message));
process.on('unhandledRejection', (err) => log('⚠ ข้อผิดพลาด (ระบบยังทำงานต่อ):', err?.message || err));

function loadCert() {
  const certDir = path.join(dir, '.cert');
  const keyFile = path.join(certDir, 'key.pem');
  const certFile = path.join(certDir, 'cert.pem');
  if (fs.existsSync(keyFile) && fs.existsSync(certFile)) {
    return { key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) };
  }
  const pems = selfsigned.generate([{ name: 'commonName', value: 'castscreen.local' }], {
    days: 3650,
    keySize: 2048,
  });
  fs.mkdirSync(certDir, { recursive: true });
  fs.writeFileSync(keyFile, pems.private);
  fs.writeFileSync(certFile, pems.cert);
  return { key: pems.private, cert: pems.cert };
}

function lanAddresses() {
  const ips = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) ips.push(a.address);
  }
  return ips;
}
const lanUrls = () => lanAddresses().map((ip) => `https://${ip}:${PORT}`);
const stunUrls = () => lanAddresses().map((ip) => `stun:${ip}:${STUN_PORT}`);

const routes = {
  '/': 'index.html',
  '/display': 'display.html',
  '/theme.css': 'theme.css',
};
const types = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
};

// PLAIN_HTTP=1 is only for testing on this Mac: other machines need HTTPS to share their screen.
const PLAIN = process.env.PLAIN_HTTP === '1';
const handler = (req, res) => {
  const url = new URL(req.url, 'https://x');
  let file = routes[url.pathname];
  // Bundled fonts: plain file names only, so nothing outside public/fonts can be reached.
  const font = url.pathname.match(/^\/fonts\/([a-z0-9-]+\.(?:woff2|css))$/);
  if (font) file = 'fonts/' + font[1];
  // Event branding shown on the idle big screen (public/media/brand.mp4 / brand.jpg).
  const media = url.pathname.match(/^\/media\/([a-z0-9-]+\.(?:mp4|webm|jpe?g|png))$/);
  if (media) file = 'media/' + media[1];
  const full = file && path.join(dir, 'public', file);
  if (!full || !fs.existsSync(full)) {
    res.writeHead(404).end('Not found');
    return;
  }
  const type = types[path.extname(full)];
  const cache = full.endsWith('.woff2') ? 'public, max-age=31536000, immutable' : media ? 'no-cache' : 'no-store';
  const size = fs.statSync(full).size;
  // Video needs byte ranges so the browser can stream and loop it.
  const range = media && /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (range && (range[1] || range[2])) {
    let start = range[1] ? Number(range[1]) : size - Number(range[2]);
    let end = range[1] && range[2] ? Number(range[2]) : size - 1;
    start = Math.max(0, start); end = Math.min(end, size - 1);
    if (start > end) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end(); return; }
    res.writeHead(206, { 'Content-Type': type, 'Cache-Control': cache, 'Accept-Ranges': 'bytes',
      'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
    fs.createReadStream(full, { start, end }).on('error', () => res.destroy()).pipe(res);
    return;
  }
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': cache, 'Content-Length': size,
    ...(media ? { 'Accept-Ranges': 'bytes' } : {}) });
  fs.createReadStream(full).on('error', () => res.destroy()).pipe(res);
};
const server = PLAIN ? http.createServer(handler) : https.createServer(loadCert(), handler);
server.on('tlsClientError', () => {}); // a browser rejecting the self-signed cert is normal

// ---- signaling ----
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 256 * 1024 });
wss.on('error', (err) => log('⚠ WebSocket server:', err.message));
const clients = new Map(); // id -> { ws, role, name, seat, sharing }
let nextId = 1;

function send(ws, msg) {
  if (ws.readyState !== 1) return;
  try { ws.send(JSON.stringify(msg)); } catch { /* socket closing */ }
}

function senderList() {
  return [...clients.entries()]
    .filter(([, c]) => c.role === 'sender')
    .map(([id, c]) => ({ id, name: c.name, seat: c.seat, sharing: c.sharing }))
    .sort((a, b) => a.seat - b.seat || Number(a.id) - Number(b.id));
}

function broadcastList() {
  const senders = senderList();
  const msg = { type: 'list', senders };
  const count = {};
  for (const s of senders) count[s.seat] = (count[s.seat] || 0) + 1;
  for (const [, c] of clients) {
    if (c.role === 'display') send(c.ws, msg);
    // Tell each contestant whether another PC uses the same seat number.
    else if (c.role === 'sender') send(c.ws, { type: 'seat', duplicate: count[c.seat] > 1 });
  }
}

const who = (c) => `ที่นั่ง ${c.seat}${c.name ? ` (${c.name})` : ''}`;

wss.on('connection', (ws, req) => {
  const id = String(nextId++);
  const ip = (req.socket.remoteAddress || '').replace('::ffff:', '');
  ws.isAlive = true;
  ws.on('pong', () => (ws.isAlive = true));
  // Without this, one malformed packet would crash the whole server.
  ws.on('error', (err) => log(`⚠ การเชื่อมต่อจาก ${ip} มีปัญหา:`, err.message));

  ws.on('message', (raw) => {
    let m;
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    if (!m || typeof m !== 'object') return;
    if (m.type === 'hello') {
      const known = clients.get(id);
      const c = known || { ws };
      c.role = m.role === 'display' ? 'display' : 'sender';
      if (c.role === 'sender') {
        const wasSharing = c.sharing;
        c.name = String(m.name || '').slice(0, 60);
        c.seat = Math.max(0, Math.min(999, Math.floor(Number(m.seat)) || 0));
        c.sharing = !!m.sharing;
        if (!known) log(`➕ ${who(c)} เชื่อมต่อจาก ${ip}`);
        if (c.sharing && !wasSharing) log(`🟢 ${who(c)} เริ่มแชร์หน้าจอ`);
        if (!c.sharing && wasSharing) log(`⚪ ${who(c)} หยุดแชร์หน้าจอ`);
      } else if (!known) log(`🖥  จอใหญ่เชื่อมต่อจาก ${ip}`);
      clients.set(id, c);
      send(ws, { type: 'welcome', id, urls: lanUrls(), iceServers: [{ urls: stunUrls() }] });
      if (c.role === 'display') send(ws, { type: 'list', senders: senderList() });
      broadcastList();
      return;
    }
    // Big screen → every contestant PC: stop sharing, clear seat/name, start over.
    if (m.type === 'resetAll' && clients.get(id)?.role === 'display') {
      let n = 0;
      for (const [, c] of clients) if (c.role === 'sender') { send(c.ws, { type: 'reset' }); n++; }
      log(`🔄 รีเซ็ตผู้แข่งทั้งหมด (${n} เครื่อง) — ให้กรอกเลขที่นั่ง/ชื่อ แล้วแชร์หน้าจอใหม่`);
      return;
    }
    // Relay: watch / stop / signal go to one peer, tagged with who sent them.
    if (['watch', 'stop', 'signal'].includes(m.type) && typeof m.to === 'string' && clients.has(m.to)) {
      send(clients.get(m.to).ws, { ...m, from: id, to: undefined });
    }
  });

  ws.on('close', () => {
    const c = clients.get(id);
    clients.delete(id);
    if (c?.role === 'sender') { log(`➖ ${who(c)} หลุดการเชื่อมต่อ`); broadcastList(); }
    if (c?.role === 'display') log('🖥  จอใหญ่หลุดการเชื่อมต่อ');
  });
});

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) ws.terminate();
    else {
      ws.isAlive = false;
      try { ws.ping(); } catch { /* closing */ }
    }
  }
}, 10000);

// ---- STUN (RFC 5389 binding only) ----
// Browsers hide their LAN address behind random "*.local" names, which only resolve if the
// network passes multicast (mDNS). Many school/venue networks block it, and then no picture
// gets through. Asking this STUN server gives each browser its real LAN address instead.
const stun = dgram.createSocket('udp4');
stun.on('error', (err) => log('⚠ STUN:', err.message, '(ยังใช้งานได้ถ้าเครือข่ายรองรับ mDNS)'));
stun.on('message', (msg, rinfo) => {
  if (msg.length < 20 || msg.readUInt16BE(0) !== 0x0001 || msg.readUInt32BE(4) !== 0x2112a442) return;
  const res = Buffer.alloc(20 + 12 + 8);
  res.writeUInt16BE(0x0101, 0); // Binding success
  res.writeUInt16BE(12 + 8, 2); // attributes length
  msg.copy(res, 4, 4, 20); // magic cookie + transaction id
  res.writeUInt16BE(0x0020, 20); // XOR-MAPPED-ADDRESS
  res.writeUInt16BE(8, 22);
  res.writeUInt16BE(0x0001, 24); // IPv4
  res.writeUInt16BE(rinfo.port ^ 0x2112, 26);
  const ip = rinfo.address.split('.').map(Number);
  res.writeUInt32BE((((ip[0] << 24) | (ip[1] << 16) | (ip[2] << 8) | ip[3]) ^ 0x2112a442) >>> 0, 28);
  res.writeUInt16BE(0x8028, 32); // FINGERPRINT
  res.writeUInt16BE(4, 34);
  res.writeUInt32BE((zlib.crc32(res.subarray(0, 32)) ^ 0x5354554e) >>> 0, 36);
  stun.send(res, rinfo.port, rinfo.address);
});
stun.bind(STUN_PORT);

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n⚠ พอร์ต ${PORT} ถูกใช้อยู่ — น่าจะเปิด CastScreen ซ้อนกันอยู่แล้วในอีกหน้าต่าง Terminal`);
    console.error('  ปิดตัวเดิมก่อน (Ctrl+C ในหน้าต่างนั้น) แล้วค่อยรันใหม่\n');
    process.exit(1);
  }
  log('⚠ เซิร์ฟเวอร์:', err.message);
});

server.listen(PORT, () => {
  const urls = lanUrls();
  console.log('\nCastScreen is running\n');
  console.log('  จอใหญ่ (MacBook):        https://localhost:' + PORT + '/display');
  console.log('  ผู้เข้าแข่งขัน (Windows):');
  if (!urls.length) console.log('                           ⚠ ไม่พบเครือข่าย — ต่อ Wi-Fi/LAN ก่อนแล้วรันใหม่');
  for (const u of urls) console.log('                           ' + u);
  console.log('\n  ครั้งแรกเบราว์เซอร์จะเตือนเรื่องใบรับรอง ให้กด Advanced → Continue/Proceed');
  console.log('  ปล่อยหน้าต่างนี้เปิดไว้ตลอดการแข่ง (ปิด = ระบบหยุด)\n');
});
