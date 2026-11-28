(function () {
  const TOKEN_KEY = 'quickchat_admin_token';
  let activeTab = 'logs';
  let refreshTimer = null;

  // DOM Elements
  const screenLogin = document.getElementById('screenLogin');
  const screenDashboard = document.getElementById('screenDashboard');
  const loginForm = document.getElementById('loginForm');
  const secretKeyInput = document.getElementById('secretKeyInput');
  const loginError = document.getElementById('loginError');
  const btnLogout = document.getElementById('btnLogout');
  const btnRefresh = document.getElementById('btnRefresh');
  const boxTitle = document.getElementById('boxTitle');

  // Stats Elements
  const statTotalUsers = document.getElementById('statTotalUsers');
  const statTotalChats = document.getElementById('statTotalChats');
  const statOnlineUsers = document.getElementById('statOnlineUsers');

  // Table Bodies
  const logsTableBody = document.getElementById('logsTableBody');
  const onlineTableBody = document.getElementById('onlineTableBody');
  const messagesTableBody = document.getElementById('messagesTableBody');
  const retiredListWrap = document.getElementById('retiredListWrap');
  const retireInput = document.getElementById('retireInput');
  const btnRetireUser = document.getElementById('btnRetireUser');

  // Tab titles mapping
  const TAB_TITLES = {
    logs: 'Query Server Logs',
    online: 'Connected Online Users',
    messages: 'Live 24-Hour Active Chats',
    retired: 'Permanently Retired / Banned Usernames'
  };

  function getToken() {
    return sessionStorage.getItem(TOKEN_KEY);
  }

  function setToken(tok) {
    if (tok) sessionStorage.setItem(TOKEN_KEY, tok);
    else sessionStorage.removeItem(TOKEN_KEY);
  }

  async function apiCall(endpoint, method = 'GET', body = null) {
    const token = getToken();
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers['x-admin-token'] = token;

    const res = await fetch(endpoint, {
      method,
      headers,
      body: body ? JSON.stringify(body) : null
    });

    const data = await res.json().catch(() => ({ ok: false, error: 'Server error' }));
    if (res.status === 401) {
      setToken(null);
      showLogin();
      throw new Error(data.error || 'Unauthorized');
    }
    return data;
  }

  function showLogin() {
    screenLogin.style.display = 'flex';
    screenDashboard.style.display = 'none';
    if (refreshTimer) clearInterval(refreshTimer);
    loginError.textContent = '';
    secretKeyInput.value = '';
    secretKeyInput.focus();
  }

  function showDashboard() {
    screenLogin.style.display = 'none';
    screenDashboard.style.display = 'block';
    loadOverview();
    if (refreshTimer) clearInterval(refreshTimer);
    refreshTimer = setInterval(loadOverview, 15000); // 15s auto-refresh
  }

  // Handle Login Submission
  loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    loginError.textContent = '';
    const password = secretKeyInput.value.trim();
    if (!password) return;

    try {
      const res = await fetch('/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password })
      });
      const data = await res.json();
      if (res.ok && data.token) {
        setToken(data.token);
        showDashboard();
      } else {
        loginError.textContent = data.error || 'Invalid administrator key.';
      }
    } catch (err) {
      loginError.textContent = 'Network or server connection failed.';
    }
  });

  // Handle Logout
  btnLogout.addEventListener('click', () => {
    setToken(null);
    showLogin();
  });

  // Handle Refresh
  btnRefresh.addEventListener('click', () => {
    btnRefresh.style.opacity = '0.6';
    loadOverview().finally(() => {
      btnRefresh.style.opacity = '1';
    });
  });

  // Handle Tabs
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.tab-content').forEach((tc) => tc.classList.remove('active'));

      btn.classList.add('active');
      activeTab = btn.dataset.tab;
      const targetContent = document.getElementById(`tab${capitalize(activeTab)}`);
      if (targetContent) targetContent.classList.add('active');
      if (boxTitle && TAB_TITLES[activeTab]) boxTitle.textContent = TAB_TITLES[activeTab];
    });
  });

  function capitalize(str) {
    return str.charAt(0).toUpperCase() + str.slice(1);
  }

  function formatDate(ts) {
    if (!ts) return '-';
    const d = new Date(ts);
    return d.toLocaleString('en-IN', {
      hour12: true,
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    });
  }

  function escapeHtml(str) {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  async function loadOverview() {
    try {
      const data = await apiCall('/api/admin/overview');
      if (!data || !data.ok) return;

      // Update Metric Badges (matching Screenshot 2: TOTAL USERS, TODAY (IST), LAST 60 MINS)
      statTotalUsers.textContent = data.stats.totalUsers || 0;
      statTotalChats.textContent = data.stats.messagesToday !== undefined ? data.stats.messagesToday : (data.stats.totalMessages || 0);
      statOnlineUsers.textContent = data.stats.messagesLastHour !== undefined ? data.stats.messagesLastHour : 0;

      // Render Logs
      renderLogs(data.logs || []);

      // Render Online Users
      renderUsers(data.users || []);

      // Render Messages
      renderMessages(data.messages || []);

      // Render Retired
      renderRetired(data.retired || []);
    } catch (e) {
      console.warn('Overview fetch error:', e.message);
    }
  }

  function renderLogs(logs) {
    if (!logs.length) {
      logsTableBody.innerHTML = '<tr><td colspan="4" class="text-center">No audit logs recorded yet in MongoDB.</td></tr>';
      return;
    }

    logsTableBody.innerHTML = logs.map((log) => {
      let badgeClass = 'badge-neutral';
      const type = log.type || 'EVENT';
      if (type.includes('LOGIN') && !type.includes('FAILED')) badgeClass = 'badge-success';
      else if (type.includes('FAIL') || type.includes('BAN') || type.includes('KICK')) badgeClass = 'badge-danger';
      else if (type.includes('MSG')) badgeClass = 'badge-info';

      return `<tr>
        <td style="white-space:nowrap; color:#64748b;">${formatDate(log.createdAt || log.ts)}</td>
        <td><span class="badge ${badgeClass}">${escapeHtml(type)}</span></td>
        <td>${escapeHtml(log.detail || '-')}</td>
        <td style="color:#64748b; font-family:monospace;">${escapeHtml(log.ip || '-')}</td>
      </tr>`;
    }).join('');
  }

  function renderUsers(users) {
    if (!users.length) {
      onlineTableBody.innerHTML = '<tr><td colspan="4" class="text-center">No registered users found.</td></tr>';
      return;
    }

    onlineTableBody.innerHTML = users.map((u) => {
      const statusBadge = u.online
        ? '<span class="badge badge-success">Online</span>'
        : '<span class="badge badge-neutral">Offline</span>';

      return `<tr>
        <td><strong>@${escapeHtml(u.name)}</strong></td>
        <td>${statusBadge}</td>
        <td>${u.sockets} active socket(s)</td>
        <td style="display:flex; gap:6px;">
          ${u.online ? `<button class="btn-sm-danger btn-kick" data-name="${escapeHtml(u.name)}">Kick</button>` : ''}
          <button class="btn-sm-danger btn-free" style="background:#fef3c7; color:#b45309; border-color:#fcd34d;" data-name="${escapeHtml(u.name)}">Free & Logout</button>
        </td>
      </tr>`;
    }).join('');

    // Attach kick handlers
    onlineTableBody.querySelectorAll('.btn-kick').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const username = btn.dataset.name;
        if (!confirm(`Are you sure you want to kick @${username}?`)) return;
        try {
          await apiCall('/api/admin/kick', 'POST', { username });
          loadOverview();
        } catch (e) {
          alert('Failed to kick user: ' + e.message);
        }
      });
    });

    // Attach free username handlers
    onlineTableBody.querySelectorAll('.btn-free').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const username = btn.dataset.name;
        if (!confirm(`Free @${username} and force-logout on all devices? Anyone will be able to register this username again.`)) return;
        try {
          await apiCall('/api/admin/free-user', 'POST', { username });
          loadOverview();
        } catch (e) {
          alert('Failed to free user: ' + e.message);
        }
      });
    });
  }

  function renderMessages(msgs) {
    if (!msgs.length) {
      messagesTableBody.innerHTML = '<tr><td colspan="5" class="text-center">No active messages in the last 24 hours.</td></tr>';
      return;
    }

    messagesTableBody.innerHTML = msgs.map((m) => `<tr>
      <td style="white-space:nowrap; color:#64748b;">${formatDate(m.ts)}</td>
      <td><strong>@${escapeHtml(m.from)}</strong></td>
      <td><strong>@${escapeHtml(m.to)}</strong></td>
      <td style="max-width:320px; word-break:break-word;">${escapeHtml(m.text)}</td>
      <td>
        <button class="btn-sm-danger btn-del-msg" data-id="${escapeHtml(m.id)}">Delete</button>
      </td>
    </tr>`).join('');

    // Attach delete message handlers
    messagesTableBody.querySelectorAll('.btn-del-msg').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.id;
        if (!confirm('Permanently delete this message?')) return;
        try {
          await apiCall('/api/admin/delete-msg', 'POST', { id });
          loadOverview();
        } catch (e) {
          alert('Failed to delete message: ' + e.message);
        }
      });
    });
  }

  function renderRetired(retired) {
    if (!retired.length) {
      retiredListWrap.innerHTML = '<span style="color:#64748b; font-size:13px;">No usernames permanently retired yet.</span>';
      return;
    }

    retiredListWrap.innerHTML = retired.map((r) => `
      <span class="retired-tag">
        🚫 @${escapeHtml(r)}
      </span>
    `).join('');
  }

  // Handle Permanent User Retirement
  btnRetireUser.addEventListener('click', async () => {
    const username = retireInput.value.trim().toLowerCase();
    if (!username) return;
    if (!confirm(`Permanently ban & retire "@${username}"? Nobody will ever be able to use this username again.`)) return;

    try {
      await apiCall('/api/admin/retire', 'POST', { username });
      retireInput.value = '';
      loadOverview();
    } catch (e) {
      alert('Failed to retire username: ' + e.message);
    }
  });

  // Initialization check
  if (getToken()) {
    showDashboard();
  } else {
    showLogin();
  }
})();
