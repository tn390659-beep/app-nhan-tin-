'use strict';
// Máy chủ Nhắn Nhanh: chỉ dùng module có sẵn của Node, không cần cài gói nào.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const INDEX = path.join(__dirname, 'public', 'index.html');

// ---------- Dữ liệu ----------
let db = { users: {}, sessions: {}, messages: [] };
try { db = { ...db, ...JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) }; } catch {}
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flush, 200);
}
function flush() {
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db), { mode: 0o600 });
  fs.renameSync(tmp, DATA_FILE); // ghi nguyên tử, không để file dở dang
}
process.on('SIGINT', () => { flush(); process.exit(0); });
process.on('SIGTERM', () => { flush(); process.exit(0); });

// ---------- Tiện ích ----------
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const hashPassword = (pw, salt) => crypto.scryptSync(pw, salt, 64).toString('hex');
const publicUser = u => ({ username: u.username, name: u.name });
const clean = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}
function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > 20000) { reject(Object.assign(new Error('Dữ liệu quá lớn'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString() || '{}')); }
      catch { reject(Object.assign(new Error('JSON không hợp lệ'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}
function userFromToken(token) {
  const name = token && db.sessions[sha(token)];
  return name && db.users[name] ? db.users[name] : null;
}
function authed(req, url) {
  const h = req.headers.authorization || '';
  return userFromToken(h.startsWith('Bearer ') ? h.slice(7) : url.searchParams.get('token'));
}

// Giới hạn đăng nhập sai theo địa chỉ + tên (chống dò mật khẩu)
const fails = new Map();
function tooMany(key) {
  const f = fails.get(key);
  return f && f.n >= 8 && Date.now() - f.t < 10 * 60000;
}
function noteFail(key) {
  const f = fails.get(key);
  fails.set(key, { n: f && Date.now() - f.t < 10 * 60000 ? f.n + 1 : 1, t: Date.now() });
}

// ---------- Thời gian thực (SSE) ----------
const streams = new Map(); // username -> Set<res>
const online = u => (streams.get(u)?.size || 0) > 0;
function emit(username, event, data) {
  for (const res of streams.get(username) || []) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}
function broadcastPresence(username) {
  const data = { username, online: online(username) };
  for (const u of Object.keys(db.users)) if (u !== username) emit(u, 'presence', data);
}
setInterval(() => { for (const set of streams.values()) for (const r of set) r.write(': ping\n\n'); }, 25000).unref();

// ---------- API ----------
const routes = {
  async 'POST /api/register'(req, res) {
    const b = await readJson(req);
    const username = clean(b.username, 20).toLowerCase();
    const name = clean(b.name, 30) || username;
    const password = typeof b.password === 'string' ? b.password : '';
    if (!/^[a-z0-9_]{3,20}$/.test(username)) return send(res, 400, { error: 'Tên đăng nhập gồm 3-20 ký tự: chữ thường, số, dấu _' });
    if (password.length < 6 || password.length > 100) return send(res, 400, { error: 'Mật khẩu cần từ 6 ký tự' });
    if (db.users[username]) return send(res, 409, { error: 'Tên đăng nhập đã có người dùng' });
    const salt = crypto.randomBytes(16).toString('hex');
    db.users[username] = { username, name, salt, hash: hashPassword(password, salt), created: Date.now() };
    return login(res, db.users[username]);
  },
  async 'POST /api/login'(req, res) {
    const b = await readJson(req);
    const username = clean(b.username, 20).toLowerCase();
    const key = req.socket.remoteAddress + '|' + username;
    if (tooMany(key)) return send(res, 429, { error: 'Sai quá nhiều lần, thử lại sau 10 phút' });
    const u = db.users[username];
    const pw = typeof b.password === 'string' ? b.password.slice(0, 100) : '';
    // luôn băm một lần để thời gian phản hồi không lộ tên nào tồn tại
    const test = hashPassword(pw, u ? u.salt : 'x'.repeat(32));
    if (!u || !crypto.timingSafeEqual(Buffer.from(test), Buffer.from(u.hash))) {
      noteFail(key);
      return send(res, 401, { error: 'Sai tên đăng nhập hoặc mật khẩu' });
    }
    fails.delete(key);
    return login(res, u);
  },
  'POST /api/logout'(req, res, url, me) {
    const h = req.headers.authorization || '';
    delete db.sessions[sha(h.slice(7))];
    save();
    send(res, 200, { ok: true });
  },
  'GET /api/sync'(req, res, url, me) {
    const mine = db.messages.filter(m => m.from === me.username || m.to === me.username);
    const peers = new Set(mine.map(m => (m.from === me.username ? m.to : m.from)));
    send(res, 200, {
      me: publicUser(me),
      peers: [...peers].filter(p => db.users[p]).map(p => ({ ...publicUser(db.users[p]), online: online(p) })),
      messages: mine,
    });
  },
  'GET /api/users'(req, res, url, me) {
    const q = clean(url.searchParams.get('q'), 20).toLowerCase();
    if (q.length < 2) return send(res, 200, { users: [] });
    const users = Object.values(db.users)
      .filter(u => u.username !== me.username && (u.username.includes(q) || u.name.toLowerCase().includes(q)))
      .slice(0, 10).map(u => ({ ...publicUser(u), online: online(u.username) }));
    send(res, 200, { users });
  },
  async 'POST /api/send'(req, res, url, me) {
    const b = await readJson(req);
    const to = clean(b.to, 20).toLowerCase();
    const text = clean(b.text, 2000);
    if (!db.users[to] || to === me.username) return send(res, 400, { error: 'Người nhận không hợp lệ' });
    if (!text) return send(res, 400, { error: 'Tin nhắn trống' });
    const m = { id: crypto.randomUUID(), from: me.username, to, text, at: Date.now() };
    const reply = clean(b.reply, 300);
    if (reply) m.reply = reply;
    db.messages.push(m);
    save();
    emit(to, 'message', m);
    emit(me.username, 'message', m); // đồng bộ sang các thiết bị khác của mình
    send(res, 200, { message: m });
  },
  async 'POST /api/react'(req, res, url, me) {
    const b = await readJson(req);
    const m = db.messages.find(x => x.id === b.id);
    if (!m || (m.from !== me.username && m.to !== me.username)) return send(res, 404, { error: 'Không tìm thấy tin nhắn' });
    const allowed = ['❤️', '😆', '😮', '😢', '😠', '👍', ''];
    if (!allowed.includes(b.react)) return send(res, 400, { error: 'Cảm xúc không hợp lệ' });
    m.reacts = { ...(m.reacts || {}), [me.username]: b.react };
    if (!b.react) delete m.reacts[me.username];
    save();
    for (const u of [m.from, m.to]) emit(u, 'react', { id: m.id, reacts: m.reacts });
    send(res, 200, { reacts: m.reacts });
  },
  async 'POST /api/read'(req, res, url, me) {
    const b = await readJson(req);
    const peer = clean(b.peer, 20).toLowerCase();
    const changed = [];
    for (const m of db.messages) if (m.from === peer && m.to === me.username && !m.readAt) { m.readAt = Date.now(); changed.push(m.id); }
    if (changed.length) { save(); emit(peer, 'read', { ids: changed, at: Date.now() }); }
    send(res, 200, { ok: true });
  },
  async 'POST /api/profile'(req, res, url, me) {
    const b = await readJson(req);
    const name = clean(b.name, 30);
    if (!name) return send(res, 400, { error: 'Tên không được trống' });
    me.name = name;
    save();
    send(res, 200, { me: publicUser(me) });
  },
};
function login(res, u) {
  const token = crypto.randomBytes(32).toString('hex');
  db.sessions[sha(token)] = u.username;
  save();
  send(res, 200, { token, me: publicUser(u) });
}

function stream(req, res, me) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 2000\n\n');
  const set = streams.get(me.username) || new Set();
  streams.set(me.username, set);
  set.add(res);
  if (set.size === 1) broadcastPresence(me.username);
  req.on('close', () => {
    set.delete(res);
    if (!set.size) { streams.delete(me.username); broadcastPresence(me.username); }
  });
}

// ---------- Máy chủ ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const headers = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      return fs.createReadStream(INDEX).pipe(res);
    }
    if (!url.pathname.startsWith('/api/')) return send(res, 404, { error: 'Không tìm thấy' });
    const open = ['POST /api/register', 'POST /api/login'].includes(req.method + ' ' + url.pathname);
    const me = open ? null : authed(req, url);
    if (!open && !me) return send(res, 401, { error: 'Cần đăng nhập' });
    if (req.method === 'GET' && url.pathname === '/api/stream') return stream(req, res, me);
    const route = routes[req.method + ' ' + url.pathname];
    if (!route) return send(res, 404, { error: 'Không tìm thấy' });
    await route(req, res, url, me);
  } catch (e) {
    if (!res.headersSent) send(res, e.status || 500, { error: e.status ? e.message : 'Lỗi máy chủ' });
    if (!e.status) console.error(e);
  }
});
if (require.main === module) {
  server.listen(PORT, () => console.log(`Nhắn Nhanh chạy tại http://localhost:${PORT}`));
}
module.exports = server;
