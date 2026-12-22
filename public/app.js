const socket = io();
const $ = (id) => document.getElementById(id);
let TTL = 24 * 60 * 60 * 1000;   // the server tells us the real value when we join
const RANK = { sent: 0, delivered: 1, seen: 2 };
const convos = Object.create(null);      // username -> { msgs, unread, online, typing }
let me = null, myDisplayName = '', token = null, current = null, editing = null, blocked = new Set();
let pinned = new Set(), removed = new Set();

// Keep chat header pinned when mobile keyboard opens
if (window.visualViewport) {
  const syncViewport = () => {
    document.documentElement.style.setProperty('--vvh', window.visualViewport.height + 'px');
    if (window.scrollY !== 0) window.scrollTo(0, 0);
    const box = $('msgs');
    if (box && current) box.scrollTop = box.scrollHeight;
  };
  window.visualViewport.addEventListener('resize', syncViewport);
  window.visualViewport.addEventListener('scroll', syncViewport);
  syncViewport();
}

// ---- direct profile link (/username)
let pendingTargetUser = null;
(() => {
  const seg = location.pathname.replace(/^\/+|\/+$/g, '').toLowerCase();
  if (/^[a-z0-9][a-z0-9_]{1,18}[a-z0-9]$/.test(seg)) {
    pendingTargetUser = seg;
    const banner = $('inviteBanner');
    if (banner) {
      banner.textContent = '💬 Pick a username to chat with @' + seg;
      banner.classList.remove('hidden');
    }
  }
})();

// ---- saved session (lets a refresh keep your username and chats)
function saved() { try { return JSON.parse(localStorage.getItem('gc_session')); } catch (e) { return null; } }
function save(v) { try { v ? localStorage.setItem('gc_session', JSON.stringify(v)) : localStorage.removeItem('gc_session'); } catch (e) {} }

function loadPinned() {
  try {
    const raw = localStorage.getItem('gc_pinned_' + (me || 'guest'));
    return raw ? JSON.parse(raw) : [];
  } catch (e) { return []; }
}
function savePinned() {
  try {
    localStorage.setItem('gc_pinned_' + (me || 'guest'), JSON.stringify([...pinned]));
  } catch (e) {}
}
function loadRemoved() {
  try {
    const raw = localStorage.getItem('gc_removed_' + (me || 'guest'));
    return raw ? JSON.parse(raw) : [];
  } catch (e) { return []; }
}
function saveRemoved() {
  try {
    localStorage.setItem('gc_removed_' + (me || 'guest'), JSON.stringify([...removed]));
  } catch (e) {}
}

// ---- custom modal and toast notifications
function showToast(msg, type = 'info') {
  let container = $('toastContainer');
  if (!container) {
    container = document.createElement('div');
    container.id = 'toastContainer';
    container.className = 'toast-container';
    document.body.appendChild(container);
  }
  const toast = document.createElement('div');
  toast.className = 'toast ' + type;
  toast.textContent = msg;
  container.appendChild(toast);
  requestAnimationFrame(() => toast.classList.add('show'));
  setTimeout(() => {
    toast.classList.remove('show');
    setTimeout(() => toast.remove(), 300);
  }, 2500);
}

function showConfirm({ title, message, confirmText = 'Confirm', cancelText = 'Cancel', type = 'danger', onConfirm }) {
  let overlay = $('modalOverlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'modalOverlay';
    overlay.className = 'modal-overlay';
    document.body.appendChild(overlay);
  }
  overlay.innerHTML = `
    <div class="modal-card" role="dialog" aria-modal="true">
      <div class="modal-icon-wrap ${type}">
        ${type === 'danger'
          ? '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M3 6h18m-2 0v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path><line x1="10" y1="11" x2="10" y2="17"></line><line x1="14" y1="11" x2="14" y2="17"></line></svg>'
          : '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>'
        }
      </div>
      <h3 class="modal-title">${title}</h3>
      <p class="modal-desc">${message}</p>
      <div class="modal-actions">
        <button class="modal-btn cancel" id="modalCancel">${cancelText}</button>
        <button class="modal-btn confirm-${type}" id="modalConfirm">${confirmText}</button>
      </div>
    </div>
  `;

  const close = () => {
    overlay.classList.remove('open');
    document.removeEventListener('keydown', handleKey);
  };
  const handleKey = (e) => {
    if (e.key === 'Escape') close();
  };

  overlay.querySelector('#modalCancel').onclick = close;
  overlay.onclick = (e) => {
    if (e.target === overlay) close();
  };
  overlay.querySelector('#modalConfirm').onclick = () => {
    close();
    if (onConfirm) onConfirm();
  };

  document.addEventListener('keydown', handleKey);
  requestAnimationFrame(() => overlay.classList.add('open'));
}

function togglePin(name) {
  if (pinned.has(name)) {
    pinned.delete(name);
    showToast('Unpinned @' + name);
  } else {
    if (pinned.size >= 3) {
      showToast('You can only pin up to 3 chats.', 'warning');
      return;
    }
    pinned.add(name);
    showToast('Pinned @' + name + ' to top', 'success');
  }
  savePinned();
  renderList();
}

function removeConvo(name) {
  showConfirm({
    title: 'Remove Conversation?',
    message: 'Remove @' + name + ' from your chats?',
    confirmText: 'Remove',
    cancelText: 'Cancel',
    type: 'danger',
    onConfirm: () => {
      removed.add(name);
      saveRemoved();
      if (pinned.has(name)) {
        pinned.delete(name);
        savePinned();
      }
      if (current === name) {
        current = null;
        $('app').classList.remove('chat');
        $('msgs').innerHTML = '<p class="placeholder">Pick a conversation or search for someone who’s online.</p>';
        $('title').textContent = 'Guest Chat';
        $('sub').textContent = '';
        $('send').classList.add('hidden');
        $('blockBtn').classList.add('hidden');
        $('blockedBar').classList.add('hidden');
      }
      renderList();
      showToast('Removed @' + name + ' from conversations');
    }
  });
}

// ---- session splash controller
function hideSplash() {
  document.documentElement.classList.remove('has-session');
  const splash = $('splash');
  if (splash) {
    splash.classList.add('fade-out');
    setTimeout(() => {
      splash.classList.add('hidden');
      splash.classList.remove('fade-out');
    }, 260);
  }
}

// Initial check: if no saved session and no invite link, dismiss splash immediately
if (!saved()) {
  hideSplash();
  if (pendingTargetUser) {
    showInviteUsernameModal(pendingTargetUser);
  }
} else {
  const s = saved();
  if (s && s.name) {
    if ($('uname')) $('uname').value = s.name;
    if ($('splashStatus')) $('splashStatus').textContent = 'Connecting as @' + s.name + '...';
  }
}

function displayOf(name) {
  const c = convos[name];
  return (c && c.displayName) ? c.displayName : ('@' + name);
}
function renderMeHeader() {
  if (!$('meName')) return;
  if (myDisplayName) {
    $('meName').textContent = myDisplayName;
    if ($('meSub')) $('meSub').innerHTML = '<span class="me-handle">@' + me + '</span><span class="me-hint">Others find you by this username.</span>';
  } else {
    $('meName').textContent = '@' + me;
    if ($('meSub')) $('meSub').textContent = 'Others find you by this username.';
  }
}

// ---- browser-only chat persistence (stays forever until Leave or clearing site data)
function chatStorageKey(name) { return 'gc_chats_' + (name || me || 'guest'); }
function loadChats(name) {
  try {
    const raw = localStorage.getItem(chatStorageKey(name));
    return raw ? JSON.parse(raw) : {};
  } catch (e) { return {}; }
}
function saveChats() {
  if (!me) return;
  try {
    const out = {};
    for (const [peer, c] of Object.entries(convos)) {
      out[peer] = {
        msgs: (c.msgs || []).filter((m) => !m.sys),
        unread: c.unread || 0,
        displayName: c.displayName || ''
      };
    }
    localStorage.setItem(chatStorageKey(me), JSON.stringify(out));
  } catch (e) {}
}
function clearUserStorage(name) {
  try {
    if (name) {
      localStorage.removeItem('gc_chats_' + name);
      localStorage.removeItem('gc_pinned_' + name);
      localStorage.removeItem('gc_removed_' + name);
    }
  } catch (e) {}
}

// ---- join / rejoin
function join(name, tok, onFail) {
  const localConvos = loadChats(name);
  const peers = Object.keys(localConvos);
  socket.emit('join', { name, token: tok || undefined, rejoin: !!tok, peers }, (res) => {
    if (!res.ok) {
      hideSplash();
      return onFail(res.error);
    }
    me = res.username; myDisplayName = res.displayName || ''; token = res.token || tok; blocked = new Set(res.blocked);
    pinned = new Set(loadPinned());
    removed = new Set(loadRemoved());
    save({ name: me, token });
    for (const k of Object.keys(convos)) delete convos[k];

    // Restore browser-saved chats
    for (const [peer, data] of Object.entries(localConvos)) {
      if (peer === 'ai') continue;
      convos[peer] = {
        msgs: Array.isArray(data.msgs) ? data.msgs : [],
        unread: data.unread || 0,
        displayName: data.displayName || '',
        online: false,
        typing: false
      };
    }

    // Apply any messages/edits/unsends/status updates queued while user was offline
    if (Array.isArray(res.pending)) {
      for (const item of res.pending) {
        if (item.event === 'dm' && item.data) {
          const m = item.data;
          if (removed.has(m.from)) { removed.delete(m.from); saveRemoved(); }
          addMsg(m.from, m);
          if (current !== m.from) getConvo(m.from).unread++;
        } else if (item.event === 'edited' && item.data) {
          const c = convos[item.data.from];
          const m = c && c.msgs.find((x) => x.id === item.data.id && !x.mine);
          if (m) { m.text = item.data.text; m.edited = true; }
        } else if (item.event === 'unsent' && item.data) {
          removeLocalMsg(item.data.id, true, item.data.from);
        } else if (item.event === 'status' && item.data) {
          (item.data.ids || []).forEach((id) => {
            const m = findMsg(id);
            if (m && RANK[item.data.status] > RANK[m.status]) m.status = item.data.status;
          });
        } else if (item.event === 'peer_renamed' && item.data) {
          applyPeerRename(item.data.oldName, item.data.newName, true);
        }
      }
    }

    res.online.forEach((n) => { getConvo(n).online = true; });
    if (res.peerNames) {
      for (const [p, dn] of Object.entries(res.peerNames)) {
        if (convos[p]) convos[p].displayName = dn;
      }
    }
    saveChats();
    renderMeHeader();
    hideSplash();
    document.documentElement.classList.remove('has-invite');
    $('login').classList.add('hidden');
    $('app').classList.remove('hidden', 'blurred');
    const inviteOverlay = $('inviteModalOverlay');
    if (inviteOverlay) inviteOverlay.remove();
    renderList();
    if (pendingTargetUser) {
      const target = pendingTargetUser;
      pendingTargetUser = null;
      try { history.replaceState(null, '', '/'); } catch (e) {}
      if (target === me) {
        showToast('This is your own profile link!');
      } else {
        socket.emit('lookup', target, (r) => {
          if (r && r.ok && !r.self) {
            getConvo(r.name).online = r.online;
            if (r.displayName !== undefined) getConvo(r.name).displayName = r.displayName || '';
            if (removed.has(r.name)) { removed.delete(r.name); saveRemoved(); }
            open(r.name);
          } else if (r && !r.ok) {
            showToast(r.error || 'User not found.', 'warning');
          }
        });
      }
    } else if (current && convos[current]) {
      chatUI(); renderMsgs(); markSeen();
    } else {
      current = null;
    }
  });
}

function showShareModal() {
  if (!me) return;
  const url = window.location.origin + '/' + me;
  let overlay = $('modalOverlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'modalOverlay';
    overlay.className = 'modal-overlay';
    document.body.appendChild(overlay);
  }
  overlay.innerHTML = `
    <div class="modal-card" role="dialog" aria-modal="true">
      <div class="modal-icon-wrap info">
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="18" cy="5" r="3"></circle>
          <circle cx="6" cy="12" r="3"></circle>
          <circle cx="18" cy="19" r="3"></circle>
          <line x1="8.59" y1="13.51" x2="15.42" y2="17.49"></line>
          <line x1="15.41" y1="6.51" x2="8.59" y2="10.49"></line>
        </svg>
      </div>
      <h3 class="modal-title">Share Your Chat Link</h3>
      <p class="modal-desc">Anyone who opens this link can message <b>@${me}</b> directly:</p>
      <div class="share-link-box">
        <input type="text" id="shareUrlInput" value="${url}" readonly>
      </div>
      <div class="modal-actions">
        <button class="modal-btn cancel" id="shareCloseBtn">Close</button>
        <button class="modal-btn confirm-info" id="shareCopyBtn">Copy Link</button>
      </div>
    </div>
  `;
  const close = () => { overlay.classList.remove('open'); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  overlay.querySelector('#shareCloseBtn').onclick = close;
  overlay.onclick = (e) => { if (e.target === overlay) close(); };
  overlay.querySelector('#shareCopyBtn').onclick = async () => {
    try {
      await navigator.clipboard.writeText(url);
    } catch (e) {
      const inp = overlay.querySelector('#shareUrlInput');
      inp.select();
      document.execCommand('copy');
    }
    showToast('Profile link copied!', 'success');
    close();
  };
  document.addEventListener('keydown', onKey);
  requestAnimationFrame(() => overlay.classList.add('open'));
}
if ($('shareBtn')) $('shareBtn').addEventListener('click', showShareModal);

function showRenameModal() {
  if (!me) return;
  let overlay = $('modalOverlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'modalOverlay';
    overlay.className = 'modal-overlay';
    document.body.appendChild(overlay);
  }
  overlay.innerHTML = `
    <div class="modal-card" role="dialog" aria-modal="true">
      <div class="modal-icon-wrap info">
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path>
          <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path>
        </svg>
      </div>
      <h3 class="modal-title">Change Username</h3>
      <p class="modal-desc">Pick a new username (3–20 letters, numbers, or underscores). Your chats stay intact, but once changed, your old username cannot be used again.</p>
      <div class="share-link-box">
        <input type="text" id="renameInput" value="${me}" maxlength="20" autocomplete="off" placeholder="new_username">
      </div>
      <p class="err" id="renameErr" style="margin: -8px 0 12px; min-height: 1.2em; font-size: 13px;"></p>
      <div class="modal-actions">
        <button class="modal-btn cancel" id="renameCancelBtn">Cancel</button>
        <button class="modal-btn confirm-info" id="renameSaveBtn">Save</button>
      </div>
    </div>
  `;
  const close = () => { overlay.classList.remove('open'); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => {
    if (e.key === 'Escape') close();
    if (e.key === 'Enter') saveBtn.click();
  };
  const inp = overlay.querySelector('#renameInput');
  const errEl = overlay.querySelector('#renameErr');
  const saveBtn = overlay.querySelector('#renameSaveBtn');
  overlay.querySelector('#renameCancelBtn').onclick = close;
  overlay.onclick = (e) => { if (e.target === overlay) close(); };
  saveBtn.onclick = () => {
    const newName = inp.value.trim().toLowerCase();
    if (!newName) { errEl.textContent = 'Please enter a username.'; inp.focus(); return; }
    if (newName === me) { close(); return; }
    saveBtn.disabled = true;
    socket.emit('rename', { newName }, (res) => {
      saveBtn.disabled = false;
      if (!res || !res.ok) {
        errEl.textContent = (res && res.error) || 'Could not change username.';
        return;
      }
      const oldName = me;
      me = res.username;
      clearUserStorage(oldName);
      save({ name: me, token });
      savePinned();
      saveRemoved();
      saveChats();
      $('meName').textContent = '';
      renderMeHeader();
      renderList();
      close();
      showToast('Username changed to @' + me, 'success');
    });
  };
  document.addEventListener('keydown', onKey);
  requestAnimationFrame(() => {
    overlay.classList.add('open');
    inp.focus();
    inp.select();
  });
}
if ($('renameBtn')) $('renameBtn').addEventListener('click', showRenameModal);

function showInviteUsernameModal(targetUser) {
  $('login').classList.add('hidden');
  $('app').classList.remove('hidden');
  $('app').classList.add('chat', 'blurred');
  $('meName').textContent = '@guest';
  $('title').textContent = '@' + targetUser;
  $('sub').textContent = 'Direct chat invite';
  $('blockBtn').classList.add('hidden');
  $('send').classList.remove('hidden');
  $('blockedBar').classList.add('hidden');
  $('msgs').innerHTML = '<p class="placeholder">Say hi to @' + targetUser + '.</p>';
  const list = $('list');
  if (list) list.innerHTML = '<div class="row active"><span class="dot"></span><span class="n">@' + targetUser + '</span></div>';

  let overlay = $('inviteModalOverlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'inviteModalOverlay';
    overlay.className = 'modal-overlay open';
    document.body.appendChild(overlay);
  }
  overlay.innerHTML = `
    <form class="modal-card invite-modal-card" id="inviteForm" autocomplete="off" role="dialog" aria-modal="true">
      <div class="modal-icon-wrap info" style="background: transparent; box-shadow: none; padding: 0;">
        <img src="/favicon.png" alt="Chat" style="width: 52px; height: 52px; border-radius: 14px; display: block;">
      </div>
      <h3 class="modal-title" style="margin-bottom: 18px;">Create a username to chat with @${targetUser}</h3>
      <div class="invite-field">
        <input id="inviteUname" type="text" placeholder="e.g. rahul_22" maxlength="20" aria-label="Username" autofocus>
        <button type="button" class="ghost" id="inviteRandomBtn" title="Suggest a random username">🎲 Random</button>
      </div>
      <p class="err" id="inviteErr" role="alert" style="margin: 0 0 12px; min-height: 1.2em; font-size: 13px;"></p>
      <button type="submit" class="invite-start-btn" id="inviteJoinBtn">Start chatting</button>
    </form>
  `;
  const inp = overlay.querySelector('#inviteUname');
  const errEl = overlay.querySelector('#inviteErr');
  const rndBtn = overlay.querySelector('#inviteRandomBtn');
  const form = overlay.querySelector('#inviteForm');

  fetch('/api/profile/' + encodeURIComponent(targetUser)).then((r) => r.json()).then((d) => {
    if (d && d.ok && d.displayName) {
      const label = d.displayName;
      const titleEl = overlay.querySelector('.modal-title');
      if (titleEl) titleEl.textContent = 'Create a username to chat with ' + label;
      $('title').textContent = label;
      $('msgs').innerHTML = '<p class="placeholder">Say hi to ' + label.replace(/[<>&]/g, '') + '.</p>';
      const listEl = $('list');
      if (listEl) {
        const nameSpan = listEl.querySelector('.n');
        if (nameSpan) nameSpan.textContent = label;
      }
    }
  }).catch(() => {});

  rndBtn.onclick = () => {
    inp.value = randomName();
    errEl.textContent = '';
    inp.focus();
    inp.select();
  };
  form.onsubmit = (e) => {
    e.preventDefault();
    const name = inp.value.trim().toLowerCase();
    if (!name) { errEl.textContent = 'Please enter a username.'; inp.focus(); return; }
    join(name, null, (err) => { errEl.textContent = err; });
  };
  requestAnimationFrame(() => inp.focus());
}
function getConvo(n) { return convos[n] || (convos[n] = { msgs: [], unread: 0, displayName: '', online: null, typing: false }); }
function addMsg(peer, m) {
  const list = getConvo(peer).msgs;
  if (list.some((x) => x.id === m.id)) return;
  list.push({ id: m.id, mine: m.from === me, text: m.text || '', media: m.media || null, forwarded: !!m.forwarded, ts: m.ts, edited: m.edited, status: m.status });
}
$('loginForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const name = $('uname').value.trim().toLowerCase(), s = saved();
  if (!name) { $('loginErr').textContent = 'Please enter a username.'; $('uname').focus(); return; }
  const tok = s && s.name === name ? s.token : null;
  join(name, tok, (err) => { $('loginErr').textContent = err; });
});
socket.on('kicked', (d) => {
  const s = saved();
  clearUserStorage(me || (s && s.name));
  save(null);
  document.documentElement.classList.remove('has-session');
  if (d && d.reason) alert(d.reason);
  location.reload();
});
socket.on('connect', () => {
  if (me) {
    join(me, token, () => {
      clearUserStorage(me);
      save(null);
      document.documentElement.classList.remove('has-session');
      location.reload();
    });
  } else {
    const s = saved();
    if (s) {
      if ($('splashStatus')) $('splashStatus').textContent = 'Connecting as @' + s.name + '...';
      join(s.name, s.token, (err) => {
        clearUserStorage(s.name);
        save(null);
        hideSplash();
        $('login').classList.remove('hidden');
        $('loginErr').textContent = '@' + s.name + ': ' + err + ' Pick a new username to continue.';
      });
    } else if (pendingTargetUser) {
      showInviteUsernameModal(pendingTargetUser);
    } else {
      hideSplash();
    }
  }
});
function triggerLogout() {
  showConfirm({
    title: 'Logout & Delete Account?',
    message: 'Your chats will be removed from this browser and @' + me + ' can never be used again by anyone, including you.',
    confirmText: 'Logout',
    cancelText: 'Stay',
    type: 'danger',
    onConfirm: () => {
      const oldMe = me;
      socket.emit('leave', null, () => {
        clearUserStorage(oldMe);
        save(null);
        document.documentElement.classList.remove('has-session');
        location.reload();
      });
    }
  });
}
if ($('leave')) $('leave').addEventListener('click', triggerLogout);

// ---- Settings dropdown menu
function closeSettingsMenu() {
  const m = $('settingsMenu'), b = $('settingsBtn');
  if (m) m.classList.add('hidden');
  if (b) b.setAttribute('aria-expanded', 'false');
}
if ($('settingsBtn')) {
  $('settingsBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    const m = $('settingsMenu');
    const isHidden = m.classList.contains('hidden');
    m.classList.toggle('hidden', !isHidden);
    $('settingsBtn').setAttribute('aria-expanded', String(isHidden));
  });
}
document.addEventListener('click', (e) => {
  const m = $('settingsMenu'), b = $('settingsBtn');
  if (m && !m.classList.contains('hidden') && !m.contains(e.target) && e.target !== b && !b.contains(e.target)) {
    closeSettingsMenu();
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeSettingsMenu();
});

if ($('menuDisplayName')) $('menuDisplayName').addEventListener('click', () => { closeSettingsMenu(); showDisplayNameModal(); });
if ($('menuEditName')) $('menuEditName').addEventListener('click', () => { closeSettingsMenu(); showRenameModal(); });

function showDisplayNameModal() {
  if (!me) return;
  let overlay = $('modalOverlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'modalOverlay';
    overlay.className = 'modal-overlay';
    document.body.appendChild(overlay);
  }
  overlay.innerHTML = `
    <div class="modal-card" role="dialog" aria-modal="true">
      <div class="modal-icon-wrap info">
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path><circle cx="12" cy="7" r="4"></circle></svg>
      </div>
      <h3 class="modal-title">Edit Name</h3>
      <p class="modal-desc">Set a display name (multiple people can share the same name). Leave blank to show @${me} instead.</p>
      <div class="share-link-box">
        <input type="text" id="displayNameInput" value="" maxlength="30" autocomplete="off" placeholder="e.g. Shafaq">
      </div>
      <div class="modal-actions">
        <button class="modal-btn cancel" id="dnCancelBtn">Cancel</button>
        <button class="modal-btn confirm-info" id="dnSaveBtn">Save</button>
      </div>
    </div>
  `;
  const inp = overlay.querySelector('#displayNameInput');
  inp.value = myDisplayName || '';
  const saveBtn = overlay.querySelector('#dnSaveBtn');
  const close = () => { overlay.classList.remove('open'); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => {
    if (e.key === 'Escape') close();
    if (e.key === 'Enter') saveBtn.click();
  };
  overlay.querySelector('#dnCancelBtn').onclick = close;
  overlay.onclick = (e) => { if (e.target === overlay) close(); };
  saveBtn.onclick = () => {
    const val = inp.value.trim().slice(0, 30);
    saveBtn.disabled = true;
    socket.emit('set_display_name', { displayName: val }, (res) => {
      saveBtn.disabled = false;
      if (!res || !res.ok) {
        showToast((res && res.error) || 'Could not update name.', 'warning');
        return;
      }
      myDisplayName = res.displayName || '';
      renderMeHeader();
      close();
      showToast(myDisplayName ? ('Name updated to ' + myDisplayName) : 'Display name cleared', 'success');
    });
  };
  document.addEventListener('keydown', onKey);
  requestAnimationFrame(() => {
    overlay.classList.add('open');
    inp.focus();
    inp.select();
  });
}
if ($('menuBlocked')) $('menuBlocked').addEventListener('click', () => { closeSettingsMenu(); showBlockedModal(); });
if ($('menuShare')) $('menuShare').addEventListener('click', () => { closeSettingsMenu(); showShareModal(); });
if ($('menuLogout')) $('menuLogout').addEventListener('click', () => { closeSettingsMenu(); triggerLogout(); });

function showBlockedModal() {
  let overlay = $('modalOverlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'modalOverlay';
    overlay.className = 'modal-overlay';
    document.body.appendChild(overlay);
  }

  function renderBlockedRows() {
    const listEl = overlay.querySelector('#blockedUsersList');
    if (!listEl) return;
    listEl.innerHTML = '';
    const usersArr = Array.from(blocked);
    if (!usersArr.length) {
      listEl.innerHTML = `
        <div class="empty-blocked">
          <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="#94a3b8" stroke-width="2" stroke-linecap="round" style="margin-bottom:8px;"><circle cx="12" cy="12" r="10"></circle><line x1="4.93" y1="4.93" x2="19.07" y2="19.07"></line></svg>
          <p>No blocked users.</p>
        </div>
      `;
      return;
    }
    usersArr.forEach((user) => {
      const row = document.createElement('div');
      row.className = 'blocked-user-row';
      row.innerHTML = `
        <div class="blocked-user-info">
          <span class="blocked-dot"></span>
          <span>@${user}</span>
        </div>
        <button class="unblock-action-btn" type="button">Unblock</button>
      `;
      row.querySelector('.unblock-action-btn').onclick = () => {
        socket.emit('unblock', user, () => {
          blocked.delete(user);
          if (current === user) {
            chatUI();
            if ($('text')) $('text').focus();
          }
          showToast('Unblocked @' + user, 'success');
          renderBlockedRows();
        });
      };
      listEl.appendChild(row);
    });
  }

  overlay.innerHTML = `
    <div class="modal-card" role="dialog" aria-modal="true">
      <div class="modal-icon-wrap primary">
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="12" cy="12" r="10"></circle><line x1="4.93" y1="4.93" x2="19.07" y2="19.07"></line></svg>
      </div>
      <h3 class="modal-title">Blocked Users</h3>
      <p class="modal-desc" style="margin-bottom:12px;">Users you have blocked cannot message you or see your online status.</p>
      <div class="blocked-list" id="blockedUsersList"></div>
      <div class="modal-actions">
        <button class="modal-btn confirm-primary" id="modalClose">Done</button>
      </div>
    </div>
  `;

  renderBlockedRows();

  const close = () => {
    overlay.classList.remove('open');
    document.removeEventListener('keydown', handleKey);
  };
  const handleKey = (e) => {
    if (e.key === 'Escape') close();
  };

  overlay.querySelector('#modalClose').onclick = close;
  overlay.onclick = (e) => {
    if (e.target === overlay) close();
  };

  document.addEventListener('keydown', handleKey);
  requestAnimationFrame(() => overlay.classList.add('open'));
}

if ($('blockedListBtn')) {
  if ($('blockedListBtn')) $('blockedListBtn').addEventListener('click', showBlockedModal);
}

// ---- search
let timer;
$('q').addEventListener('input', () => {
  clearTimeout(timer);
  timer = setTimeout(() => socket.emit('search', $('q').value, (res) => renderResults($('q').value, res.results || [])), 200);
});
function renderResults(q, items) {
  const box = $('results'); box.innerHTML = '';
  if (!q.trim()) return;
  if (q.trim().length < 2) { box.innerHTML = '<p class="empty tight">Type at least 2 characters.</p>'; return; }
  if (!items.length) { box.innerHTML = '<p class="empty tight">No user matches that.</p>'; return; }
  items.forEach((item) => {
    const n = typeof item === 'string' ? item : item.name;
    const isOn = typeof item === 'string' ? true : !!item.online;
    const dn = typeof item === 'string' ? '' : (item.displayName || '');
    getConvo(n).online = isOn;
    getConvo(n).displayName = dn;
    box.appendChild(row(n, () => {
      if (removed.has(n)) { removed.delete(n); saveRemoved(); }
      open(n); $('q').value = ''; box.innerHTML = '';
    }, true));
  });
}

// ---- conversation list
function row(name, onClick, isSearchResult = false) {
  const b = document.createElement('div');
  b.className = 'row' + (name === current ? ' active' : '') + (pinned.has(name) ? ' pinned' : '');
  b.setAttribute('role', 'button');
  b.setAttribute('tabindex', '0');

  const c = convos[name];
  const dot = document.createElement('span');
  dot.className = 'dot' + (c && c.online ? '' : ' off');

  const n = document.createElement('span');
  n.className = 'n';
  n.textContent = isSearchResult && c && c.displayName ? `${c.displayName} (@${name})` : displayOf(name);

  b.append(dot, n);

  if (pinned.has(name)) {
    const pinBadge = document.createElement('span');
    pinBadge.className = 'pin-badge';
    pinBadge.title = 'Pinned conversation';
    pinBadge.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><path d="M16 12V4H17V2H7V4H8V12L6 14V16H11V22L12 23L13 22V16H18V14L16 12Z"/></svg>';
    b.appendChild(pinBadge);
  }

  if (c && c.typing) {
    const t = document.createElement('span');
    t.className = 't';
    t.textContent = 'typing…';
    b.appendChild(t);
  }
  if (c && c.unread) {
    const u = document.createElement('span');
    u.className = 'badge';
    u.textContent = c.unread;
    b.appendChild(u);
  }

  if (!isSearchResult) {
    const actions = document.createElement('div');
    actions.className = 'row-actions';

    const pinBtn = document.createElement('button');
    pinBtn.className = 'row-btn pin-btn' + (pinned.has(name) ? ' active' : '');
    pinBtn.type = 'button';
    pinBtn.title = pinned.has(name) ? 'Unpin chat' : 'Pin chat (max 3)';
    pinBtn.setAttribute('aria-label', pinBtn.title);
    pinBtn.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><path d="M16 12V4H17V2H7V4H8V12L6 14V16H11V22L12 23L13 22V16H18V14L16 12Z"/></svg>';
    pinBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      togglePin(name);
    });

    const removeBtn = document.createElement('button');
    removeBtn.className = 'row-btn remove-btn';
    removeBtn.type = 'button';
    removeBtn.title = 'Remove from conversations';
    removeBtn.setAttribute('aria-label', 'Remove conversation');
    removeBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>';
    removeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      removeConvo(name);
    });

    actions.append(pinBtn, removeBtn);
    b.appendChild(actions);
  }

  b.addEventListener('click', onClick);
  b.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onClick();
    }
  });

  return b;
}

function renderList() {
  const list = $('list'); list.innerHTML = '';
  let names = Object.keys(convos).filter((n) => !removed.has(n));
  if (!names.length) {
    list.innerHTML = '<p class="empty">Search a username above to start a chat.</p>';
    return;
  }
  names.sort((a, b) => {
    const aPin = pinned.has(a);
    const bPin = pinned.has(b);
    if (aPin && !bPin) return -1;
    if (!aPin && bPin) return 1;
    const aMsgs = convos[a]?.msgs;
    const bMsgs = convos[b]?.msgs;
    const aLast = aMsgs && aMsgs.length ? aMsgs[aMsgs.length - 1].ts : 0;
    const bLast = bMsgs && bMsgs.length ? bMsgs[bMsgs.length - 1].ts : 0;
    return bLast - aLast;
  });
  names.forEach((n) => list.appendChild(row(n, () => open(n))));
}

// ---- chat view
function open(name) {
  if (removed.has(name)) {
    removed.delete(name);
    saveRemoved();
  }
  const c = getConvo(name);
  current = name; c.unread = 0; cancelEdit(); exitSelectMode(); clearPendingMedia();
  saveChats();
  $('app').classList.add('chat');
  chatUI(); renderList(); renderMsgs(); markSeen();
  if (!blocked.has(name)) $('text').focus();
}
function chatUI() {
  const c = convos[current], isBlocked = blocked.has(current);
  $('title').textContent = displayOf(current);
  $('sub').textContent = c.typing ? 'typing…' : isBlocked ? 'blocked' : c.online ? 'online' : c.online === false ? 'offline' : '';
  if ($('chatMenuWrap')) $('chatMenuWrap').classList.remove('hidden');
  if ($('chatMenuName')) $('chatMenuName').textContent = c.displayName || ('@' + current);
  if ($('chatMenuHandle')) $('chatMenuHandle').textContent = '@' + current;
  if ($('blockBtnLabel')) $('blockBtnLabel').textContent = isBlocked ? 'Unblock User' : 'Block User';
  $('send').classList.toggle('hidden', isBlocked);
  $('blockedBar').classList.toggle('hidden', !isBlocked);
  $('blockedTxt').textContent = 'You blocked ' + displayOf(current) + '. They can’t reach you.';
}
$('back').addEventListener('click', () => {
  $('app').classList.remove('chat');
  current = null;
  if ($('chatMenuWrap')) $('chatMenuWrap').classList.add('hidden');
  closeChatMenu();
  cancelEdit();
  exitSelectMode();
  clearPendingMedia();
  renderList();
});

function closeChatMenu() {
  const m = $('chatMenu'), b = $('chatMenuBtn');
  if (m) m.classList.add('hidden');
  if (b) b.setAttribute('aria-expanded', 'false');
}
if ($('chatMenuBtn')) {
  $('chatMenuBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    const m = $('chatMenu');
    const isHidden = m.classList.contains('hidden');
    m.classList.toggle('hidden', !isHidden);
    $('chatMenuBtn').setAttribute('aria-expanded', String(isHidden));
  });
}
document.addEventListener('click', (e) => {
  const m = $('chatMenu'), b = $('chatMenuBtn');
  if (m && !m.classList.contains('hidden') && !m.contains(e.target) && e.target !== b && !b.contains(e.target)) {
    closeChatMenu();
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeChatMenu();
});

if ($('chatCopyLinkBtn')) {
  $('chatCopyLinkBtn').addEventListener('click', async () => {
    closeChatMenu();
    if (!current) return;
    const url = window.location.origin + '/' + current;
    try { await navigator.clipboard.writeText(url); } catch (e) {}
    showToast('Copied ' + displayOf(current) + ' profile link!', 'success');
  });
}

$('blockBtn').addEventListener('click', () => {
  closeChatMenu();
  if (!current) return;
  if (blocked.has(current)) {
    socket.emit('unblock', current, () => {
      blocked.delete(current);
      chatUI();
      $('text').focus();
      showToast('Unblocked ' + displayOf(current));
    });
    return;
  }
  showConfirm({
    title: 'Block User?',
    message: 'Block ' + displayOf(current) + '? You won’t receive any messages from them.',
    confirmText: 'Block',
    cancelText: 'Cancel',
    type: 'danger',
    onConfirm: () => {
      socket.emit('block', current, () => {
        blocked.add(current);
        chatUI();
        showToast('Blocked ' + displayOf(current));
      });
    }
  });
});

// ---- Dismissible GitHub / privacy note banner
try {
  if (localStorage.getItem('gc_hide_note') === '1' && $('privacyNote')) {
    $('privacyNote').classList.add('hidden');
  }
} catch (e) {}
if ($('closeNoteBtn')) {
  $('closeNoteBtn').addEventListener('click', () => {
    if ($('privacyNote')) $('privacyNote').classList.add('hidden');
    try { localStorage.setItem('gc_hide_note', '1'); } catch (e) {}
  });
}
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
function formatBytes(bytes) {
  if (!bytes) return '';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}
function openLightbox(url) {
  let lb = $('lightboxOverlay');
  if (!lb) {
    lb = document.createElement('div');
    lb.id = 'lightboxOverlay';
    lb.className = 'lightbox-overlay';
    document.body.appendChild(lb);
  }
  lb.innerHTML = '<button class="lightbox-close" aria-label="Close">×</button><img src="" alt="Preview">';
  lb.querySelector('img').src = url;
  const close = () => lb.classList.remove('open');
  lb.querySelector('.lightbox-close').onclick = close;
  lb.onclick = (e) => { if (e.target === lb) close(); };
  requestAnimationFrame(() => lb.classList.add('open'));
}
function bubble(m) {
  const d = document.createElement('div');
  d.className = 'msg' + (m.mine ? ' mine' : '') + (m.media ? ' has-media' : '');
  if (m.forwarded) {
    const fwd = document.createElement('div');
    fwd.className = 'msg-fwd';
    fwd.textContent = '↪ Forwarded';
    d.appendChild(fwd);
  }
  if (m.media) {
    const mediaBox = document.createElement('div');
    mediaBox.className = 'msg-media';
    if (m.media.type === 'image') {
      const img = document.createElement('img');
      img.className = 'msg-img';
      img.src = m.media.url;
      img.alt = m.media.name || 'Image';
      img.loading = 'lazy';
      img.addEventListener('click', () => openLightbox(m.media.url));
      mediaBox.appendChild(img);
    } else if (m.media.type === 'video') {
      const vid = document.createElement('video');
      vid.className = 'msg-video';
      vid.src = m.media.url;
      vid.controls = true;
      vid.playsInline = true;
      vid.preload = 'metadata';
      mediaBox.appendChild(vid);
    } else if (m.media.type === 'audio') {
      const wrap = document.createElement('div');
      wrap.className = 'msg-audio-wrap';
      const badge = document.createElement('span');
      badge.className = 'voice-badge';
      badge.textContent = '🎤 Voice' + (m.media.duration ? ' (' + Math.floor(m.media.duration / 60) + ':' + String(m.media.duration % 60).padStart(2, '0') + ')' : '');
      const aud = document.createElement('audio');
      aud.className = 'msg-audio';
      aud.src = m.media.url;
      aud.controls = true;
      aud.preload = 'metadata';
      wrap.append(badge, aud);
      mediaBox.appendChild(wrap);
    } else {
      const a = document.createElement('a');
      a.className = 'msg-file';
      a.href = m.media.url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      const icon = document.createElement('span');
      icon.className = 'file-icon';
      icon.textContent = '📎';
      const info = document.createElement('span');
      info.className = 'file-info';
      const nm = document.createElement('b');
      nm.textContent = m.media.name || 'Attachment';
      const sz = document.createElement('small');
      sz.textContent = formatBytes(m.media.size);
      info.append(nm, sz);
      a.append(icon, info);
      mediaBox.appendChild(a);
    }
    d.appendChild(mediaBox);
  }
  if (m.text) {
    const body = document.createElement('span');
    body.className = 'msg-body';
    linkify(body, m.text);
    d.appendChild(body);
  }
  const meta = document.createElement('div');
  meta.className = 'meta';
  if (m.edited) { const e = document.createElement('span'); e.textContent = 'edited'; meta.appendChild(e); }
  const t = document.createElement('span');
  t.textContent = new Date(m.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  meta.appendChild(t);
  if (m.mine) {
    const k = document.createElement('span');
    k.className = 'tick' + (m.status === 'seen' ? ' seen' : '');
    k.title = m.status === 'seen' ? 'Seen' : m.status === 'delivered' ? 'Delivered' : 'Sent';
    if (m.status === 'sent') {
      k.innerHTML = '<svg class="tick-svg" width="12" height="9" viewBox="0 0 12 10" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1.5 5.2L4.2 8L10.5 1.8"/></svg>';
    } else {
      k.innerHTML = '<svg class="tick-svg" width="16" height="9" viewBox="0 0 17 10" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1.5 5.2L4.2 8L10.5 1.8"/><path d="M5.8 5.2L8.5 8L14.8 1.8"/></svg>';
    }
    meta.appendChild(k);
  }
  d.appendChild(meta);
  d.addEventListener('click', (e) => {
    if (selectMode) {
      e.stopPropagation();
      toggleSelectMsg(m.id);
      return;
    }
    if (e.target.closest('a, img, video, audio, button')) return;
    e.stopPropagation();
    openMsgMenu(m, e.clientX, e.clientY);
  });
  return d;
}

// ---- message action menu & multi-select
let selectMode = false;
const selectedIds = new Set();

function closeMsgMenu() {
  const menu = $('msgMenu');
  if (menu) menu.classList.add('hidden');
}

function openMsgMenu(m, x, y) {
  const menu = $('msgMenu');
  if (!menu) return;
  menu.innerHTML = '';

  const addItem = (label, iconSvg, cls, onClick) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'msg-menu-item' + (cls ? ' ' + cls : '');
    btn.innerHTML = iconSvg + '<span>' + label + '</span>';
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      closeMsgMenu();
      onClick();
    });
    menu.appendChild(btn);
  };

  if (m.mine && m.text) {
    addItem(
      'Edit',
      '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path></svg>',
      '',
      () => startEdit(m)
    );
  }
  if (m.mine) {
    addItem(
      'Unsend',
      '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 14 4 9 9 4"></polyline><path d="M20 20v-7a4 4 0 0 0-4-4H4"></path></svg>',
      'danger',
      () => unsendMsg(m)
    );
  }
  addItem(
    'Forward',
    '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 14 20 9 15 4"></polyline><path d="M4 20v-7a4 4 0 0 1 4-4h12"></path></svg>',
    '',
    () => showForwardModal([m])
  );
  addItem(
    'Select',
    '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 11 12 14 22 4"></polyline><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"></path></svg>',
    '',
    () => enterSelectMode(m.id)
  );

  menu.classList.remove('hidden');
  const rect = menu.getBoundingClientRect();
  const left = Math.min(Math.max(10, x), window.innerWidth - rect.width - 10);
  const top = Math.min(Math.max(10, y), window.innerHeight - rect.height - 10);
  menu.style.left = left + 'px';
  menu.style.top = top + 'px';
}

document.addEventListener('click', closeMsgMenu);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closeMsgMenu();
    if (selectMode) exitSelectMode();
  }
});

function updateSelectBar() {
  const c = convos[current];
  const selectable = c ? c.msgs.filter((m) => !m.sys) : [];
  $('selectCount').textContent = selectedIds.size + ' selected';
  $('deleteSelectedBtn').disabled = selectedIds.size === 0;
  if ($('forwardSelectedBtn')) $('forwardSelectedBtn').disabled = selectedIds.size === 0;
  $('selectAllBtn').textContent = selectable.length && selectedIds.size === selectable.length ? 'Deselect All' : 'Select All';
}

function enterSelectMode(initialId) {
  selectMode = true;
  selectedIds.clear();
  if (initialId) selectedIds.add(initialId);
  $('selectBar').classList.remove('hidden');
  updateSelectBar();
  renderMsgs();
}

function exitSelectMode() {
  if (!selectMode && !selectedIds.size) return;
  selectMode = false;
  selectedIds.clear();
  if ($('selectBar')) $('selectBar').classList.add('hidden');
  if (current) renderMsgs();
}

function toggleSelectMsg(id) {
  if (selectedIds.has(id)) selectedIds.delete(id);
  else selectedIds.add(id);
  updateSelectBar();
  renderMsgs();
}

$('cancelSelectBtn').addEventListener('click', exitSelectMode);
$('selectAllBtn').addEventListener('click', () => {
  const c = convos[current];
  if (!c) return;
  const selectable = c.msgs.filter((m) => !m.sys);
  if (selectable.length && selectedIds.size === selectable.length) {
    selectedIds.clear();
  } else {
    selectable.forEach((m) => selectedIds.add(m.id));
  }
  updateSelectBar();
  renderMsgs();
});

if ($('forwardSelectedBtn')) {
  $('forwardSelectedBtn').addEventListener('click', () => {
    if (!selectedIds.size || !current) return;
    const c = convos[current];
    if (!c) return;
    const list = c.msgs.filter((m) => !m.sys && selectedIds.has(m.id));
    if (list.length) showForwardModal(list);
  });
}

function showForwardModal(messages) {
  if (!messages || !messages.length) return;
  let overlay = $('modalOverlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'modalOverlay';
    overlay.className = 'modal-overlay';
    document.body.appendChild(overlay);
  }
  const count = messages.length;
  overlay.innerHTML = `
    <div class="modal-card" role="dialog" aria-modal="true" style="max-width: 390px;">
      <div class="modal-icon-wrap info">
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 14 20 9 15 4"></polyline><path d="M4 20v-7a4 4 0 0 1 4-4h12"></path></svg>
      </div>
      <h3 class="modal-title">Forward ${count} Message${count > 1 ? 's' : ''}</h3>
      <p class="modal-desc" style="margin-bottom: 12px;">Select one or more users to forward to:</p>
      <div class="share-link-box" style="margin-bottom: 10px;">
        <input type="text" id="fwdSearchInput" placeholder="Search username..." autocomplete="off">
      </div>
      <div class="forward-list" id="fwdList"></div>
      <div class="modal-actions">
        <button class="modal-btn cancel" id="fwdCancelBtn">Cancel</button>
        <button class="modal-btn confirm-info" id="fwdSendBtn" disabled>Forward</button>
      </div>
    </div>
  `;

  const picked = new Set();
  const listEl = overlay.querySelector('#fwdList');
  const searchInp = overlay.querySelector('#fwdSearchInput');
  const sendBtn = overlay.querySelector('#fwdSendBtn');
  let searchItems = [];
  let searchTimer = null;

  const updateSendBtn = () => {
    sendBtn.disabled = picked.size === 0;
    sendBtn.textContent = picked.size ? `Forward (${picked.size})` : 'Forward';
  };

  const renderForwardRows = () => {
    listEl.innerHTML = '';
    const q = searchInp.value.trim().toLowerCase().replace(/^@+/, '');
    const map = new Map();

    Object.keys(convos).forEach((n) => {
      if (n === me || blocked.has(n)) return;
      const dn = (convos[n].displayName || '').toLowerCase();
      if (!q || n.includes(q) || dn.includes(q)) {
        map.set(n, { name: n, displayName: convos[n].displayName || '', online: !!convos[n].online });
      }
    });
    searchItems.forEach((item) => {
      const n = typeof item === 'string' ? item : item.name;
      if (n === me || blocked.has(n)) return;
      if (!map.has(n)) {
        map.set(n, { name: n, displayName: item.displayName || '', online: !!item.online });
      }
    });

    const rows = [...map.values()];
    if (!rows.length) {
      listEl.innerHTML = '<div style="padding: 18px; text-align: center; color: var(--mute); font-size: 13px;">No users found. Type a username above.</div>';
      return;
    }

    rows.forEach((u) => {
      const rowEl = document.createElement('label');
      rowEl.className = 'forward-row' + (picked.has(u.name) ? ' selected' : '');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = picked.has(u.name);
      cb.onchange = () => {
        if (cb.checked) picked.add(u.name);
        else picked.delete(u.name);
        rowEl.classList.toggle('selected', cb.checked);
        updateSendBtn();
      };
      const dot = document.createElement('span');
      dot.className = 'dot' + (u.online ? '' : ' off');
      const info = document.createElement('div');
      info.className = 'forward-row-info';
      const b = document.createElement('b');
      b.textContent = u.displayName || ('@' + u.name);
      const sm = document.createElement('small');
      sm.textContent = '@' + u.name + (u.online ? ' · online' : ' · offline');
      info.append(b, sm);
      rowEl.append(cb, dot, info);
      listEl.appendChild(rowEl);
    });
  };

  searchInp.addEventListener('input', () => {
    renderForwardRows();
    clearTimeout(searchTimer);
    const q = searchInp.value.trim();
    if (q.length >= 2) {
      searchTimer = setTimeout(() => {
        socket.emit('search', q, (res) => {
          searchItems = (res && res.results) || [];
          renderForwardRows();
        });
      }, 200);
    } else {
      searchItems = [];
    }
  });

  const close = () => { overlay.classList.remove('open'); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  overlay.querySelector('#fwdCancelBtn').onclick = close;
  overlay.onclick = (e) => { if (e.target === overlay) close(); };

  sendBtn.onclick = async () => {
    const targets = [...picked];
    if (!targets.length) return;
    sendBtn.disabled = true;
    sendBtn.textContent = 'Forwarding…';

    for (const to of targets) {
      if (removed.has(to)) { removed.delete(to); saveRemoved(); }
      for (const m of messages) {
        const cleanMedia = m.media ? {
          url: m.media.url,
          type: m.media.type,
          name: m.media.name,
          size: m.media.size,
          duration: m.media.duration,
          resourceType: m.media.resourceType
        } : undefined;
        await new Promise((resolve) => {
          socket.emit('dm', { to, text: m.text || '', media: cleanMedia, forwarded: true }, (res) => {
            if (res && res.ok) {
              addMsg(to, res.msg);
              saveChats();
            }
            resolve();
          });
        });
      }
    }

    renderList();
    if (current) renderMsgs();
    exitSelectMode();
    close();
    showToast(`Forwarded ${count} message${count > 1 ? 's' : ''} to ${targets.length} user${targets.length > 1 ? 's' : ''}!`, 'success');
  };

  renderForwardRows();
  document.addEventListener('keydown', onKey);
  requestAnimationFrame(() => {
    overlay.classList.add('open');
    searchInp.focus();
  });
}

$('deleteSelectedBtn').addEventListener('click', () => {
  if (!selectedIds.size || !current) return;
  const ids = [...selectedIds];
  const count = ids.length;
  showConfirm({
    title: 'Delete ' + count + ' Message' + (count > 1 ? 's' : '') + '?',
    message: 'Delete ' + count + ' selected message' + (count > 1 ? 's' : '') + ' from your chat? This only removes them from your side.',
    confirmText: 'Delete',
    cancelText: 'Cancel',
    type: 'danger',
    onConfirm: () => {
      socket.emit('delete_for_me', { ids }, () => {
        const delSet = new Set(ids);
        const c = convos[current];
        if (c) c.msgs = c.msgs.filter((m) => !delSet.has(m.id));
        saveChats();
        exitSelectMode();
        renderList();
        showToast('Deleted ' + delSet.size + ' message' + (delSet.size > 1 ? 's' : ''));
      });
    }
  });
});

function renderMsgs() {
  const box = $('msgs');
  const prevScroll = box.scrollTop;
  const wasAtBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  box.innerHTML = '';
  const c = convos[current];
  if (!c) return;
  if (!c.msgs.length) {
    const p = document.createElement('p');
    p.className = 'placeholder';
    p.textContent = 'Say hi to ' + displayOf(current) + '.';
    box.appendChild(p);
  }
  c.msgs.forEach((m) => {
    if (m.sys) { box.appendChild(sysLine(m.text)); return; }
    const b = bubble(m);
    if (!selectMode) {
      box.appendChild(b);
    } else {
      const wrap = document.createElement('div');
      wrap.className = 'msg-row-wrap' + (m.mine ? ' mine' : '') + (selectedIds.has(m.id) ? ' selected' : '');
      const chk = document.createElement('button');
      chk.type = 'button';
      chk.className = 'msg-check';
      chk.setAttribute('aria-label', 'Select message');
      if (selectedIds.has(m.id)) {
        chk.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>';
      }
      chk.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleSelectMsg(m.id);
      });
      if (m.mine) {
        wrap.append(b, chk);
      } else {
        wrap.append(chk, b);
      }
      box.appendChild(wrap);
    }
  });
  if (selectMode && !wasAtBottom) box.scrollTop = prevScroll;
  else box.scrollTop = box.scrollHeight;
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
  if (!current) return;
  if (editing) {
    if (!text) return;
    const to = current;
    sendTyping(false);
    const id = editing;
    socket.emit('edit', { id, to, text }, (res) => {
      if (!res.ok) { getConvo(to).msgs.push({ sys: true, text: res.error }); }
      else { const m = findMsg(id); if (m) { m.text = text; m.edited = true; } saveChats(); }
      if (current === to) renderMsgs();
    });
    cancelEdit();
    return;
  }
  if (pendingFiles.length) {
    const files = pendingFiles.slice();
    const caption = text;
    clearPendingMedia();
    $('text').value = '';
    sendTyping(false);
    uploadAndSendAllMedia(files, caption);
    return;
  }
  if (!text) return;
  const to = current;
  sendTyping(false);
  socket.emit('dm', { to, text }, (res) => {
    if (!res.ok) { getConvo(to).msgs.push({ sys: true, text: res.error }); }
    else { addMsg(to, res.msg); saveChats(); renderList(); }
    if (current === to) renderMsgs();
  });
  $('text').value = '';
});

// ---- Media Sharing (Multiple Photos/Videos/Files via Cloudinary)
let mediaUploading = false, pendingFiles = [], pendingPreviewUrls = [];
const MAX_MEDIA_BYTES = 25 * 1024 * 1024;

function clearPendingMedia() {
  pendingFiles = [];
  pendingPreviewUrls.forEach((u) => URL.revokeObjectURL(u));
  pendingPreviewUrls = [];
  if ($('mediaPreviewBar')) $('mediaPreviewBar').classList.add('hidden');
  if ($('mediaPreviewThumb')) $('mediaPreviewThumb').innerHTML = '';
}

function renderPendingMedia() {
  pendingPreviewUrls.forEach((u) => URL.revokeObjectURL(u));
  pendingPreviewUrls = [];
  const thumb = $('mediaPreviewThumb');
  if (!thumb) return;
  thumb.innerHTML = '';
  if (!pendingFiles.length) {
    if ($('mediaPreviewBar')) $('mediaPreviewBar').classList.add('hidden');
    return;
  }

  let totalBytes = 0;
  pendingFiles.forEach((file, idx) => {
    totalBytes += file.size;
    const item = document.createElement('div');
    item.className = 'preview-item';
    if (file.type.startsWith('image/')) {
      const u = URL.createObjectURL(file);
      pendingPreviewUrls.push(u);
      const img = document.createElement('img');
      img.src = u;
      img.alt = file.name || 'Preview';
      item.appendChild(img);
    } else if (file.type.startsWith('video/')) {
      const u = URL.createObjectURL(file);
      pendingPreviewUrls.push(u);
      const vid = document.createElement('video');
      vid.src = u;
      vid.muted = true;
      item.appendChild(vid);
    } else if (file.type.startsWith('audio/')) {
      item.textContent = '🎵';
    } else {
      item.textContent = '📎';
    }
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.className = 'preview-item-rm';
    rm.textContent = '×';
    rm.title = 'Remove';
    rm.addEventListener('click', (e) => {
      e.stopPropagation();
      pendingFiles.splice(idx, 1);
      renderPendingMedia();
    });
    item.appendChild(rm);
    thumb.appendChild(item);
  });

  $('mediaPreviewName').textContent = pendingFiles.length === 1
    ? (pendingFiles[0].name || 'Attachment')
    : `${pendingFiles.length} files selected`;
  $('mediaPreviewSize').textContent = formatBytes(totalBytes) + ' · Ready to send';
  $('mediaPreviewBar').classList.remove('hidden');
  $('text').focus();
}

function stageMedia(fileOrList) {
  if (!current || mediaUploading) return;
  const incoming = fileOrList instanceof File ? [fileOrList] : Array.from(fileOrList || []);
  if (!incoming.length) return;

  const next = pendingFiles.concat(incoming);
  if (next.length > 10) {
    showToast('You can send up to 10 files at once.', 'warning');
    return;
  }
  const totalBytes = next.reduce((sum, f) => sum + f.size, 0);
  if (totalBytes > MAX_MEDIA_BYTES) {
    showToast('Total size exceeds 25 MB limit.', 'warning');
    return;
  }
  pendingFiles = next;
  renderPendingMedia();
}

$('clearMediaBtn').addEventListener('click', clearPendingMedia);

document.addEventListener('paste', (e) => {
  if (!current || blocked.has(current) || editing || mediaUploading) return;
  const items = e.clipboardData && e.clipboardData.items;
  if (!items) return;
  for (const item of items) {
    if (item.kind === 'file' && item.type.startsWith('image/')) {
      const file = item.getAsFile();
      if (file) {
        e.preventDefault();
        const ext = (file.type.split('/')[1] || 'png').split(';')[0];
        const named = new File([file], `screenshot_${Date.now()}.${ext}`, { type: file.type });
        stageMedia(named);
        showToast('Screenshot pasted! Press Send to share.');
        break;
      }
    }
  }
});
async function uploadAndSendAllMedia(files, caption) {
  if (!current || mediaUploading || !files.length) return;
  const to = current;
  mediaUploading = true;
  $('uploadBar').classList.remove('hidden');
  $('uploadTxt').textContent = 'Preparing upload…';

  try {
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const label = files.length > 1 ? `(${i + 1}/${files.length}) ` : '';
      $('uploadTxt').textContent = `Uploading ${label}0%`;

      const signRes = await fetch('/api/upload-sign', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: me, token })
      });
      const signData = await signRes.json();
      if (!signData.ok) {
        showToast(signData.error || 'Media upload unavailable.', 'warning');
        return;
      }

      const fd = new FormData();
      fd.append('file', file);
      fd.append('api_key', signData.apiKey);
      fd.append('timestamp', String(signData.timestamp));
      fd.append('signature', signData.signature);
      fd.append('folder', signData.folder);

      const cloudRes = await new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', `https://api.cloudinary.com/v1_1/${signData.cloudName}/auto/upload`);
        xhr.upload.onprogress = (ev) => {
          if (ev.lengthComputable) {
            const pct = Math.round((ev.loaded / ev.total) * 100);
            $('uploadTxt').textContent = `Uploading ${label}${pct}%`;
          }
        };
        xhr.onload = () => {
          try {
            const j = JSON.parse(xhr.responseText);
            if (xhr.status >= 200 && xhr.status < 300 && j.secure_url) resolve(j);
            else reject(new Error((j.error && j.error.message) || 'Upload failed'));
          } catch (err) { reject(err); }
        };
        xhr.onerror = () => reject(new Error('Network error during upload'));
        xhr.send(fd);
      });

      let detectedType = 'file';
      if (file.type.startsWith('image/')) detectedType = 'image';
      else if (file.type.startsWith('video/')) detectedType = 'video';
      else if (file.type.startsWith('audio/')) detectedType = 'audio';

      const mediaObj = {
        url: cloudRes.secure_url,
        type: detectedType,
        name: file.name || 'file',
        size: file.size,
        publicId: cloudRes.public_id,
        resourceType: cloudRes.resource_type || 'auto'
      };

      const msgText = i === files.length - 1 ? (caption || '') : '';
      await new Promise((resolve) => {
        socket.emit('dm', { to, text: msgText, media: mediaObj }, (res) => {
          if (!res.ok) getConvo(to).msgs.push({ sys: true, text: res.error });
          else { addMsg(to, res.msg); saveChats(); renderList(); }
          if (current === to) renderMsgs();
          resolve();
        });
      });
    }
  } catch (err) {
    showToast(err.message || 'Could not upload media.', 'warning');
  } finally {
    mediaUploading = false;
    $('uploadBar').classList.add('hidden');
  }
}

$('attachBtn').addEventListener('click', () => {
  if (!current || mediaUploading) return;
  $('mediaInput').value = '';
  $('mediaInput').click();
});
$('mediaInput').addEventListener('change', (e) => {
  if (e.target.files && e.target.files.length) stageMedia(e.target.files);
});

function unsendMsg(m) {
  const peer = current;
  showConfirm({
    title: 'Unsend Message?',
    message: 'This message will be permanently deleted for both of you.',
    confirmText: 'Unsend',
    cancelText: 'Cancel',
    type: 'danger',
    onConfirm: () => {
      socket.emit('unsend', {
        id: m.id,
        to: peer,
        mediaPublicId: m.media && m.media.publicId,
        mediaResourceType: m.media && m.media.resourceType
      }, (res) => {
        if (!res.ok) {
          showToast(res.error || 'Could not unsend message.', 'warning');
          return;
        }
        removeLocalMsg(m.id);
        showToast('Message unsent');
      });
    }
  });
}

function removeLocalMsg(id, skipSave, fromPeer) {
  const list = fromPeer ? (convos[fromPeer] ? [convos[fromPeer]] : []) : Object.values(convos);
  for (const c of list) {
    const idx = c.msgs.findIndex((m) => m.id === id && (!fromPeer || !m.mine));
    if (idx !== -1) {
      c.msgs.splice(idx, 1);
      break;
    }
  }
  if (!skipSave) saveChats();
  if (current) renderMsgs();
}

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
$('text').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    $('send').requestSubmit ? $('send').requestSubmit() : $('send').dispatchEvent(new Event('submit', { cancelable: true }));
  }
});

// ---- seen
function markSeen() {
  if (!current || document.visibilityState !== 'visible') return;
  const c = convos[current];
  if (!c) return;
  const unseenIds = [];
  c.msgs.forEach((m) => {
    if (!m.mine && !m.sys && m.status !== 'seen') {
      m.status = 'seen';
      unseenIds.push(m.id);
    }
  });
  if (unseenIds.length) {
    saveChats();
    socket.emit('seen', { from: current, ids: unseenIds });
  }
}
document.addEventListener('visibilitychange', markSeen);

// ---- live events
socket.on('unsent', ({ id, from }) => {
  removeLocalMsg(id, false, from && from !== me ? from : null);
});
socket.on('dm', (m) => {
  if (removed.has(m.from)) {
    removed.delete(m.from);
    saveRemoved();
  }
  addMsg(m.from, m);
  const c = convos[m.from]; c.online = true; c.typing = false;
  if (m.senderDisplayName !== undefined) c.displayName = m.senderDisplayName || '';
  if (current === m.from) { renderMsgs(); chatUI(); markSeen(); }
  else c.unread++;
  saveChats();
  renderList();
});
socket.on('status', ({ ids, status }) => {
  let changed = false;
  ids.forEach((id) => {
    const m = findMsg(id);
    if (m && RANK[status] > RANK[m.status]) { m.status = status; changed = true; }
  });
  if (changed) saveChats();
  if (current) renderMsgs();
});
socket.on('edited', ({ id, from, text }) => {
  const c = from ? convos[from] : null;
  const m = c ? c.msgs.find((x) => x.id === id && !x.mine) : null;
  if (m) { m.text = text; m.edited = true; saveChats(); }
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

function applyPeerRename(oldName, newName, skipRender) {
  if (!oldName || !newName || oldName === newName || !convos[oldName]) return;
  const oldC = convos[oldName];
  if (convos[newName]) {
    const existingIds = new Set(convos[newName].msgs.map((m) => m.id));
    oldC.msgs.forEach((m) => { if (!existingIds.has(m.id)) convos[newName].msgs.push(m); });
    convos[newName].msgs.sort((a, b) => a.ts - b.ts);
    convos[newName].unread += oldC.unread;
    convos[newName].online = oldC.online;
  } else {
    convos[newName] = oldC;
  }
  delete convos[oldName];
  if (pinned.has(oldName)) { pinned.delete(oldName); pinned.add(newName); savePinned(); }
  if (removed.has(oldName)) { removed.delete(oldName); removed.add(newName); saveRemoved(); }
  if (current === oldName) current = newName;
  if (!skipRender) {
    saveChats();
    renderList();
    if (current === newName) { chatUI(); renderMsgs(); }
  }
}

socket.on('peer_renamed', ({ oldName, newName }) => {
  applyPeerRename(oldName, newName, false);
});

socket.on('peer_profile_updated', ({ name, displayName }) => {
  if (!name || !convos[name]) return;
  convos[name].displayName = displayName || '';
  saveChats();
  renderList();
  if (current === name) chatUI();
});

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
