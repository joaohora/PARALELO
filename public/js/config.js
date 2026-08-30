// PARALELO — vista Config: dispositivo, páginas, cenários, editor de canais.

let draft = null; // cenário em edição no modal
let captureResults = {}; // universe -> {channel:value} devolvido pelo servidor

function deepClone(obj) { return JSON.parse(JSON.stringify(obj)); }

function getConfigPage() {
  if (!state.config) return null;
  return state.config.pages.find((p) => p.id === state.configPageId) || null;
}

// ------------------------------------------------------------- Render raiz

function renderConfig() {
  renderDevicePanel();
  renderPageList();

  const pages = state.config.pages;
  if (!state.configPageId || !pages.find((p) => p.id === state.configPageId)) {
    state.configPageId = pages[0]?.id || null;
  }
  renderPageEditor();
}

function renderDevicePanel() {
  const d = state.config.device;
  document.getElementById('device-priority').value = d.priority;
  document.getElementById('device-iface').value = d.iface;
  document.getElementById('device-sourcename').value = d.sourceName;
}

function renderPageList() {
  const ul = document.getElementById('page-list');
  ul.innerHTML = '';
  [...state.config.pages].sort((a, b) => a.order - b.order).forEach((page) => {
    const li = document.createElement('li');
    li.className = 'page-list-item' + (page.id === state.configPageId ? ' active' : '');
    li.innerHTML = `<span>${escapeHtml(page.name)}</span><span class="badge">${page.scenes.length} cenário(s)${page.exclusive ? ' · excl.' : ''}</span>`;
    li.addEventListener('click', () => { state.configPageId = page.id; renderPageEditor(); renderPageList(); });
    ul.appendChild(li);
  });
}

function renderPageEditor() {
  const page = getConfigPage();
  const editor = document.getElementById('page-editor');
  const empty = document.getElementById('config-empty');

  if (!page) {
    editor.classList.add('hidden');
    empty.classList.remove('hidden');
    return;
  }
  editor.classList.remove('hidden');
  empty.classList.add('hidden');

  document.getElementById('page-name').value = page.name;
  document.getElementById('page-exclusive').checked = !!page.exclusive;

  const list = document.getElementById('scene-list');
  list.innerHTML = '';
  [...page.scenes].sort((a, b) => a.order - b.order).forEach((scene) => {
    const universes = Object.keys(scene.channels).length;
    const channels = Object.values(scene.channels).reduce((n, m) => n + Object.keys(m).length, 0);
    const card = document.createElement('div');
    card.className = 'scene-card';
    card.innerHTML = `<h4>${escapeHtml(scene.name)}</h4>` +
      `<div class="meta">${universes} universo(s) · ${channels} canal(is)${scene.preserveOthers ? ' · preserva' : ''}</div>`;
    card.addEventListener('click', () => openSceneModal(scene));
    list.appendChild(card);
  });
}

// ------------------------------------------------------------- Dispositivo

document.getElementById('device-save').addEventListener('click', async () => {
  await api.put('/api/device', {
    priority: Number(document.getElementById('device-priority').value),
    iface: document.getElementById('device-iface').value.trim(),
    sourceName: document.getElementById('device-sourcename').value.trim(),
  });
  await loadConfig();
  renderConfig();
});

// ------------------------------------------------------------------ Páginas

document.getElementById('page-add').addEventListener('click', async () => {
  const page = await api.post('/api/pages', { name: 'Nova Página', exclusive: false });
  await loadConfig();
  state.configPageId = page.id;
  renderConfig();
});

document.getElementById('page-name').addEventListener('blur', async (e) => {
  const page = getConfigPage();
  if (!page || page.name === e.target.value) return;
  await api.put(`/api/pages/${page.id}`, { name: e.target.value });
  await loadConfig();
  renderConfig();
});

document.getElementById('page-exclusive').addEventListener('change', async (e) => {
  const page = getConfigPage();
  if (!page) return;
  await api.put(`/api/pages/${page.id}`, { exclusive: e.target.checked });
  await loadConfig();
  renderConfig();
});

document.getElementById('page-delete').addEventListener('click', async () => {
  const page = getConfigPage();
  if (!page) return;
  if (!confirm(`Apagar a página "${page.name}" e todos os seus cenários?`)) return;
  await api.del(`/api/pages/${page.id}`);
  state.configPageId = null;
  await loadConfig();
  renderConfig();
});

// ------------------------------------------------------------------ Cenas

document.getElementById('scene-add').addEventListener('click', async () => {
  const page = getConfigPage();
  if (!page) return;
  const scene = await api.post(`/api/pages/${page.id}/scenes`, { name: 'Novo Cenário' });
  await loadConfig();
  renderPageEditor();
  const created = getConfigPage().scenes.find((s) => s.id === scene.id);
  openSceneModal(created);
});

// -------------------------------------------------------- Editor de cenário

function openSceneModal(scene) {
  draft = deepClone(scene);
  captureResults = {};
  document.getElementById('scene-name').value = draft.name;
  document.getElementById('scene-preserve').checked = !!draft.preserveOthers;
  renderUniverseBlocks();
  document.getElementById('scene-modal').classList.remove('hidden');
}

function closeSceneModal() {
  draft = null;
  document.getElementById('scene-modal').classList.add('hidden');
}

document.getElementById('scene-modal-close').addEventListener('click', closeSceneModal);

document.getElementById('universe-add').addEventListener('click', () => {
  if (!draft) return;
  let u = 1;
  while (draft.channels[u] !== undefined) u++;
  draft.channels[u] = {};
  renderUniverseBlocks();
});

document.getElementById('scene-delete').addEventListener('click', async () => {
  if (!draft) return;
  if (!confirm(`Apagar o cenário "${draft.name}"?`)) return;
  await api.del(`/api/scenes/${draft.id}`);
  closeSceneModal();
  await loadConfig();
  renderPageEditor();
});

document.getElementById('scene-save').addEventListener('click', async () => {
  if (!draft) return;
  await api.put(`/api/scenes/${draft.id}`, {
    name: document.getElementById('scene-name').value.trim() || 'Cenário',
    preserveOthers: document.getElementById('scene-preserve').checked,
    channels: draft.channels,
  });
  closeSceneModal();
  await loadConfig();
  renderPageEditor();
});

// --------------------------------------------------------- Blocos de universo

function renderUniverseBlocks() {
  const wrap = document.getElementById('universe-blocks');
  wrap.innerHTML = '';

  Object.keys(draft.channels).sort((a, b) => Number(a) - Number(b)).forEach((universeKey) => {
    const channels = draft.channels[universeKey];
    const block = document.createElement('div');
    block.className = 'universe-block';
    block.dataset.universe = universeKey;

    const head = document.createElement('div');
    head.className = 'universe-block-head';
    head.innerHTML =
      `<span class="u-label">Universo</span>` +
      `<input type="number" class="u-number" min="1" max="63999" value="${universeKey}" data-universe-old="${universeKey}" />` +
      `<span class="spacer"></span>` +
      `<button class="btn btn--sm capture-btn" data-universe="${universeKey}">Capturar ao vivo</button>` +
      `<button class="icon-btn u-remove" data-universe="${universeKey}" title="Remover universo">✕</button>`;
    block.appendChild(head);

    const captureHolder = document.createElement('div');
    captureHolder.className = 'capture-holder';
    if (captureResults[universeKey]) {
      captureHolder.appendChild(buildCapturePanel(universeKey, captureResults[universeKey]));
    }
    block.appendChild(captureHolder);

    Object.keys(channels).sort((a, b) => Number(a) - Number(b)).forEach((chKey) => {
      block.appendChild(buildChannelRow(universeKey, chKey, channels[chKey]));
    });

    const addChannelBtn = document.createElement('button');
    addChannelBtn.className = 'btn btn--ghost btn--sm ch-add';
    addChannelBtn.dataset.universe = universeKey;
    addChannelBtn.textContent = '+ Canal';
    block.appendChild(addChannelBtn);

    wrap.appendChild(block);
  });
}

function buildChannelRow(universeKey, chKey, value) {
  const row = document.createElement('div');
  row.className = 'channel-row';
  row.dataset.universe = universeKey;
  row.dataset.channelOld = chKey;
  row.innerHTML =
    `<input type="number" class="ch-number" min="1" max="512" value="${chKey}" />` +
    `<input type="range" class="ch-value-range" min="0" max="255" value="${value}" />` +
    `<input type="number" class="ch-value-num" min="0" max="255" value="${value}" />` +
    `<button class="ch-remove" title="Remover canal">✕</button>`;
  return row;
}

function buildCapturePanel(universeKey, channels) {
  const panel = document.createElement('div');
  panel.className = 'capture-panel';
  const entries = Object.entries(channels);
  if (!entries.length) {
    panel.innerHTML = '<div class="meta">Sem canais activos detectados neste universo.</div>';
    return panel;
  }
  const list = document.createElement('div');
  list.className = 'capture-list';
  entries.forEach(([ch, val]) => {
    const chip = document.createElement('label');
    chip.className = 'capture-chip';
    chip.innerHTML = `<input type="checkbox" checked data-ch="${ch}" data-val="${val}" /> CH ${ch} = ${val}`;
    list.appendChild(chip);
  });
  panel.appendChild(list);
  const importBtn = document.createElement('button');
  importBtn.className = 'btn btn--accent btn--sm capture-import';
  importBtn.dataset.universe = universeKey;
  importBtn.textContent = 'Importar seleccionados';
  panel.appendChild(importBtn);
  return panel;
}

// -------------------------------------------------- Delegação de eventos

document.getElementById('universe-blocks').addEventListener('input', (e) => {
  if (!draft) return;
  if (e.target.classList.contains('ch-value-num') || e.target.classList.contains('ch-value-range')) {
    const row = e.target.closest('.channel-row');
    const u = row.dataset.universe;
    const ch = row.dataset.channelOld;
    let val = Math.max(0, Math.min(255, Math.round(Number(e.target.value) || 0)));
    draft.channels[u][ch] = val;
    const num = row.querySelector('.ch-value-num');
    const range = row.querySelector('.ch-value-range');
    num.value = val;
    range.value = val;
  }
});

document.getElementById('universe-blocks').addEventListener('change', (e) => {
  if (!draft) return;

  if (e.target.classList.contains('u-number')) {
    const oldKey = e.target.dataset.universeOld;
    let newKey = Math.max(1, Math.min(63999, Math.round(Number(e.target.value) || 1)));
    if (String(newKey) === oldKey) return;
    if (draft.channels[newKey]) {
      Object.assign(draft.channels[newKey], draft.channels[oldKey]);
    } else {
      draft.channels[newKey] = draft.channels[oldKey];
    }
    delete draft.channels[oldKey];
    renderUniverseBlocks();
    return;
  }

  if (e.target.classList.contains('ch-number')) {
    const row = e.target.closest('.channel-row');
    const u = row.dataset.universe;
    const oldCh = row.dataset.channelOld;
    let newCh = Math.max(1, Math.min(512, Math.round(Number(e.target.value) || 1)));
    const val = draft.channels[u][oldCh];
    delete draft.channels[u][oldCh];
    draft.channels[u][newCh] = val;
    renderUniverseBlocks();
  }
});

document.getElementById('universe-blocks').addEventListener('click', async (e) => {
  if (!draft) return;

  if (e.target.classList.contains('u-remove')) {
    delete draft.channels[e.target.dataset.universe];
    renderUniverseBlocks();
    return;
  }

  if (e.target.classList.contains('ch-remove')) {
    const row = e.target.closest('.channel-row');
    delete draft.channels[row.dataset.universe][row.dataset.channelOld];
    renderUniverseBlocks();
    return;
  }

  if (e.target.classList.contains('ch-add')) {
    const u = e.target.dataset.universe;
    let ch = 1;
    while (draft.channels[u][ch] !== undefined) ch++;
    draft.channels[u][ch] = 0;
    renderUniverseBlocks();
    return;
  }

  if (e.target.classList.contains('capture-btn')) {
    const u = e.target.dataset.universe;
    e.target.disabled = true;
    try {
      const res = await api.get(`/api/live/${u}`);
      captureResults[u] = res.channels;
      renderUniverseBlocks();
    } finally {
      e.target.disabled = false;
    }
    return;
  }

  if (e.target.classList.contains('capture-import')) {
    const u = e.target.dataset.universe;
    const panel = e.target.closest('.capture-panel');
    panel.querySelectorAll('input[type="checkbox"]:checked').forEach((cb) => {
      draft.channels[u][cb.dataset.ch] = Number(cb.dataset.val);
    });
    delete captureResults[u];
    renderUniverseBlocks();
  }
});

window.renderConfig = renderConfig;
