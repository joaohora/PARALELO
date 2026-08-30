// PARALELO — núcleo: router, API, vista Intro e vista Play.

const api = {
  async get(url) {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`GET ${url} → ${r.status}`);
    return r.json();
  },
  async send(method, url, body) {
    const r = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (!r.ok) throw new Error(`${method} ${url} → ${r.status}`);
    return r.json();
  },
  post(url, body) { return this.send('POST', url, body); },
  put(url, body) { return this.send('PUT', url, body); },
  del(url) { return this.send('DELETE', url); },
};

const state = {
  config: null,
  status: { activeScenes: [], universes: {} },
  playPageId: null,
  configPageId: null,
};

async function loadConfig() {
  state.config = await api.get('/api/config');
  return state.config;
}

async function refreshStatus() {
  try {
    state.status = await api.get('/api/status');
  } catch (e) { /* silencioso — próxima ronda tenta de novo */ }
}

// ------------------------------------------------------------------ Router

function navigate(view) {
  document.querySelectorAll('.view').forEach((el) => el.classList.remove('active'));
  document.getElementById(`view-${view}`).classList.add('active');
  location.hash = `/${view === 'intro' ? '' : view}`;
  if (view === 'play') renderPlay();
  if (view === 'config' && window.renderConfig) window.renderConfig();
}

document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-nav]');
  if (!btn) return;
  navigate(btn.dataset.nav);
});

function routeFromHash() {
  const hash = location.hash.replace('#/', '');
  if (hash === 'play') return 'play';
  if (hash === 'config') return 'config';
  return 'intro';
}

// ------------------------------------------------------------------ Play

function renderPlay() {
  const pages = [...state.config.pages].sort((a, b) => a.order - b.order);
  if (!state.playPageId || !pages.find((p) => p.id === state.playPageId)) {
    state.playPageId = pages[0]?.id || null;
  }

  const tabsEl = document.getElementById('play-pages');
  tabsEl.innerHTML = '';
  pages.forEach((page) => {
    const tab = document.createElement('button');
    tab.className = 'page-tab' + (page.id === state.playPageId ? ' active' : '');
    tab.textContent = page.name;
    tab.addEventListener('click', () => { state.playPageId = page.id; renderPlay(); });
    tabsEl.appendChild(tab);
  });

  const grid = document.getElementById('play-scenes');
  grid.innerHTML = '';
  const page = pages.find((p) => p.id === state.playPageId);
  if (!page) return;

  [...page.scenes].sort((a, b) => a.order - b.order).forEach((scene) => {
    const btn = document.createElement('button');
    const isActive = state.status.activeScenes.includes(scene.id);
    btn.className = 'scene-btn' + (isActive ? ' active' : '');
    btn.innerHTML = `<span>${escapeHtml(scene.name)}</span>` +
      (scene.preserveOthers ? '<span class="scene-flag">PRESERVA CANAIS</span>' : '');
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        state.status = await api.post(`/api/scenes/${scene.id}/activate`, { active: !isActive });
        renderPlay();
      } finally {
        btn.disabled = false;
      }
    });
    grid.appendChild(btn);
  });
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str ?? '';
  return div.innerHTML;
}

// ------------------------------------------------------------------ Boot

async function boot() {
  try {
    const v = await api.get('/api/version');
    document.getElementById('footer-version').textContent = `PARALELO v${v.version} · ${v.date}`;
  } catch (e) { /* mantém texto por omissão */ }

  await loadConfig();
  await refreshStatus();
  navigate(routeFromHash());

  setInterval(async () => {
    await refreshStatus();
    if (document.getElementById('view-play').classList.contains('active')) renderPlay();
  }, 1000);
}

window.addEventListener('DOMContentLoaded', boot);
