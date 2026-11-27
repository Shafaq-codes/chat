const crypto = require('crypto');
const path = require('path');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { createStore } = require('./store');

// ---- configuration (set these as environment variables when you deploy)
const PORT = process.env.PORT || 3000;
const PROXY_HOPS = parseInt(process.env.TRUST_PROXY, 10) || (process.env.TRUST_PROXY ? 1 : 0);   // proxies in front of the server (1 on Render/Railway, 2 if Cloudflare's proxy is also in front)
const TRUST_PROXY = PROXY_HOPS > 0;            // set when behind Nginx / Render / Railway etc.
const FORCE_HTTPS = !!process.env.FORCE_HTTPS;            // redirect http -> https in production
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
const MAX_USERS = +process.env.MAX_USERS || 100000;
const MAX_ACCOUNTS_PER_IP = +process.env.MAX_ACCOUNTS_PER_IP || 300;   // new accounts per network per day
const MAX_SOCKETS_PER_IP = +process.env.MAX_SOCKETS_PER_IP || 500;      // open connections from one network
const MAX_JOINS_PER_IP = +process.env.MAX_JOINS_PER_IP || 200;          // login/sign-up attempts per network per minute
const MAX_MESSAGES = +process.env.MAX_MESSAGES || 100000;             // all stored chats together
const MAX_PER_USER = 1000;                                            // messages one user may send per 24 hours

// Chats live 24 hours (1440 minutes), then disappear for both people and from MongoDB. Accounts do not expire.
const TTL = (+process.env.MESSAGE_TTL_MINUTES || 1440) * 60 * 1000;
const store = createStore(process.env.MONGODB_URI, TTL);

// Cloudflare Turnstile CAPTCHA, checked whenever a NEW account is created (free: dash.cloudflare.com > Turnstile)
const TURNSTILE_SITE_KEY = process.env.TURNSTILE_SITE_KEY || '';
const TURNSTILE_SECRET = process.env.TURNSTILE_SECRET || '';
const TURNSTILE_VERIFY_URL = process.env.TURNSTILE_VERIFY_URL || 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
if (!!TURNSTILE_SITE_KEY !== !!TURNSTILE_SECRET) { console.error('Set both TURNSTILE_SITE_KEY and TURNSTILE_SECRET, or neither.'); process.exit(1); }
const CAPTCHA_ON = !!(TURNSTILE_SITE_KEY && TURNSTILE_SECRET);
const CF = CAPTCHA_ON ? ' https://challenges.cloudflare.com' : '';

const NAME = /^[a-z0-9][a-z0-9_]{1,18}[a-z0-9]$/;        // 3-20 chars, starts and ends with a letter/number
const RESERVED = new Set(['admin', 'administrator', 'root', 'system', 'support', 'moderator', 'staff', 'help',
  'official', 'security', 'guest', 'null', 'undefined', 'constructor', 'prototype', 'anonymous']);

// ---- app + security headers
const app = express();
app.disable('x-powered-by');
if (TRUST_PROXY) app.set('trust proxy', PROXY_HOPS);
app.use((req, res, next) => {
  if (FORCE_HTTPS && !req.secure) return res.redirect(301, 'https://' + req.headers.host + req.originalUrl);
  res.set({
    'Content-Security-Policy': "default-src 'self'; script-src 'self'" + CF + "; style-src 'self'; img-src 'self' data:; " +
      "connect-src 'self' ws: wss:" + CF + "; " + (CAPTCHA_ON ? "frame-src https://challenges.cloudflare.com; " : "") +
      "frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cache-Control': 'no-store',
  });
  if (req.secure) res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
});
app.use(express.static(path.join(__dirname, 'public'), { dotfiles: 'ignore', index: 'index.html' }));

app.get('/config.json', (req, res) => res.json({ turnstileSiteKey: CAPTCHA_ON ? TURNSTILE_SITE_KEY : '' }));   // the site key is public; the secret never leaves the server

const server = http.createServer(app);
const io = new Server(server, {
  maxHttpBufferSize: 10 * 1024, // 10 KB per event; a message is at most 1000 characters
  allowRequest: (req, cb) => {
    // block other websites from opening a chat connection from a visitor's browser
    const origin = req.headers.origin;
    if (!origin) return cb(null, true);
    let host = '';
    try { host = new URL(origin).host; } catch (e) { return cb(null, false); }
    cb(null, host === req.headers.host || ALLOWED_ORIGINS.includes(origin));
  },
});

// ---- state (live copy in memory; MongoDB keeps the saved copy when it is configured)
const users = new Map();   // name -> { tokenHash, socks:Set, blocked:Set, ip, talked:Set }
const msgs = new Map();    // id -> { id, from, to, text, ts, edited, status, hidden }
const inbox = new Map();   // name -> Set of message ids the user sent or received
const sentCount = new Map();
const ipSockets = new Map();
const retired = new Set(); // usernames that were left or abandoned: reserved forever, nobody can take them again
let seq = 0;

// ---- helpers
const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const clean = (v) => str(v, 64).trim().toLowerCase();
const hash = (t) => crypto.createHash('sha256').update(t).digest();
const tokenOk = (rec, t) => typeof t === 'string' && t.length >= 16 && t.length <= 128 && crypto.timingSafeEqual(hash(t), rec.tokenHash);
const isOnline = (u) => !!(u && u.socks.size);
const emitTo = (name, ev, data) => io.to('u:' + name).emit(ev, data);
const view = (m) => ({ id: m.id, from: m.from, to: m.to, text: m.text, ts: m.ts, edited: m.edited, status: m.status });
const alive = (m) => m.ts + TTL > Date.now();                       // a chat older than 24 hours is never shown, even before cleanup runs
const idsOf = (name) => inbox.get(name) || new Set();
const msgsOf = (name) => [...idsOf(name)].map((id) => msgs.get(id)).filter((m) => m && alive(m));
const visibleTo = (m, name) => m.from === name || (m.to === name && !m.hidden);
const bump = (map, k, d) => { const v = (map.get(k) || 0) + d; v > 0 ? map.set(k, v) : map.delete(k); return v; };
function indexMsg(m) {
  msgs.set(m.id, m); bump(sentCount, m.from, 1);
  for (const n of [m.from, m.to]) { if (!inbox.has(n)) inbox.set(n, new Set()); inbox.get(n).add(m.id); }
}
function addMsg(m) { indexMsg(m); store.saveMsg(m); }
const touch = (m) => store.saveMsg(m);
function delMsg(m) {
  store.deleteMsg(m.id); msgs.delete(m.id); bump(sentCount, m.from, -1);
  for (const n of [m.from, m.to]) inbox.get(n) && inbox.get(n).delete(m.id);
}
const persistUser = (name) => {
  const u = users.get(name);
  if (u) store.saveUser(name, { tokenHash: u.tokenHash.toString('hex'), blocked: [...u.blocked] });
};
function limiter(max, windowMs) {
  const hits = new Map();
  const fn = (key) => {
    const now = Date.now(), arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
    if (arr.length >= max) { hits.set(key, arr); return false; }
    arr.push(now); hits.set(key, arr); return true;
  };
  fn.sweep = () => { const now = Date.now(); for (const [k, a] of hits) if (!a.length || now - a[a.length - 1] > windowMs) hits.delete(k); };
  return fn;
}
const joinLimit = limiter(MAX_JOINS_PER_IP, 60000);                              // join attempts per IP per minute
const newAccountLimit = limiter(MAX_ACCOUNTS_PER_IP, 86400000);    // brand-new accounts per network per day
const searchLimit = limiter(10, 10000);                            // searches per user per 10 s
const msgLimit = limiter(20, 10000);                               // messages per user per 10 s
const newChatLimit = limiter(10, 600000);                          // brand-new conversations per user per 10 min
const getIp = (socket) => {
  if (TRUST_PROXY) {   // the proxy adds the real address at the END of X-Forwarded-For; anything before it can be faked by the visitor
    const parts = str(socket.handshake.headers['x-forwarded-for'], 400).split(',').map((s) => s.trim()).filter(Boolean);
    if (parts[parts.length - PROXY_HOPS]) return parts[parts.length - PROXY_HOPS];
  }
  return socket.handshake.address;
};

// tell only the people who actually chat with this user (never everyone) that they came online / went offline
function announce(name, online) {
  const rec = users.get(name);
  const peers = new Set(msgsOf(name).map((m) => (m.from === name ? m.to : m.from)));
  for (const p of peers) {
    const pr = users.get(p);
    if (rec && pr && !rec.blocked.has(p) && !pr.blocked.has(name)) emitTo(p, 'presence', { name, online });
  }
}

// asks Cloudflare whether this CAPTCHA answer is real. If Cloudflare can't be reached we say no (fail closed).
async function verifyCaptcha(token, ip) {
  if (!token) return false;
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 5000);
  try {
    const body = new URLSearchParams({ secret: TURNSTILE_SECRET, response: token });
    if (ip) body.set('remoteip', ip);
    const r = await fetch(TURNSTILE_VERIFY_URL, { method: 'POST', body, signal: ctl.signal });
    const d = await r.json();
    return d.success === true && (!d.action || d.action === 'join');
  } catch (e) { console.error('captcha check failed:', e.message); return false; }
  finally { clearTimeout(timer); }
}

io.on('connection', (socket) => {
  const ip = getIp(socket);
  if (bump(ipSockets, ip, 1) > MAX_SOCKETS_PER_IP) { bump(ipSockets, ip, -1); return socket.disconnect(true); }
  let me = null, joining = false, evCount = 0, evStart = Date.now();

  // generic flood guard: too many events of any kind from one connection
  socket.use((_, next) => {
    const now = Date.now();
    if (now - evStart > 10000) { evStart = now; evCount = 0; }
    if (++evCount > 200) return socket.disconnect(true);
    if (evCount > 60) return next(new Error('rate limited'));
    next();
  });

  // every handler gets a safe ack callback and can never crash the process
  const on = (ev, fn) => socket.on(ev, (...args) => {
    const cb = typeof args[args.length - 1] === 'function' ? args.pop() : () => {};
    const fail = (e) => { console.error('handler error:', ev, e.message); cb({ ok: false, error: 'Server error.' }); };
    try { const r = fn(args[0], cb); if (r && typeof r.catch === 'function') r.catch(fail); } catch (e) { fail(e); }
  });

  on('join', async (p, cb) => {
    if (me || joining) return cb({ ok: false, error: 'You already have a username.' });
    if (!joinLimit(ip)) return cb({ ok: false, error: 'Too many attempts. Wait a minute and try again.' });
    p = p && typeof p === 'object' ? p : {};
    const name = clean(p.name);
    if (!NAME.test(name)) return cb({ ok: false, error: 'Use 3–20 letters, numbers or underscores. Start and end with a letter or number.' });
    if (retired.has(name)) return cb({ ok: false, error: 'That username is taken. Try another.' });   // old usernames can never be reused
    let rec = users.get(name), issued = null;
    if (rec) {
      if (!tokenOk(rec, p.token)) return cb({ ok: false, error: p.rejoin ? 'Your session expired.' : 'That username is taken. Try another.' });
    } else {
      if (p.rejoin) return cb({ ok: false, error: 'Your session expired.' });
      if (RESERVED.has(name)) return cb({ ok: false, error: 'That username is reserved.' });
      if (users.size >= MAX_USERS) return cb({ ok: false, error: 'The server is full. Try again later.' });
      if (CAPTCHA_ON) {   // robots can't pass this, so they can't mass-register usernames
        joining = true;
        const human = await verifyCaptcha(str(p.captcha, 2048), ip);
        joining = false;
        if (!human) return cb({ ok: false, error: 'Verification failed. Please try again.' });
        if (me || retired.has(name) || users.has(name)) return cb({ ok: false, error: 'That username is taken. Try another.' });   // it may have been taken while we waited
      }
      if (!newAccountLimit(ip)) return cb({ ok: false, error: 'Too many new accounts from your network today. Try again tomorrow.' });
      issued = crypto.randomBytes(24).toString('hex');         // the server creates the secret, never the browser
      rec = { tokenHash: hash(issued), socks: new Set(), blocked: new Set(), ip, talked: new Set() };
      users.set(name, rec);
    }
    rec.socks.add(socket.id); socket.join('u:' + name); me = name; persistUser(name);

    // messages that arrived while this user was away are now delivered
    const done = new Map();
    for (const m of msgsOf(name)) {
      if (m.to === name && !m.hidden && m.status === 'sent') { m.status = 'delivered'; touch(m); (done.get(m.from) || done.set(m.from, []).get(m.from)).push(m.id); }
    }
    for (const [from, ids] of done) emitTo(from, 'status', { ids, status: 'delivered' });

    const history = msgsOf(name).filter((m) => visibleTo(m, name)).sort((a, b) => a.ts - b.ts).map(view);
    const peers = new Set(history.map((m) => (m.from === name ? m.to : m.from)));
    cb({ ok: true, username: name, token: issued, ttl: TTL, blocked: [...rec.blocked], history,
         online: [...peers].filter((x) => isOnline(users.get(x))) });
    if (rec.socks.size === 1) announce(name, true);
  });

  on('search', (q, cb) => {
    if (!me) return cb({ ok: false, results: [] });
    if (!searchLimit(me)) return cb({ ok: false, results: [], error: 'Searching too fast.' });
    const term = clean(q);
    if (term.length < 2) return cb({ ok: true, results: [] });   // stops one-letter scans of every username
    const mine = users.get(me);
    const results = [];
    for (const [n, u] of users) {
      if (n !== me && isOnline(u) && n.includes(term) && !u.blocked.has(me) && !mine.blocked.has(n)) results.push(n);
      if (results.length >= 10) break;
    }
    cb({ ok: true, results });
  });

  on('dm', (p, cb) => {
    if (!me) return cb({ ok: false, error: 'Pick a username first.' });
    p = p && typeof p === 'object' ? p : {};
    const to = clean(p.to), text = str(p.text, 1000).trim();
    const self = users.get(me), target = users.get(to);
    if (!text) return cb({ ok: false, error: 'Message is empty.' });
    if (!target || to === me) return cb({ ok: false, error: 'That user doesn’t exist or has left.' });
    if (self.blocked.has(to)) return cb({ ok: false, error: 'Unblock this user to send messages.' });
    if (!msgLimit(me)) return cb({ ok: false, error: 'Slow down a little.' });
    if (!self.talked.has(to)) {
      if (!newChatLimit(me)) return cb({ ok: false, error: 'You’re starting too many new chats. Wait a few minutes.' });
      if (self.talked.size < 200) self.talked.add(to);
    }
    if ((sentCount.get(me) || 0) >= MAX_PER_USER || msgs.size >= MAX_MESSAGES) return cb({ ok: false, error: 'Message limit reached. Older messages expire after 24 hours.' });
    const now = Date.now();
    // if the target blocked us, the message is kept for the sender only and never delivered
    const m = { id: now.toString(36) + (seq++).toString(36) + crypto.randomBytes(3).toString('hex'), from: me, to, text, ts: now,
                edited: false, status: 'sent', hidden: target.blocked.has(me) };
    addMsg(m);
    if (!m.hidden && isOnline(target)) { m.status = 'delivered'; touch(m); emitTo(to, 'dm', view(m)); }
    cb({ ok: true, msg: view(m) });
  });

  on('seen', (peer) => {
    if (!me) return;
    const from = clean(peer), ids = [];
    if (users.get(me).blocked.has(from)) return;                  // a blocked user never gets read receipts
    for (const m of msgsOf(me)) {
      if (m.from === from && m.to === me && !m.hidden && m.status !== 'seen') { m.status = 'seen'; touch(m); ids.push(m.id); }
    }
    if (ids.length) emitTo(from, 'status', { ids, status: 'seen' });
  });

  on('edit', (p, cb) => {
    if (!me) return cb({ ok: false, error: 'Pick a username first.' });
    p = p && typeof p === 'object' ? p : {};
    const m = msgs.get(str(p.id, 64)), text = str(p.text, 1000).trim();
    if (!m || m.from !== me || !alive(m)) return cb({ ok: false, error: 'That message has expired.' });
    if (!text) return cb({ ok: false, error: 'Message is empty.' });
    if (!msgLimit(me)) return cb({ ok: false, error: 'Slow down a little.' });
    m.text = text; m.edited = true; touch(m);                      // the old wording is not kept anywhere
    const target = users.get(m.to);
    if (!m.hidden && target && !target.blocked.has(me)) emitTo(m.to, 'edited', { id: m.id, text });  // blocked users can't edit into your chat
    cb({ ok: true });
  });

  on('typing', (p) => {
    if (!me || !p || typeof p !== 'object') return;
    const to = clean(p.to), target = users.get(to);
    if (target && !target.blocked.has(me) && !users.get(me).blocked.has(to)) emitTo(to, 'typing', { from: me, typing: !!p.typing });
  });

  on('block', (name, cb) => {
    const n = clean(name), self = users.get(me);
    if (!me || !users.has(n) || n === me || self.blocked.size >= 200) return cb({ ok: false });
    self.blocked.add(n); persistUser(me); cb({ ok: true });
  });
  on('unblock', (name, cb) => {
    if (!me) return cb({ ok: false });
    users.get(me).blocked.delete(clean(name)); persistUser(me); cb({ ok: true });
  });

  // leaving deletes the account and its chats, and the username is retired for good
  on('leave', (_, cb) => {
    if (!me) return cb({ ok: true });
    const name = me;
    announce(name, false);
    for (const m of msgsOf(name)) delMsg(m);
    inbox.delete(name); users.delete(name); store.deleteUser(name);
    retired.add(name); store.saveRetired(name);
    me = null; cb({ ok: true });   // answer first, then close this user's other tabs
    setTimeout(() => { io.in('u:' + name).emit('kicked'); io.in('u:' + name).disconnectSockets(true); }, 50);
  });

  socket.on('disconnect', () => {
    bump(ipSockets, ip, -1);
    const rec = me && users.get(me);
    if (rec) {
      rec.socks.delete(socket.id);
      if (!rec.socks.size) announce(me, false);
    }
  });
});

// every 30 s: delete chats older than 24 hours (accounts are never deleted here) and tidy rate-limit tables
setInterval(() => {
  const now = Date.now();
  for (const m of [...msgs.values()]) if (now - m.ts > TTL) delMsg(m);
  [joinLimit, newAccountLimit, searchLimit, msgLimit, newChatLimit].forEach((l) => l.sweep());
}, 30000).unref();

// last-resort safety net: log and keep running instead of dying on an unexpected error
process.on('uncaughtException', (e) => console.error('uncaught:', e.message));
process.on('unhandledRejection', (e) => console.error('unhandled:', e && e.message));

(async () => {
  try {
    await store.init();
    const data = await store.loadAll(), now = Date.now();
    for (const u of data.users) {
      users.set(u.id, { tokenHash: Buffer.from(u.tokenHash, 'hex'), socks: new Set(), blocked: new Set(u.blocked || []), ip: '', talked: new Set() });
    }
    for (const m of data.msgs) if (m.ts + TTL > now) indexMsg({ id: m.id, from: m.from, to: m.to, text: m.text, ts: m.ts, edited: !!m.edited, status: m.status, hidden: !!m.hidden });
    for (const n of data.retired) retired.add(n);
    server.listen(PORT, () => {
      console.log('Chat running on http://localhost:' + PORT + ' | storage: ' + store.kind + ' | captcha: ' + (CAPTCHA_ON ? 'on' : 'OFF'));
      if (!CAPTCHA_ON) console.warn('WARNING: CAPTCHA is off. Set TURNSTILE_SITE_KEY and TURNSTILE_SECRET before a public launch.');
    });
  } catch (e) { console.error('Startup failed:', e.message); process.exit(1); }
})();
