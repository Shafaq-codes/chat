const socket = io();
const $ = (id) => document.getElementById(id);
let TTL = 24 * 60 * 60 * 1000;   // the server tells us the real value when we join
const RANK = { sent: 0, delivered: 1, seen: 2 };
const convos = Object.create(null);      // username -> { msgs, unread, online, typing }
let me = null, token = null, current = null, editing = null, blocked = new Set();

// ---- saved session (lets a refresh keep your username and chats)
function saved() { try { return JSON.parse(localStorage.getItem('gc_session')); } catch (e) { return null; } }
function save(v) { try { v ? localStorage.setItem('gc_session', JSON.stringify(v)) : localStorage.removeItem('gc_session'); } catch (e) {} }

// ---- join / rejoin
function join(name, tok, onFail, captcha) {
  socket.emit('join', { name, token: tok || undefined, rejoin: !!tok, captcha: captcha || undefined }, (res) => {
    if (!res.ok) return onFail(res.error);
    me = res.username; token = res.token || tok; TTL = res.ttl || TTL; blocked = new Set(res.blocked);
    save({ name: me, token });
    for (const k of Object.keys(convos)) delete convos[k];
    res.history.forEach((m) => addMsg(m.from === me ? m.to : m.from, m));
    res.online.forEach((n) => { convos[n].online = true; });
    $('meName').textContent = '@' + me;
    $('login').classList.add('hidden');
    $('app').classList.remove('hidden');
    renderList();
    if (current && convos[current]) { chatUI(); renderMsgs(); markSeen(); } else current = null;
  });
}
function getConvo(n) { return convos[n] || (convos[n] = { msgs: [], unread: 0, online: null, typing: false }); }
function addMsg(peer, m) {
  getConvo(peer).msgs.push({ id: m.id, mine: m.from === me, text: m.text, ts: m.ts, edited: m.edited, status: m.status });
}
$('loginForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const name = $('uname').value.trim().toLowerCase(), s = saved();
  const tok = s && s.name === name ? s.token : null;   // returning with a saved session needs no CAPTCHA
  if (!tok && siteKey && !captchaToken) { $('loginErr').textContent = 'Please complete the verification below first.'; return; }
  join(name, tok, (err) => { $('loginErr').textContent = err; resetCaptcha(); }, captchaToken);
});
socket.on('kicked', (d) => { save(null); if (d && d.reason) alert(d.reason); location.reload(); });
socket.on('connect', () => {
  if (me) join(me, token, () => { save(null); location.reload(); });
  else { const s = saved(); if (s) join(s.name, s.token, (err) => { save(null); $('loginErr').textContent = '@' + s.name + ': ' + err + ' Pick a new username to continue.'; }); }
});
$('leave').addEventListener('click', () => {
  if (!confirm('Leave and delete this account?\nYour chats will be removed and @' + me + ' can never be used again by anyone, including you.')) return;
  socket.emit('leave', null, () => { save(null); location.reload(); });
});

// ---- search
let timer;
$('q').addEventListener('input', () => {
  clearTimeout(timer);
  timer = setTimeout(() => socket.emit('search', $('q').value, (res) => renderResults($('q').value, res.results || [])), 200);
});
function renderResults(q, names) {
  const box = $('results'); box.innerHTML = '';
  if (!q.trim()) return;
  if (q.trim().length < 2) { box.innerHTML = '<p class="empty tight">Type at least 2 characters.</p>'; return; }
  if (!names.length) { box.innerHTML = '<p class="empty tight">No online user matches that.</p>'; return; }
  names.forEach((n) => { getConvo(n).online = true; box.appendChild(row(n, () => { open(n); $('q').value = ''; box.innerHTML = ''; })); });
}

// ---- conversation list
function row(name, onClick) {
  const b = document.createElement('button');
  b.className = 'row' + (name === current ? ' active' : '');
  const c = convos[name];
  const dot = document.createElement('span'); dot.className = 'dot' + (c && c.online ? '' : ' off');
  const n = document.createElement('span'); n.className = 'n'; n.textContent = '@' + name;
  b.append(dot, n);
  if (c && c.typing) { const t = document.createElement('span'); t.className = 't'; t.textContent = 'typing…'; b.appendChild(t); }
  if (c && c.unread) { const u = document.createElement('span'); u.className = 'badge'; u.textContent = c.unread; b.appendChild(u); }
  b.addEventListener('click', onClick);
  return b;
}
function renderList() {
  const list = $('list'); list.innerHTML = '';
  const names = Object.keys(convos);
  if (!names.length) { list.innerHTML = '<p class="empty">Search a username above to start a chat.</p>'; return; }
  names.forEach((n) => list.appendChild(row(n, () => open(n))));
}

// ---- chat view
function open(name) {
  const c = getConvo(name);
  current = name; c.unread = 0; cancelEdit();
  $('app').classList.add('chat');
  chatUI(); renderList(); renderMsgs(); markSeen();
  if (!blocked.has(name)) $('text').focus();
}
function chatUI() {
  const c = convos[current], isBlocked = blocked.has(current);
  $('title').textContent = '@' + current;
  const status = c.typing ? 'typing…' : isBlocked ? 'blocked' : c.online ? 'online' : c.online === false ? 'offline' : '';
  const subEl = $('sub');
  subEl.textContent = status;
  subEl.className = 'status-sub ' + (c.typing ? 'status-typing' : isBlocked ? 'status-blocked' : c.online ? 'status-online' : 'status-offline');
  const avatar = $('headAvatar');
  if (avatar) avatar.textContent = current ? current.charAt(0).toUpperCase() : '💬';
  $('blockBtn').classList.toggle('hidden', isBlocked);
  $('send').classList.toggle('hidden', isBlocked);
  $('blockedBar').classList.toggle('hidden', !isBlocked);
  $('blockedTxt').textContent = 'You blocked @' + current + '. They can’t reach you.';
}
$('back').addEventListener('click', () => { $('app').classList.remove('chat'); current = null; cancelEdit(); renderList(); });
$('blockBtn').addEventListener('click', () => {
  if (!current || !confirm('Block @' + current + '? You won’t get their messages.')) return;
  socket.emit('block', current, () => { blocked.add(current); chatUI(); });
});
$('unblockBtn').addEventListener('click', () => {
  socket.emit('unblock', current, () => { blocked.delete(current); chatUI(); $('text').focus(); });
});

function safeUrl(s) {
  try {
    const u = new URL(s);
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password) return null; // blocks user:pass@host tricks
    return u;
  } catch (e) { return null; }
}
function linkify(el, text) {
  text.split(/(https?:\/\/[^\s<>"]+)/g).forEach((part, i) => {
    const u = i % 2 ? safeUrl(part) : null;
    if (!u) { el.appendChild(document.createTextNode(part)); return; }
    const a = document.createElement('a');
    a.href = u.href; a.textContent = part; a.target = '_blank'; a.rel = 'noopener noreferrer nofollow';
    a.addEventListener('click', (e) => {
      const warn = u.hostname.includes('xn--') ? '\nWarning: this address uses look-alike characters.' : '';
      if (!confirm('Open ' + u.hostname + '?\nOnly continue if you trust this person and this link.' + warn)) e.preventDefault();
    });
    el.appendChild(a);
  });
}
function bubble(m) {
  const d = document.createElement('div');
  d.className = 'msg' + (m.mine ? ' mine' : '');
  const body = document.createElement('span');
  body.className = 'msg-body';
  linkify(body, m.text);
  d.appendChild(body);
  const meta = document.createElement('div');
  meta.className = 'meta';
  if (m.mine) {
    const ed = document.createElement('button'); ed.className = 'edit'; ed.type = 'button'; ed.textContent = 'Edit';
    ed.setAttribute('aria-label', 'Edit this message');
    ed.addEventListener('click', () => startEdit(m));
    meta.appendChild(ed);
  }
  if (m.edited) { const e = document.createElement('span'); e.textContent = 'edited'; meta.appendChild(e); }
  const t = document.createElement('span');
  t.textContent = new Date(m.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  meta.appendChild(t);
  if (m.mine) {
    const k = document.createElement('span');
    k.className = 'tick' + (m.status === 'seen' ? ' seen' : '');
    k.textContent = m.status === 'sent' ? '✓' : '✓✓';
    k.title = m.status === 'seen' ? 'Seen' : m.status === 'delivered' ? 'Delivered' : 'Sent';
    meta.appendChild(k);
  }
  d.appendChild(meta);
  return d;
}
function renderMsgs() {
  const box = $('msgs'); box.innerHTML = '';
  const c = convos[current];
  if (!c) return;
  if (!c.msgs.length) { const p = document.createElement('p'); p.className = 'placeholder'; p.textContent = 'Say hi to @' + current + '.'; box.appendChild(p); }
  c.msgs.forEach((m) => box.appendChild(m.sys ? sysLine(m.text) : bubble(m)));
  box.scrollTop = box.scrollHeight;
}
function sysLine(text) { const p = document.createElement('div'); p.className = 'sys'; p.textContent = text; return p; }
function findMsg(id) { for (const c of Object.values(convos)) { const m = c.msgs.find((x) => x.id === id); if (m) return m; } }

// ---- send / edit
function startEdit(m) { editing = m.id; $('text').value = m.text; $('editBar').classList.remove('hidden'); $('text').focus(); }
function cancelEdit() { editing = null; $('editBar').classList.add('hidden'); $('text').value = ''; }
$('cancelEdit').addEventListener('click', cancelEdit);

$('send').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('text').value.trim();
  if (!text || !current) return;
  const to = current;
  sendTyping(false);
  if (editing) {
    const id = editing;
    socket.emit('edit', { id, text }, (res) => {
      if (!res.ok) { getConvo(to).msgs.push({ sys: true, text: res.error }); }
      else { const m = findMsg(id); if (m) { m.text = text; m.edited = true; } }
      if (current === to) renderMsgs();
    });
    cancelEdit();
    return;
  }
  socket.emit('dm', { to, text }, (res) => {
    if (!res.ok) { getConvo(to).msgs.push({ sys: true, text: res.error }); }
    else addMsg(to, res.msg);
    if (current === to) renderMsgs();
  });
  $('text').value = '';
});

// ---- typing indicator
let lastTyping = 0, typingOff;
function sendTyping(on) {
  if (!current || blocked.has(current)) return;
  clearTimeout(typingOff);
  if (on) {
    if (Date.now() - lastTyping > 1500) { socket.emit('typing', { to: current, typing: true }); lastTyping = Date.now(); }
    typingOff = setTimeout(() => sendTyping(false), 2500);
  } else if (lastTyping) { socket.emit('typing', { to: current, typing: false }); lastTyping = 0; }
}
$('text').addEventListener('input', () => { if (!editing && $('text').value) sendTyping(true); else sendTyping(false); });

// ---- seen
function markSeen() {
  if (!current || document.visibilityState !== 'visible') return;
  const c = convos[current];
  if (c && c.msgs.some((m) => !m.mine && !m.sys && m.status !== 'seen')) {
    c.msgs.forEach((m) => { if (!m.mine) m.status = 'seen'; });
    socket.emit('seen', current);
  }
}
document.addEventListener('visibilitychange', markSeen);

// ---- live events
socket.on('dm', (m) => {
  addMsg(m.from, m);
  const c = convos[m.from]; c.online = true; c.typing = false;
  if (current === m.from) { renderMsgs(); chatUI(); markSeen(); }
  else c.unread++;
  renderList();
});
socket.on('status', ({ ids, status }) => {
  ids.forEach((id) => { const m = findMsg(id); if (m && RANK[status] > RANK[m.status]) m.status = status; });
  if (current) renderMsgs();
});
socket.on('edited', ({ id, text }) => {
  const m = findMsg(id); if (m) { m.text = text; m.edited = true; }
  if (current) renderMsgs();
});
const typingTimers = Object.create(null);
socket.on('typing', ({ from, typing }) => {
  const c = convos[from]; if (!c) return;
  c.typing = typing; clearTimeout(typingTimers[from]);
  if (typing) typingTimers[from] = setTimeout(() => { c.typing = false; renderList(); if (current === from) chatUI(); }, 4000);
  renderList(); if (current === from) chatUI();
});
socket.on('presence', ({ name, online }) => {
  const c = convos[name]; if (!c) return;
  c.online = online; if (!online) c.typing = false;
  renderList(); if (current === name) chatUI();
});

// ---- hide chats locally once they pass 24 hours
setInterval(() => {
  const cutoff = Date.now() - TTL; let changed = false;
  for (const c of Object.values(convos)) {
    const before = c.msgs.length;
    c.msgs = c.msgs.filter((m) => m.sys || m.ts > cutoff);
    if (c.msgs.length !== before) changed = true;
  }
  if (changed && current) { if (editing && !findMsg(editing)) cancelEdit(); renderMsgs(); }
}, 15000);

// ---- Cloudflare Turnstile CAPTCHA (only when the server has it switched on)
let siteKey = '', widgetId = null, captchaToken = '';
function resetCaptcha() { captchaToken = ''; if (widgetId !== null && window.turnstile) window.turnstile.reset(widgetId); }
function renderCaptcha() {
  if (widgetId !== null) return;
  if (!window.turnstile) { setTimeout(renderCaptcha, 250); return; }
  widgetId = window.turnstile.render('#captcha', {
    sitekey: siteKey, action: 'join',
    callback: (t) => { captchaToken = t; $('loginErr').textContent = ''; },
    'expired-callback': () => { captchaToken = ''; },
    'error-callback': () => { captchaToken = ''; $('loginErr').textContent = 'Verification could not load. Refresh the page and try again.'; },
  });
}
fetch('/config.json').then((r) => r.json()).then((c) => {
  siteKey = c.turnstileSiteKey || '';
  if (!siteKey) return;
  const s = document.createElement('script');
  s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'; s.async = true;
  document.head.appendChild(s); renderCaptcha();
}).catch(() => {});

// ---- random username (e.g. swift_tiger_42). Every word is 7 letters or fewer, so a name is never longer than 18 characters.
const ADJECTIVES = ['swift', 'calm', 'brave', 'bright', 'clever', 'cosmic', 'cool', 'eager', 'fancy', 'gentle', 'happy', 'jolly', 'keen', 'lucky', 'mighty',
  'noble', 'quick', 'quiet', 'rapid', 'shiny', 'silver', 'sunny', 'witty', 'zesty', 'amber', 'bold', 'crisp', 'daring', 'golden', 'lively', 'misty', 'polar',
  'royal', 'smart', 'snowy', 'stormy', 'tidy', 'vivid', 'wild', 'young'];
const NOUNS = ['tiger', 'falcon', 'panda', 'otter', 'eagle', 'comet', 'rocket', 'river', 'maple', 'cedar', 'ember', 'harbor', 'lotus', 'meteor', 'nebula', 'orbit',
  'pebble', 'raven', 'sparrow', 'summit', 'thunder', 'tulip', 'violet', 'willow', 'wizard', 'zephyr', 'badger', 'cobra', 'dolphin', 'fox', 'koala', 'lynx',
  'moose', 'owl', 'penguin', 'quokka', 'turtle', 'galaxy', 'canyon', 'forest'];
function rnd(n) { const a = new Uint32Array(1); crypto.getRandomValues(a); return a[0] % n; }
function randomName() { return ADJECTIVES[rnd(ADJECTIVES.length)] + '_' + NOUNS[rnd(NOUNS.length)] + '_' + (10 + rnd(90)); }
// ---- end random username
$('randomName').addEventListener('click', () => {
  $('uname').value = randomName(); $('loginErr').textContent = ''; $('uname').focus(); $('uname').select();
});
