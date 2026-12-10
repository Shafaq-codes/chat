const crypto = require('crypto');
const path = require('path');
const express = require('express');
const http = require('http');
const https = require('https');
const { Server } = require('socket.io');
const { createStore } = require('./store');

// ---- configuration (set these as environment variables when you deploy)
const PORT = process.env.PORT || 3000;
const PROXY_HOPS = parseInt(process.env.TRUST_PROXY, 10) || (process.env.TRUST_PROXY ? 1 : 0);   // proxies in front of the server
const TRUST_PROXY = PROXY_HOPS > 0;
const FORCE_HTTPS = !!process.env.FORCE_HTTPS;
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
const MAX_USERS = +process.env.MAX_USERS || 100000;
const MAX_ACCOUNTS_PER_IP = +process.env.MAX_ACCOUNTS_PER_IP || 300;
const MAX_SOCKETS_PER_IP = +process.env.MAX_SOCKETS_PER_IP || 500;
const MAX_JOINS_PER_IP = +process.env.MAX_JOINS_PER_IP || 200;
const MAX_MESSAGES = +process.env.MAX_MESSAGES || 100000;
const MAX_PER_USER = 1000;

// Chats live 24 hours (1440 minutes), then disappear for both people and from MongoDB.
const TTL = (+process.env.MESSAGE_TTL_MINUTES || 1440) * 60 * 1000;
const store = createStore(process.env.MONGODB_URI, TTL);

// Admin Configuration (Hidden Console)
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'samad';
const ADMIN_TOKEN_SECRET = process.env.ADMIN_TOKEN_SECRET || crypto.randomBytes(32).toString('hex');

// CAPTCHA disabled
const CAPTCHA_ON = false;

// Cloudinary Media Sharing (Photos, Videos, Voice Notes, Files)
const CLOUDINARY_CLOUD_NAME = (process.env.CLOUDINARY_CLOUD_NAME || '').trim();
const CLOUDINARY_API_KEY = (process.env.CLOUDINARY_API_KEY || '').trim();
const CLOUDINARY_API_SECRET = (process.env.CLOUDINARY_API_SECRET || '').trim();
const MEDIA_ON = !!(CLOUDINARY_CLOUD_NAME && CLOUDINARY_API_KEY && CLOUDINARY_API_SECRET);

// AI Chat Assistant (Gemini or Groq)
const AI_ID = 'ai';
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();
const GROQ_API_KEY = (process.env.GROQ_API_KEY || '').trim();

const NAME = /^[a-z0-9][a-z0-9_]{1,18}[a-z0-9]$/;
const RESERVED = new Set(['ai', 'quickchat_ai', 'admin', 'administrator', 'root', 'system', 'support', 'moderator', 'staff', 'help',
  'official', 'security', 'guest', 'null', 'undefined', 'constructor', 'prototype', 'anonymous']);

// ---- app + security headers
const app = express();
app.disable('x-powered-by');
app.use(express.json()); // for admin API requests

if (TRUST_PROXY) app.set('trust proxy', PROXY_HOPS);
app.use((req, res, next) => {
  if (FORCE_HTTPS && !req.secure) return res.redirect(301, 'https://' + req.headers.host + req.originalUrl);
  res.set({
    'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob: https://res.cloudinary.com; media-src 'self' blob: https://res.cloudinary.com; " +
      "connect-src 'self' ws: wss: https://api.cloudinary.com; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(self), geolocation=()',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cache-Control': 'no-store',
  });
  if (req.secure) res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
});

// Admin Authentication Middleware
function requireAdmin(req, res, next) {
  const token = req.headers['x-admin-token'];
  if (!token) return res.status(401).json({ ok: false, error: 'Unauthorized: Secret Key required.' });
  const [b64, sig] = token.split('.');
  if (!b64 || !sig) return res.status(401).json({ ok: false, error: 'Malformed admin token.' });
  const expectedSig = crypto.createHmac('sha256', ADMIN_TOKEN_SECRET).update(b64).digest('hex');
  if (sig !== expectedSig) return res.status(401).json({ ok: false, error: 'Invalid admin token.' });
  try {
    const payload = JSON.parse(Buffer.from(b64, 'base64').toString());
    if (Date.now() > payload.exp) return res.status(401).json({ ok: false, error: 'Session expired. Please re-login.' });
    req.admin = payload;
    next();
  } catch (e) {
    return res.status(401).json({ ok: false, error: 'Invalid token payload.' });
  }
}

// Admin APIs (Hidden)
app.post('/api/admin/login', async (req, res) => {
  const { password } = req.body || {};
  const ip = req.ip || req.connection.remoteAddress || 'unknown';
  if (password === ADMIN_PASSWORD) {
    const payload = { admin: true, exp: Date.now() + 12 * 60 * 60 * 1000 }; // 12 hours
    const b64 = Buffer.from(JSON.stringify(payload)).toString('base64');
    const sig = crypto.createHmac('sha256', ADMIN_TOKEN_SECRET).update(b64).digest('hex');
    const token = `${b64}.${sig}`;
    await store.saveAdminLog({ type: 'ADMIN_LOGIN', detail: 'Successful admin login to console', ip, status: 'success' });
    return res.json({ ok: true, token });
  } else {
    await store.saveAdminLog({ type: 'ADMIN_LOGIN_FAILED', detail: 'Failed admin login attempt', ip, status: 'failed' });
    return res.status(401).json({ ok: false, error: 'Invalid administrator key.' });
  }
});

app.get('/api/admin/overview', requireAdmin, async (req, res) => {
  const logs = await store.getAdminLogs(100);
  const usersList = [];
  for (const [name, u] of users) {
    usersList.push({
      name,
      online: u.socks.size > 0,
      sockets: u.socks.size,
      blockedCount: u.blocked.size,
      talkedCount: u.talked.size,
      sentCount: sentCount.get(name) || 0
    });
  }

  const msgsList = [...msgs.values()].filter(alive).sort((a, b) => b.ts - a.ts).slice(0, 100).map((m) => ({
    id: m.id, from: m.from, to: m.to, text: m.text, ts: m.ts, status: m.status
  }));

  const now = Date.now();
  const msgsToday = msgsList.filter((m) => now - m.ts < 24 * 60 * 60 * 1000).length;
  const msgsLastHour = msgsList.filter((m) => now - m.ts < 60 * 60 * 1000).length;

  res.json({
    ok: true,
    stats: {
      totalUsers: users.size,
      onlineUsers: usersList.filter((u) => u.online).length,
      totalMessages: msgs.size,
      messagesToday: msgsToday,
      messagesLastHour: msgsLastHour,
      retiredCount: retired.size,
      storageKind: store.kind,
      captchaOn: CAPTCHA_ON,
      uptime: Math.floor(process.uptime()),
      memoryMB: Math.round(process.memoryUsage().rss / (1024 * 1024))
    },
    users: usersList,
    messages: msgsList,
    retired: [...retired],
    logs
  });
});

app.post('/api/admin/kick', requireAdmin, async (req, res) => {
  const { username } = req.body || {};
  const name = clean(username);
  const u = users.get(name);
  if (u) {
    for (const sId of u.socks) {
      const s = io.sockets.sockets.get(sId);
      if (s) s.disconnect(true);
    }
    u.socks.clear();
    await store.saveAdminLog({ type: 'KICK_USER', detail: `User @${name} was kicked from server by admin`, ip: req.ip });
    return res.json({ ok: true });
  }
  res.status(404).json({ ok: false, error: 'User not online or found.' });
});

app.post('/api/admin/retire', requireAdmin, async (req, res) => {
  const { username } = req.body || {};
  const name = clean(username);
  if (!name) return res.status(400).json({ ok: false, error: 'Username required.' });
  const u = users.get(name);
  if (u) {
    for (const sId of u.socks) {
      const s = io.sockets.sockets.get(sId);
      if (s) {
        s.emit('kicked', { reason: 'Your username has been permanently retired by administrator.' });
        s.disconnect(true);
      }
    }
    inbox.delete(name);
    users.delete(name);
    await store.deleteUser(name);
  }
  retired.add(name);
  await store.saveRetired(name);
  await store.saveAdminLog({ type: 'BAN_USER', detail: `Username @${name} permanently retired/banned by admin`, ip: req.ip });
  res.json({ ok: true });
});

app.post('/api/admin/free-user', requireAdmin, async (req, res) => {
  const { username } = req.body || {};
  const name = clean(username);
  if (!name) return res.status(400).json({ ok: false, error: 'Username required.' });
  const u = users.get(name);
  if (u) {
    for (const sId of u.socks) {
      const s = io.sockets.sockets.get(sId);
      if (s) {
        s.emit('kicked', { reason: 'Your session has been reset by administrator.' });
        s.disconnect(true);
      }
    }
    inbox.delete(name);
    users.delete(name);
  }
  retired.delete(name);
  await store.deleteUser(name);
  await store.deleteRetired(name);
  await store.saveAdminLog({ type: 'FREE_USER', detail: `Username @${name} released and session cleared`, ip: req.ip });
  res.json({ ok: true });
});

app.post('/api/admin/free-user', requireAdmin, async (req, res) => {
  const { username } = req.body || {};
  const name = clean(username);
  if (!name) return res.status(400).json({ ok: false, error: 'Username required.' });
  const u = users.get(name);
  if (u) {
    for (const sId of u.socks) {
      const s = io.sockets.sockets.get(sId);
      if (s) {
        s.emit('kicked', { reason: 'Your session was reset by administrator. You are logged out.' });
        s.disconnect(true);
      }
    }
    inbox.delete(name);
    users.delete(name);
  }
  retired.delete(name);
  await store.deleteUser(name);
  if (store.deleteRetired) await store.deleteRetired(name);
  await store.saveAdminLog({ type: 'FREE_USER', detail: `Username @${name} was freed & logged out from devices by admin`, ip: req.ip });
  res.json({ ok: true });
});

app.post('/api/admin/delete-msg', requireAdmin, async (req, res) => {
  const { id } = req.body || {};
  const m = msgs.get(id);
  if (m) {
    delMsg(m);
    await store.saveAdminLog({ type: 'DELETE_MSG', detail: `Message ${id} deleted by admin`, ip: req.ip });
    return res.json({ ok: true });
  }
  res.status(404).json({ ok: false, error: 'Message not found.' });
});

app.post('/api/admin/reset-all', requireAdmin, async (req, res) => {
  for (const [name, u] of users) {
    for (const sId of u.socks) {
      const s = io.sockets.sockets.get(sId);
      if (s) {
        s.emit('kicked', { reason: 'System has been reset by administrator. Please pick a new username.' });
        s.disconnect(true);
      }
    }
  }
  users.clear();
  msgs.clear();
  inbox.clear();
  sentCount.clear();
  retired.clear();
  await store.saveAdminLog({ type: 'SYSTEM_RESET_ALL', detail: 'All sessions, users, and messages wiped by admin', ip: req.ip });
  res.json({ ok: true, message: 'All in-memory state cleared and all sockets disconnected.' });
});

app.use(express.static(path.join(__dirname, 'public'), { dotfiles: 'ignore', index: 'index.html' }));

// Health check and ping endpoints (for keep-alive and monitoring)
app.get('/health', (req, res) => res.status(200).send('OK'));
app.get('/ping', (req, res) => res.status(200).send('pong'));

app.get('/config.json', (req, res) => res.json({ recaptchaSiteKey: '', mediaEnabled: MEDIA_ON }));

app.post('/api/upload-sign', (req, res) => {
  if (!MEDIA_ON) return res.status(503).json({ ok: false, error: 'Media sharing is not configured on the server yet.' });
  const { name, token } = req.body || {};
  const cleanName = clean(name);
  const rec = users.get(cleanName);
  if (!rec || !tokenOk(rec, token)) return res.status(401).json({ ok: false, error: 'Invalid session.' });
  if (!msgLimit(cleanName)) return res.status(429).json({ ok: false, error: 'Slow down a little.' });
  const timestamp = Math.floor(Date.now() / 1000);
  const folder = 'quickchat';
  const toSign = `folder=${folder}&timestamp=${timestamp}${CLOUDINARY_API_SECRET}`;
  const signature = crypto.createHash('sha1').update(toSign).digest('hex');
  res.json({ ok: true, cloudName: CLOUDINARY_CLOUD_NAME, apiKey: CLOUDINARY_API_KEY, timestamp, signature, folder });
});

const server = http.createServer(app);
const io = new Server(server, {
  maxHttpBufferSize: 10 * 1024,
  allowRequest: (req, cb) => {
    const origin = req.headers.origin;
    if (!origin) return cb(null, true);
    let host = '';
    try { host = new URL(origin).host; } catch (e) { return cb(null, false); }
    const fwdHost = req.headers['x-forwarded-host'];
    const ok = host === req.headers.host || (fwdHost && host === fwdHost) || ALLOWED_ORIGINS.includes(origin) || origin.endsWith('shafaq.me') || origin.endsWith('.onrender.com');
    cb(null, ok);
  },
});

// ---- state (live copy in memory; MongoDB keeps the saved copy when it is configured)
const users = new Map();
const msgs = new Map();
const inbox = new Map();
const sentCount = new Map();
const ipSockets = new Map();
const retired = new Set();
let seq = 0;

// ---- helpers
const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const clean = (v) => str(v, 64).trim().toLowerCase();
const hash = (t) => crypto.createHash('sha256').update(t).digest();
const tokenOk = (rec, t) => typeof t === 'string' && t.length >= 16 && t.length <= 128 && crypto.timingSafeEqual(hash(t), rec.tokenHash);
const isOnline = (u) => !!(u && u.socks.size);
const emitTo = (name, ev, data) => io.to('u:' + name).emit(ev, data);
const view = (m) => ({ id: m.id, from: m.from, to: m.to, text: m.text, media: m.media || undefined, ts: m.ts, edited: m.edited, status: m.status });
const alive = (m) => m.ts + TTL > Date.now();
const idsOf = (name) => inbox.get(name) || new Set();
const msgsOf = (name) => [...idsOf(name)].map((id) => msgs.get(id)).filter((m) => m && alive(m));
const visibleTo = (m, name) => !(m.deletedFor && m.deletedFor.has(name)) && (m.from === name || (m.to === name && !m.hidden));
const bump = (map, k, d) => { const v = (map.get(k) || 0) + d; v > 0 ? map.set(k, v) : map.delete(k); return v; };

function indexMsg(m) {
  msgs.set(m.id, m); bump(sentCount, m.from, 1);
  for (const n of [m.from, m.to]) { if (!inbox.has(n)) inbox.set(n, new Set()); inbox.get(n).add(m.id); }
}
function addMsg(m) { indexMsg(m); store.saveMsg(m); }
const touch = (m) => store.saveMsg(m);

function deleteCloudinaryAsset(media) {
  if (!MEDIA_ON || !media || !media.publicId) return;
  const rType = ['image', 'video', 'raw'].includes(media.resourceType) ? media.resourceType : 'image';
  const timestamp = Math.floor(Date.now() / 1000);
  const sig = crypto.createHash('sha1').update(`public_id=${media.publicId}&timestamp=${timestamp}${CLOUDINARY_API_SECRET}`).digest('hex');
  const body = new URLSearchParams({ public_id: media.publicId, api_key: CLOUDINARY_API_KEY, timestamp: String(timestamp), signature: sig });
  fetch(`https://api.cloudinary.com/v1_1/${CLOUDINARY_CLOUD_NAME}/${rType}/destroy`, { method: 'POST', body }).catch(() => {});
}

function delMsg(m) {
  if (m.media) deleteCloudinaryAsset(m.media);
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
const joinLimit = limiter(MAX_JOINS_PER_IP, 60000);
const newAccountLimit = limiter(MAX_ACCOUNTS_PER_IP, 86400000);
const searchLimit = limiter(10, 10000);
const msgLimit = limiter(20, 10000);
const newChatLimit = limiter(10, 600000);

const getIp = (socket) => {
  if (TRUST_PROXY) {
    const parts = str(socket.handshake.headers['x-forwarded-for'], 400).split(',').map((s) => s.trim()).filter(Boolean);
    if (parts[parts.length - PROXY_HOPS]) return parts[parts.length - PROXY_HOPS];
  }
  return socket.handshake.address;
};

async function fetchMediaInlinePart(media) {
  if (!media || !media.url || !media.url.startsWith('https://res.cloudinary.com/')) return null;
  if (media.size && media.size > 10 * 1024 * 1024) return null;
  if (!['image', 'audio', 'video', 'file'].includes(media.type)) return null;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 8000);
  try {
    const res = await fetch(media.url, { signal: ctl.signal });
    if (!res.ok) return null;
    const ct = (res.headers.get('content-type') || '').split(';')[0].trim();
    const supported = ct.startsWith('image/') || ct.startsWith('audio/') || ct.startsWith('video/') || ct === 'application/pdf' || ct.startsWith('text/');
    if (!supported) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 10 * 1024 * 1024) return null;
    return { inlineData: { mimeType: ct, data: buf.toString('base64') } };
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function cleanAIReplyText(text) {
  return String(text || '')
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/__(.*?)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\$([^$\n]+)\$/g, '$1')
    .replace(/\\times/g, '×')
    .replace(/\\div/g, '÷')
    .replace(/\\approx/g, '≈')
    .replace(/\\neq/g, '≠')
    .replace(/\\leq/g, '≤')
    .replace(/\\geq/g, '≥')
    .trim()
    .slice(0, 1950);
}

async function generateAIReply(userName, userText, media) {
  const history = msgsOf(userName)
    .filter((m) => (m.from === AI_ID || m.to === AI_ID) && visibleTo(m, userName) && (m.text || m.media))
    .sort((a, b) => a.ts - b.ts)
    .slice(-10);

  const systemPrompt = 'You are Chat AI, a friendly, concise, and helpful AI assistant pinned at the top of the chat app. You can see images, listen to voice notes, and read PDFs sent by the user. Reply clearly in the user\'s language (English, Hindi, or Hinglish if they use Hinglish). IMPORTANT: Write in clean plain text only — do NOT use Markdown formatting (no **, *, ##, or backticks) and do NOT use LaTeX (no $...$ or \\times). Use clean Unicode symbols like ×, ÷, •, and neat line breaks.';
  const promptText = userText || (media ? `Please check this ${media.type} (${media.name || 'attachment'}).` : 'Hi');

  if (GEMINI_API_KEY) {
    try {
      const contents = [];
      for (let i = 0; i < history.length; i++) {
        const m = history[i];
        const parts = [];
        // Attach inline media for recent user messages (last 3 messages) so follow-ups like "solve this" work
        if (m.media && i >= history.length - 3) {
          const inlinePart = await fetchMediaInlinePart(m.media);
          if (inlinePart) parts.push(inlinePart);
        }
        if (m.text) parts.push({ text: m.text });
        else if (m.media && !parts.length) parts.push({ text: `[Sent a ${m.media.type}: ${m.media.name || 'file'}]` });
        else if (m.media) parts.push({ text: `Please analyze this ${m.media.type}.` });
        if (parts.length) contents.push({ role: m.from === AI_ID ? 'model' : 'user', parts });
      }
      if (!history.length || (history[history.length - 1].from === AI_ID)) {
        const parts = [];
        if (media) {
          const inlinePart = await fetchMediaInlinePart(media);
          if (inlinePart) parts.push(inlinePart);
        }
        parts.push({ text: promptText });
        contents.push({ role: 'user', parts });
      }

      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents
        })
      });
      const d = await r.json();
      const reply = d?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (reply) return cleanAIReplyText(reply);
      console.error('Gemini error:', JSON.stringify(d));
    } catch (e) {
      console.error('Gemini exception:', e.message);
    }
  }

  if (GROQ_API_KEY) {
    try {
      const messages = [{ role: 'system', content: systemPrompt }];
      for (const m of history) {
        if (m.text) messages.push({ role: m.from === AI_ID ? 'assistant' : 'user', content: m.text });
      }
      if (!history.length || history[history.length - 1].text !== promptText) {
        messages.push({ role: 'user', content: promptText });
      }
      const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${GROQ_API_KEY}` },
        body: JSON.stringify({ model: 'llama-3.3-70b-versatile', messages, max_tokens: 700 })
      });
      const d = await r.json();
      const reply = d?.choices?.[0]?.message?.content;
      if (reply) return cleanAIReplyText(reply);
      console.error('Groq error:', JSON.stringify(d));
    } catch (e) {
      console.error('Groq exception:', e.message);
    }
  }

  return 'Hi! Main Chat AI hoon ✨ Abhi server par AI API key (`GEMINI_API_KEY` ya `GROQ_API_KEY`) set nahi hai — Render Environment mein key add karte hi main full power se reply karne lagunga!';
}

function announce(name, online) {
  const rec = users.get(name);
  const peers = new Set(msgsOf(name).map((m) => (m.from === name ? m.to : m.from)));
  for (const p of peers) {
    const pr = users.get(p);
    if (rec && pr && !rec.blocked.has(p) && !pr.blocked.has(name)) emitTo(p, 'presence', { name, online });
  }
}

async function verifyCaptcha(token, ip) {
  if (!token) return false;
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 6000);
  try {
    const body = new URLSearchParams({ secret: RECAPTCHA_SECRET, response: token });
    if (ip && !ip.startsWith('10.') && !ip.startsWith('192.168.') && !ip.startsWith('172.') && !ip.startsWith('127.') && ip !== '::1') {
      body.set('remoteip', ip);
    }
    const r = await fetch(RECAPTCHA_VERIFY_URL, { method: 'POST', body, signal: ctl.signal });
    const d = await r.json();
    if (!d.success) {
      console.error('Google reCAPTCHA verification error:', d);
      await store.saveAdminLog({
        type: 'CAPTCHA_FAILED',
        detail: `Google reCAPTCHA rejected: ${JSON.stringify(d['error-codes'] || d)}`,
        ip
      });
    }
    return d.success === true;
  } catch (e) {
    console.error('captcha check failed:', e.message);
    await store.saveAdminLog({
      type: 'CAPTCHA_ERROR',
      detail: `reCAPTCHA exception: ${e.message}`,
      ip
    });
    return false;
  } finally {
    clearTimeout(timer);
  }
}

io.on('connection', (socket) => {
  const ip = getIp(socket);
  if (bump(ipSockets, ip, 1) > MAX_SOCKETS_PER_IP) { bump(ipSockets, ip, -1); return socket.disconnect(true); }
  let me = null, joining = false, evCount = 0, evStart = Date.now();

  socket.use((_, next) => {
    const now = Date.now();
    if (now - evStart > 10000) { evStart = now; evCount = 0; }
    if (++evCount > 200) return socket.disconnect(true);
    if (evCount > 60) return next(new Error('rate limited'));
    next();
  });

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
    if (retired.has(name)) return cb({ ok: false, error: 'That username is taken. Try another.' });
    let rec = users.get(name), issued = null;
    if (rec) {
      if (!tokenOk(rec, p.token)) return cb({ ok: false, error: p.rejoin ? 'Your session expired.' : 'That username is taken. Try another.' });
      store.saveAdminLog({ type: 'USER_REJOIN', detail: `@${name} reconnected to session`, ip, user: name });
    } else {
      if (p.rejoin) return cb({ ok: false, error: 'Your session expired.' });
      if (RESERVED.has(name)) return cb({ ok: false, error: 'That username is reserved.' });
      if (users.size >= MAX_USERS) return cb({ ok: false, error: 'The server is full. Try again later.' });
      if (CAPTCHA_ON) {
        joining = true;
        const human = await verifyCaptcha(str(p.captcha, 8192), ip);
        joining = false;
        if (!human) return cb({ ok: false, error: 'Verification failed. Please try again.' });
        if (me || retired.has(name) || users.has(name)) return cb({ ok: false, error: 'That username is taken. Try another.' });
      }
      if (!newAccountLimit(ip)) return cb({ ok: false, error: 'Too many new accounts from your network today. Try again tomorrow.' });
      issued = crypto.randomBytes(24).toString('hex');
      rec = { tokenHash: hash(issued), socks: new Set(), blocked: new Set(), ip, talked: new Set() };
      users.set(name, rec);
      store.saveAdminLog({ type: 'NEW_USER', detail: `New guest created username: @${name}`, ip, user: name });
    }
    rec.socks.add(socket.id); socket.join('u:' + name); me = name; persistUser(name);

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
    const term = clean(q).replace(/^@+/, '');
    if (term.length < 2) return cb({ ok: true, results: [] });
    const mine = users.get(me);
    const results = [];
    for (const [n, u] of users) {
      if (n !== me && isOnline(u) && n.includes(term) && !u.blocked.has(me) && !mine.blocked.has(n)) results.push(n);
      if (results.length >= 10) break;
    }
    cb({ ok: true, results });
  });

function sanitizeMedia(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const url = str(raw.url, 500).trim();
  const prefix = CLOUDINARY_CLOUD_NAME ? `https://res.cloudinary.com/${CLOUDINARY_CLOUD_NAME}/` : 'https://res.cloudinary.com/';
  if (!url.startsWith(prefix)) return null;
  const type = ['image', 'video', 'audio', 'file'].includes(raw.type) ? raw.type : 'file';
  const resourceType = ['image', 'video', 'raw'].includes(raw.resourceType) ? raw.resourceType : 'auto';
  return {
    url,
    type,
    name: str(raw.name, 120).trim() || 'file',
    size: typeof raw.size === 'number' && raw.size > 0 ? Math.min(raw.size, 100 * 1024 * 1024) : 0,
    duration: typeof raw.duration === 'number' && raw.duration >= 0 ? Math.min(raw.duration, 3600) : undefined,
    publicId: str(raw.publicId, 200).trim() || undefined,
    resourceType,
  };
}

  on('dm', (p, cb) => {
    if (!me) return cb({ ok: false, error: 'Pick a username first.' });
    p = p && typeof p === 'object' ? p : {};
    const to = clean(p.to), text = str(p.text, 1000).trim();
    const media = p.media ? sanitizeMedia(p.media) : null;
    if (p.media && !media) return cb({ ok: false, error: 'Invalid media attachment.' });
    const self = users.get(me), target = users.get(to);
    if (to === AI_ID) {
      if (!text && !media) return cb({ ok: false, error: 'Message is empty.' });
      if (!msgLimit(me)) return cb({ ok: false, error: 'Slow down a little.' });
      if ((sentCount.get(me) || 0) >= MAX_PER_USER || msgs.size >= MAX_MESSAGES) return cb({ ok: false, error: 'Message limit reached. Older messages expire after 24 hours.' });
      const now = Date.now();
      const m = { id: now.toString(36) + (seq++).toString(36) + crypto.randomBytes(3).toString('hex'), from: me, to: AI_ID, text, media: media || undefined, ts: now,
                  edited: false, status: 'seen', hidden: false };
      addMsg(m);
      cb({ ok: true, msg: view(m) });

      const requester = me;
      emitTo(requester, 'typing', { from: AI_ID, typing: true });
      generateAIReply(requester, text, media).then((replyText) => {
        emitTo(requester, 'typing', { from: AI_ID, typing: false });
        if (!users.has(requester)) return;
        const rNow = Date.now();
        const aiMsg = { id: rNow.toString(36) + (seq++).toString(36) + crypto.randomBytes(3).toString('hex'), from: AI_ID, to: requester, text: replyText, ts: rNow,
                        edited: false, status: 'delivered', hidden: false };
        addMsg(aiMsg);
        emitTo(requester, 'dm', view(aiMsg));
      }).catch(() => {
        emitTo(requester, 'typing', { from: AI_ID, typing: false });
      });
      return;
    }

    if (!text && !media) return cb({ ok: false, error: 'Message is empty.' });
    if (!target || to === me) return cb({ ok: false, error: 'That user doesn’t exist or has left.' });
    if (self.blocked.has(to)) return cb({ ok: false, error: 'Unblock this user to send messages.' });
    if (!msgLimit(me)) return cb({ ok: false, error: 'Slow down a little.' });
    if (!self.talked.has(to)) {
      if (!newChatLimit(me)) return cb({ ok: false, error: 'You’re starting too many new chats. Wait a few minutes.' });
      if (self.talked.size < 200) self.talked.add(to);
    }
    if ((sentCount.get(me) || 0) >= MAX_PER_USER || msgs.size >= MAX_MESSAGES) return cb({ ok: false, error: 'Message limit reached. Older messages expire after 24 hours.' });
    const now = Date.now();
    const m = { id: now.toString(36) + (seq++).toString(36) + crypto.randomBytes(3).toString('hex'), from: me, to, text, media: media || undefined, ts: now,
                edited: false, status: 'sent', hidden: target.blocked.has(me) };
    addMsg(m);
    const logPreview = media ? `[${media.type}] ${text}`.trim() : text;
    store.saveAdminLog({ type: 'MESSAGE', detail: `@${me} → @${to}: ${logPreview.slice(0, 35)}`, from: me, to });

    if (!m.hidden && isOnline(target)) { m.status = 'delivered'; touch(m); emitTo(to, 'dm', view(m)); }
    cb({ ok: true, msg: view(m) });
  });

  on('seen', (peer) => {
    if (!me) return;
    const from = clean(peer), ids = [];
    if (users.get(me).blocked.has(from)) return;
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
    m.text = text; m.edited = true; touch(m);
    const target = users.get(m.to);
    if (!m.hidden && target && !target.blocked.has(me)) emitTo(m.to, 'edited', { id: m.id, text });
    cb({ ok: true });
  });

  on('unsend', (id, cb) => {
    if (!me) return cb({ ok: false, error: 'Pick a username first.' });
    const m = msgs.get(str(id, 64));
    if (!m || m.from !== me || !alive(m)) return cb({ ok: false, error: 'Message not found or expired.' });
    delMsg(m);
    const target = users.get(m.to);
    if (!m.hidden && target && !target.blocked.has(me)) emitTo(m.to, 'unsent', { id: m.id, from: me });
    emitTo(me, 'unsent', { id: m.id, from: me });
    cb({ ok: true });
  });

  on('delete_for_me', (p, cb) => {
    if (!me) return cb({ ok: false, error: 'Pick a username first.' });
    const ids = p && Array.isArray(p.ids) ? p.ids.slice(0, 1000) : [];
    const deletedIds = [];
    for (const rawId of ids) {
      const m = msgs.get(str(rawId, 64));
      if (!m || !alive(m)) continue;
      if (m.from !== me && m.to !== me) continue;
      if (!m.deletedFor) m.deletedFor = new Set();
      m.deletedFor.add(me);
      deletedIds.push(m.id);
      if (m.deletedFor.has(m.from) && m.deletedFor.has(m.to)) {
        delMsg(m);
      } else {
        touch(m);
      }
    }
    cb({ ok: true, deletedIds });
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

  on('leave', (_, cb) => {
    if (!me) return cb({ ok: true });
    const name = me;
    announce(name, false);
    for (const m of msgsOf(name)) delMsg(m);
    inbox.delete(name); users.delete(name); store.deleteUser(name);
    retired.add(name); store.saveRetired(name);
    store.saveAdminLog({ type: 'USER_RETIRED', detail: `@${name} left and username permanently retired`, user: name });
    me = null; cb({ ok: true });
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

setInterval(() => {
  const now = Date.now();
  for (const m of [...msgs.values()]) if (now - m.ts > TTL) delMsg(m);
  [joinLimit, newAccountLimit, searchLimit, msgLimit, newChatLimit].forEach((l) => l.sweep());
}, 30000).unref();

process.on('uncaughtException', (e) => console.error('uncaught:', e.message));
process.on('unhandledRejection', (e) => console.error('unhandled:', e && e.message));

(async () => {
  try {
    await store.init();
    const data = await store.loadAll(), now = Date.now();
    for (const u of data.users) {
      users.set(u.id, { tokenHash: Buffer.from(u.tokenHash, 'hex'), socks: new Set(), blocked: new Set(u.blocked || []), ip: '', talked: new Set() });
    }
    for (const m of data.msgs) if (m.ts + TTL > now) indexMsg({ id: m.id, from: m.from, to: m.to, text: m.text, media: m.media || undefined, ts: m.ts, edited: !!m.edited, status: m.status, hidden: !!m.hidden, deletedFor: new Set(Array.isArray(m.deletedFor) ? m.deletedFor : []) });
    for (const n of data.retired) retired.add(n);
    server.listen(PORT, () => {
      console.log('Chat running on http://localhost:' + PORT + ' | storage: ' + store.kind + ' | captcha: off');

      // Keep Render free tier awake by pinging external public URL every 10 minutes
      const PING_TARGET = process.env.PING_TARGET || process.env.RENDER_EXTERNAL_URL || (process.env.RENDER ? 'https://chat.shafaq.me' : null);
      if (PING_TARGET) {
        const client = PING_TARGET.startsWith('https') ? https : http;
        setInterval(() => {
          client.get(`${PING_TARGET}/health`, (r) => {
            r.resume();
          }).on('error', (err) => {
            // silent ignore
          });
        }, 10 * 60 * 1000).unref();
      }
    });
  } catch (e) { console.error('Startup failed:', e.message); process.exit(1); }
})();
