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
const LEVEL_THROTTLE_MS = 40; // ~25 envios/s durante um arrasto
// true entre pointerdown e pointerup/cancel em qualquer botão de cena — trava
// o re-render do polling, que de outra forma substituiria o nó do botão a
// meio da espera dos 2s (perdendo o gesto) ou a meio do arrasto do fader.
let pointerBusy = false;

function levelPercent(level) { return Math.round(level * 100); }

const TEST_TAB_ID = '__test__';

function countTestChannels() {
  return Object.values(state.status.test || {}).reduce((n, chans) => n + Object.keys(chans).length, 0);
}

function renderPlay() {
  const pages = [...state.config.pages].sort((a, b) => a.order - b.order);
  const inTest = state.playPageId === TEST_TAB_ID;
  if (!inTest && (!state.playPageId || !pages.find((p) => p.id === state.playPageId))) {
    state.playPageId = pages[0]?.id || TEST_TAB_ID;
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

  // Botão DMX: sempre presente, independente da configuração. Mostra
  // quantos canais estão presos, para não ficarem esquecidos acesos.
  const nTest = countTestChannels();
  const testTab = document.createElement('button');
  testTab.className = 'page-tab page-tab--test' +
    (state.playPageId === TEST_TAB_ID ? ' active' : '') + (nTest > 0 ? ' page-tab--live' : '');
  testTab.title = 'Controlo directo de canais DMX';
  testTab.innerHTML = '<span class="dmx-tab-dot"></span>DMX' +
    (nTest > 0 ? `<span class="dmx-tab-count">${nTest}</span>` : '');
  testTab.addEventListener('click', () => { state.playPageId = TEST_TAB_ID; renderPlay(); });
  tabsEl.appendChild(testTab);

  const grid = document.getElementById('play-scenes');
  if (state.playPageId === TEST_TAB_ID) {
    renderTestPanel(grid);
    return;
  }
  grid.classList.remove('scene-grid--test');
  delete grid.dataset.mode;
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

// ------------------------------------------------------------------ Teste de canais
// Independente da configuração: escolhe-se universo + canais e um nível. O
// servidor preserva o resto do universo (ao vivo) e os canais só se libertam
// à mão.

const testForm = { universe: '1', channels: '', pct: 100, view: 'channels' };
let testLastSend = 0;

// "1, 5, 10-20" -> [1, 5, 10, 11, ..., 20]
function parseChannelSpec(text) {
  const tokens = String(text).split(/[\s,;]+/).filter(Boolean);
  if (tokens.length === 0) return { error: 'Indica os canais (ex.: 1, 5, 10-20).' };
  const set = new Set();
  for (const t of tokens) {
    const m = t.match(/^(\d+)(?:-(\d+))?$/);
    if (!m) return { error: `"${t}" não é um canal nem um intervalo válido.` };
    const a = Number(m[1]);
    const b = m[2] !== undefined ? Number(m[2]) : a;
    if (a < 1 || b > 512 || a > b) return { error: `"${t}" está fora de 1–512.` };
    for (let ch = a; ch <= b; ch++) set.add(ch);
  }
  return { channels: [...set].sort((x, y) => x - y) };
}

function compressRanges(chans) {
  const out = [];
  for (let i = 0; i < chans.length; i++) {
    const start = chans[i];
    while (i + 1 < chans.length && chans[i + 1] === chans[i] + 1) i++;
    out.push(start === chans[i] ? `${start}` : `${start}–${chans[i]}`);
  }
  return out.join(', ');
}

function pctFromValue(v) { return Math.round((v / 255) * 100); }
function valueFromPct(p) { return Math.round((p / 100) * 255); }

function readTestInputs() {
  const universe = Math.round(Number(document.getElementById('test-universe').value));
  if (!Number.isFinite(universe) || universe < 1 || universe > 63999) return { error: 'Universo inválido (1–63999).' };
  const parsed = parseChannelSpec(document.getElementById('test-channels').value);
  if (parsed.error) return parsed;
  return { universe, channels: parsed.channels };
}

function setTestMsg(text, isError) {
  const el = document.getElementById('test-msg');
  if (!el) return;
  el.textContent = text || '';
  el.classList.toggle('test-msg--error', !!isError);
}

async function sendTest(pct, { quiet } = {}) {
  const inp = readTestInputs();
  if (inp.error) { if (!quiet) setTestMsg(inp.error, true); return; }
  try {
    const flash = pct === 'flash';
    state.status = await api.post('/api/test', { universe: inp.universe, channels: inp.channels, value: flash ? 'flash' : valueFromPct(pct) });
    setTestMsg(`U${inp.universe} · ${compressRanges(inp.channels)} → ${flash ? 'FLASH (0↔100%, 1 s)' : pct + '%'}`);
    renderPlay();
  } catch (e) {
    setTestMsg('Erro: ' + e.message, true);
  }
}

async function releaseTest(body) {
  try {
    state.status = await api.post('/api/test/release', body);
    renderPlay();
  } catch (e) {
    setTestMsg('Erro: ' + e.message, true);
  }
}

function setTestLevel(pct) {
  testForm.pct = pct;
  const fader = document.getElementById('test-level');
  if (fader) {
    fader.style.setProperty('--level', pct / 100);
    fader.setAttribute('aria-valuenow', pct);
  }
  const outEl = document.getElementById('test-level-out');
  if (outEl) outEl.textContent = `${pct}%`;
  document.querySelectorAll('[data-test-pct]').forEach((b) => {
    b.classList.toggle('active', Number(b.dataset.testPct) === pct);
  });
}

function renderTestPanel(grid) {
  // Construir o painel só uma vez: o polling de 1s volta a chamar
  // renderPlay(), e reconstruir apagaria o que se está a escrever.
  if (grid.dataset.mode !== 'test') {
    grid.dataset.mode = 'test';
    grid.classList.add('scene-grid--test');
    grid.innerHTML = `
      <div class="test-panel panel">
        <header class="test-head">
          <div class="test-head-row">
            <h3 class="test-title"><span class="dmx-tab-dot"></span>DMX</h3>
            <div class="dmx-seg" role="tablist">
              <button type="button" data-dmx-view="channels">Canais</button>
              <button type="button" data-dmx-view="fixtures">Máquinas</button>
            </div>
          </div>
          <p class="test-sub">Controlo directo. O resto do universo continua a passar (consola e cenas); o que mexeres aqui fica preso até libertares.</p>
        </header>
        <div id="dmx-fixtures" class="fx-root"></div>
        <div id="dmx-channels" class="test-body">
          <section class="test-console" aria-label="Nível">
            <div class="test-fader-col">
              <output id="test-level-out" class="test-level-out"></output>
              <div id="test-level" class="test-vfader" role="slider" tabindex="0"
                   aria-label="Nível" aria-valuemin="0" aria-valuemax="100">
                <div class="test-vfader-fill"></div>
                <div class="test-vfader-knob"></div>
              </div>
            </div>
            <div class="test-quick">
              <button type="button" id="test-flash" class="btn test-flash-btn" title="Alterna 0↔100% a cada segundo">Flash</button>
              <button type="button" class="btn" data-test-pct="100">Full</button>
              <button type="button" class="btn" data-test-pct="90">90</button>
              <button type="button" class="btn" data-test-pct="80">80</button>
              <button type="button" class="btn" data-test-pct="70">70</button>
              <button type="button" class="btn" data-test-pct="60">60</button>
              <button type="button" class="btn" data-test-pct="50">50</button>
              <button type="button" class="btn" data-test-pct="40">40</button>
              <button type="button" class="btn" data-test-pct="30">30</button>
              <button type="button" class="btn" data-test-pct="20">20</button>
              <button type="button" class="btn" data-test-pct="10">10</button>
              <button type="button" class="btn" data-test-pct="0">0</button>
            </div>
          </section>
          <section class="test-side">
            <div class="test-card">
              <div class="test-row">
                <label class="field test-field-universe"><span>Universo</span>
                  <input id="test-universe" type="number" min="1" max="63999" inputmode="numeric" /></label>
                <label class="field test-field-channels"><span>Canais <em>ex.: 1, 5, 10-20</em></span>
                  <input id="test-channels" type="text" inputmode="text" autocomplete="off" placeholder="1, 5, 10-20" /></label>
              </div>
              <div class="test-actions">
                <button type="button" id="test-apply" class="btn btn--accent">Aplicar</button>
                <button type="button" id="test-release-these" class="btn">Libertar estes</button>
              </div>
              <p id="test-msg" class="test-msg"></p>
            </div>
            <div class="test-card test-card--active">
              <div class="test-card-head">
                <h4 class="test-card-title">Canais activos</h4>
                <button type="button" id="test-release-all" class="btn btn--sm btn--danger">Libertar tudo</button>
              </div>
              <div id="test-active" class="test-active"></div>
            </div>
          </section>
        </div>
      </div>`;

    grid.querySelectorAll('[data-dmx-view]').forEach((b) => {
      b.addEventListener('click', () => { testForm.view = b.dataset.dmxView; renderPlay(); });
    });

    const uniEl = document.getElementById('test-universe');
    const chEl = document.getElementById('test-channels');
    uniEl.value = testForm.universe;
    chEl.value = testForm.channels;
    setTestLevel(testForm.pct);
    uniEl.addEventListener('input', () => { testForm.universe = uniEl.value; });
    chEl.addEventListener('input', () => { testForm.channels = chEl.value; });
    chEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') sendTest(testForm.pct); });

    const fader = document.getElementById('test-level');
    // Arrastar o fader aplica logo (com limite de ritmo) — é assim que se
    // testa um dimmer; ao largar envia o valor final.
    const pctAt = (clientY) => {
      const r = fader.getBoundingClientRect();
      const frac = 1 - (clientY - r.top) / r.height;
      return Math.round(Math.min(1, Math.max(0, frac)) * 100);
    };
    const liveSend = () => {
      const now = Date.now();
      if (now - testLastSend < LEVEL_THROTTLE_MS) return;
      testLastSend = now;
      sendTest(testForm.pct, { quiet: true });
    };
    fader.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      fader.setPointerCapture(e.pointerId);
      fader.classList.add('dragging');
      pointerBusy = true;
      setTestLevel(pctAt(e.clientY));
      liveSend();
    });
    fader.addEventListener('pointermove', (e) => {
      if (!fader.hasPointerCapture(e.pointerId)) return;
      setTestLevel(pctAt(e.clientY));
      liveSend();
    });
    const endDrag = (e) => {
      if (!fader.classList.contains('dragging')) return;
      fader.classList.remove('dragging');
      pointerBusy = false;
      if (fader.hasPointerCapture(e.pointerId)) fader.releasePointerCapture(e.pointerId);
      sendTest(testForm.pct);
    };
    fader.addEventListener('pointerup', endDrag);
    fader.addEventListener('pointercancel', endDrag);
    fader.addEventListener('keydown', (e) => {
      const step = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1, PageUp: 10, PageDown: -10 }[e.key];
      if (step === undefined) return;
      e.preventDefault();
      setTestLevel(Math.min(100, Math.max(0, testForm.pct + step)));
      liveSend();
    });
    fader.addEventListener('keyup', (e) => {
      if (['ArrowUp', 'ArrowRight', 'ArrowDown', 'ArrowLeft', 'PageUp', 'PageDown'].includes(e.key)) sendTest(testForm.pct);
    });

    document.getElementById('test-flash').addEventListener('click', () => sendTest('flash'));
    grid.querySelectorAll('[data-test-pct]').forEach((b) => {
      b.addEventListener('click', () => {
        const pct = Number(b.dataset.testPct);
        setTestLevel(pct);
        sendTest(pct);
      });
    });
    document.getElementById('test-apply').addEventListener('click', () => sendTest(testForm.pct));
    document.getElementById('test-release-these').addEventListener('click', () => {
      const inp = readTestInputs();
      if (inp.error) { setTestMsg(inp.error, true); return; }
      releaseTest({ universe: inp.universe, channels: inp.channels });
      setTestMsg(`Libertados U${inp.universe} · ${compressRanges(inp.channels)}`);
    });
    document.getElementById('test-release-all').addEventListener('click', () => {
      releaseTest({});
      setTestMsg('Todos os canais foram libertados.');
    });
  }

  // Lista "Em teste" (actualiza a cada ronda do polling)
  // Canais / Aparelhos
  grid.querySelectorAll('[data-dmx-view]').forEach((b) => b.classList.toggle('active', b.dataset.dmxView === testForm.view));
  document.getElementById('dmx-channels').hidden = testForm.view !== 'channels';
  const fxRoot = document.getElementById('dmx-fixtures');
  fxRoot.hidden = testForm.view !== 'fixtures';
  if (testForm.view === 'fixtures' && window.renderFixtures) window.renderFixtures(fxRoot);

  const activeEl = document.getElementById('test-active');
  const test = state.status.test || {};

  // Botão Flash pisca enquanto houver canais em flash, na mesma fase que o
  // servidor (segundo par do relógio = aceso). O atraso negativo põe a
  // animação CSS de 2 s no ponto certo do ciclo.
  const flashBtn = document.getElementById('test-flash');
  const anyFlash = Object.values(test).some((m) => Object.values(m).includes('flash'));
  if (anyFlash && !flashBtn.classList.contains('flashing')) {
    flashBtn.style.animationDelay = `-${Date.now() % 2000}ms`;
    flashBtn.classList.add('flashing');
  } else if (!anyFlash) {
    flashBtn.classList.remove('flashing');
  }
  const universes = Object.keys(test).map(Number).sort((a, b) => a - b);
  document.getElementById('test-release-all').disabled = universes.length === 0;
  if (universes.length === 0) {
    activeEl.innerHTML = '<p class="panel-hint">Nenhum canal activo.</p>';
    return;
  }
  activeEl.innerHTML = '';
  for (const u of universes) {
    // Agrupar por nível: "1–3, 7 @ 100%"
    const byValue = new Map();
    for (const [ch, v] of Object.entries(test[u])) {
      if (!byValue.has(v)) byValue.set(v, []);
      byValue.get(v).push(Number(ch));
    }
    const groups = [...byValue.entries()]
      .sort((a, b) => (b[0] === 'flash' ? 256 : b[0]) - (a[0] === 'flash' ? 256 : a[0]))
      .map(([v, chans]) => `${compressRanges(chans.sort((x, y) => x - y))} @ ${v === 'flash' ? 'FLASH' : pctFromValue(v) + '%'}`);

    const row = document.createElement('div');
    row.className = 'test-active-row';
    row.innerHTML = `<span class="test-active-uni">U${u}</span><span class="test-active-chans">${escapeHtml(groups.join(' · '))}</span>`;
    const edit = document.createElement('button');
    edit.type = 'button';
    edit.className = 'btn btn--sm';
    edit.textContent = 'Editar';
    edit.title = 'Carregar este universo e canais no formulário';
    edit.addEventListener('click', () => {
      testForm.universe = String(u);
      testForm.channels = compressRanges(Object.keys(test[u]).map(Number).sort((x, y) => x - y)).replace(/–/g, '-');
      document.getElementById('test-universe').value = testForm.universe;
      document.getElementById('test-channels').value = testForm.channels;
      const vals = Object.values(test[u]);
      const nums = vals.filter((v) => v !== 'flash');
      if (nums.length) setTestLevel(pctFromValue(Math.max(...nums)));
    });
    const rel = document.createElement('button');
    rel.type = 'button';
    rel.className = 'btn btn--sm btn--danger';
    rel.textContent = 'Libertar';
    rel.addEventListener('click', () => releaseTest({ universe: u }));
    row.appendChild(edit);
    row.appendChild(rel);
    activeEl.appendChild(row);
  }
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
