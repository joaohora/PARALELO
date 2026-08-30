// PARALELO — núcleo: router, API, vista Intro e vista Play.

async function readErrorMessage(r, fallback) {
  try {
    const data = await r.json();
    if (data?.erro) return data.erro;
  } catch (e) { /* corpo não é JSON — mantém a mensagem genérica */ }
  return fallback;
}

const api = {
  async get(url) {
    const r = await fetch(url);
    if (!r.ok) throw new Error(await readErrorMessage(r, `GET ${url} → ${r.status}`));
    return r.json();
  },
  async send(method, url, body) {
    const r = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (!r.ok) throw new Error(await readErrorMessage(r, `${method} ${url} → ${r.status}`));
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

const LONG_PRESS_MS = 1000;
const LEVEL_THROTTLE_MS = 90;
// true entre pointerdown e pointerup/cancel em qualquer botão de cena — trava
// o re-render do polling, que de outra forma substituiria o nó do botão a
// meio da espera dos 2s (perdendo o gesto) ou a meio do arrasto do fader.
let pointerBusy = false;

function levelPercent(level) { return Math.round(level * 100); }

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
    const level = state.status.levels?.[scene.id] ?? 1;
    btn.className = 'scene-btn' + (isActive ? ' active' : '') + (scene.dimmable ? ' scene-btn--dimmable' : '');
    btn.innerHTML =
      (scene.dimmable ? `<div class="scene-btn-fill" style="height:${isActive ? levelPercent(level) : 0}%"></div>` : '') +
      `<span class="scene-btn-label">${escapeHtml(scene.name)}</span>` +
      (scene.preserveOthers ? '<span class="scene-flag">PRESERVA CANAIS</span>' : '') +
      (isActive && scene.dimmable && level < 0.995 ? `<span class="scene-level-readout">${levelPercent(level)}%</span>` : '');
    attachSceneButtonHandlers(btn, scene);
    grid.appendChild(btn);
  });
}

// Gesto único para todos os botões de cena: toque curto = liga/desliga.
// Em cenas "dimmable", premir e segurar >2s revela um fader vertical que
// escala proporcionalmente os valores programados do cenário.
function attachSceneButtonHandlers(btn, scene) {
  let holdTimer = null;
  let faderMode = false;
  let activePointerId = null;
  let lastSend = 0;

  const isActiveNow = () => state.status.activeScenes.includes(scene.id);
  const currentLevel = () => state.status.levels?.[scene.id] ?? 1;

  function applyVisualLevel(level) {
    const fill = btn.querySelector('.scene-btn-fill');
    if (fill) fill.style.height = `${levelPercent(level)}%`;
    let readout = btn.querySelector('.scene-level-readout');
    if (!readout) {
      readout = document.createElement('span');
      readout.className = 'scene-level-readout';
      btn.appendChild(readout);
    }
    readout.textContent = `${levelPercent(level)}%`;
  }

  function levelFromPointer(e) {
    const rect = btn.getBoundingClientRect();
    const ratio = 1 - (e.clientY - rect.top) / rect.height;
    return Math.max(0, Math.min(1, ratio));
  }

  async function sendLevel(level, immediate) {
    const now = Date.now();
    if (!immediate && now - lastSend < LEVEL_THROTTLE_MS) return;
    lastSend = now;
    try {
      state.status = await api.post(`/api/scenes/${scene.id}/level`, { level });
    } catch (e) { /* ronda seguinte tenta de novo */ }
  }

  function enterFaderMode() {
    faderMode = true;
    btn.classList.add('fader-mode');
    const startLevel = isActiveNow() ? currentLevel() : 1;
    applyVisualLevel(startLevel);
    sendLevel(startLevel, true);
  }

  function exitFaderMode() {
    faderMode = false;
    btn.classList.remove('fader-mode');
  }

  btn.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    activePointerId = e.pointerId;
    pointerBusy = true;
    if (scene.dimmable) {
      holdTimer = setTimeout(() => {
        holdTimer = null;
        try { btn.setPointerCapture(activePointerId); } catch (err) { /* ignore */ }
        enterFaderMode();
      }, LONG_PRESS_MS);
    }
  });

  btn.addEventListener('pointermove', (e) => {
    if (!faderMode || e.pointerId !== activePointerId) return;
    e.preventDefault();
    const level = levelFromPointer(e);
    applyVisualLevel(level);
    sendLevel(level, false);
  });

  btn.addEventListener('pointerup', async (e) => {
    if (activePointerId !== null && e.pointerId !== activePointerId) return;
    if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }

    if (faderMode) {
      const level = levelFromPointer(e);
      applyVisualLevel(level);
      await sendLevel(level, true);
      exitFaderMode();
      activePointerId = null;
      pointerBusy = false;
      renderPlay();
      return;
    }

    activePointerId = null;
    pointerBusy = false;
    const active = isActiveNow();
    try {
      state.status = await api.post(`/api/scenes/${scene.id}/activate`, { active: !active });
      renderPlay();
    } catch (err) { /* ignore */ }
  });

  btn.addEventListener('pointercancel', (e) => {
    if (activePointerId !== null && e.pointerId !== activePointerId) return;
    if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
    exitFaderMode();
    activePointerId = null;
    pointerBusy = false;
  });

  btn.addEventListener('contextmenu', (e) => e.preventDefault());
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
    // Não voltar a desenhar a grelha enquanto um botão está a ser premido —
    // substituiria o nó a meio da espera dos 2s ou do arrasto do fader.
    if (!pointerBusy && document.getElementById('view-play').classList.contains('active')) renderPlay();
  }, 1000);
}

window.addEventListener('DOMContentLoaded', boot);
