// PARALELO — vista Config: dispositivo, páginas, cenários, editor de canais.

let draft = null; // cenário em edição no modal

function deepClone(obj) { return JSON.parse(JSON.stringify(obj)); }

// -------------------------------------------------- Identificar / Solo

// Fábrica genérica para os dois botões de teste ao vivo (👁 identificar,
// S solo): mesma mecânica de toggle + endpoint, só muda o estilo e o texto.
function makeLiveTestControl({ endpoint, cssClass, activeClass, label, title }) {
  const active = new Set(); // "universe:channel"

  async function toggle(universe, channel, btn) {
    const key = `${universe}:${channel}`;
    const isActive = active.has(key);
    try {
      await api.post(`${endpoint}/${universe}/${channel}`, { active: !isActive });
      if (isActive) active.delete(key); else active.add(key);
      if (btn) btn.classList.toggle(activeClass, !isActive);
    } catch (e) { /* ignore */ }
  }

  async function stopAll() {
    const keys = [...active];
    active.clear();
    await Promise.all(keys.map((key) => {
      const [u, ch] = key.split(':');
      return api.post(`${endpoint}/${u}/${ch}`, { active: false }).catch(() => {});
    }));
  }

  function buildButton(universe, channel) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = cssClass;
    btn.title = title;
    btn.textContent = label;
    if (active.has(`${universe}:${channel}`)) btn.classList.add(activeClass);
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      toggle(universe, channel, btn);
    });
    return btn;
  }

  return { buildButton, stopAll };
}

const identifyControl = makeLiveTestControl({
  endpoint: '/api/identify',
  cssClass: 'eye-btn',
  activeClass: 'blinking',
  label: '👁',
  title: 'Identificar (piscar este canal)',
});

const soloControl = makeLiveTestControl({
  endpoint: '/api/solo',
  cssClass: 'solo-btn',
  activeClass: 'soloing',
  label: 'S',
  title: 'Solo (isola este canal, apaga o resto do universo)',
});

function buildIdentifyButton(universe, channel) { return identifyControl.buildButton(universe, channel); }
function buildSoloButton(universe, channel) { return soloControl.buildButton(universe, channel); }

async function stopAllLiveTests() {
  await Promise.all([identifyControl.stopAll(), soloControl.stopAll()]);
}

function patchLabel(universeKey, chKey) {
  const entry = state.config.patch?.[universeKey]?.[chKey];
  if (!entry) return '';
  return [entry.space, entry.device].filter(Boolean).join(' · ');
}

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
  document.getElementById('device-port').value = d.port;
  document.getElementById('device-sourcename').value = d.sourceName;
  populateIfaceSelect(d.iface);
  renderWebserverPanel();
  renderUpdateNetworkPanel();
}

async function populateIfaceSelect(selected) {
  const select = document.getElementById('device-iface');
  let interfaces = [];
  try {
    const res = await api.get('/api/network-interfaces');
    interfaces = res.interfaces;
  } catch (e) { /* mantém a lista anterior em caso de falha */ }

  select.innerHTML = '';

  // A interface guardada pode já não existir nesta máquina (ex: configurada
  // noutro computador) — mostra-a sempre para não perder o valor gravado.
  if (selected && !interfaces.some((i) => i.address === selected)) {
    const opt = document.createElement('option');
    opt.value = selected;
    opt.textContent = `(guardado) ${selected}`;
    select.appendChild(opt);
  }

  interfaces.forEach((i) => {
    const opt = document.createElement('option');
    opt.value = i.address;
    opt.textContent = `${i.name} — ${i.address}`;
    select.appendChild(opt);
  });

  if (!select.options.length) {
    select.innerHTML = '<option value="">Nenhuma interface de rede encontrada</option>';
  }

  select.value = selected || '';
}

document.getElementById('device-iface-refresh').addEventListener('click', () => {
  populateIfaceSelect(document.getElementById('device-iface').value);
});

document.getElementById('device-save').addEventListener('click', async () => {
  const btn = document.getElementById('device-save');
  const resultEl = document.getElementById('device-save-result');
  btn.disabled = true;
  resultEl.classList.add('hidden');
  try {
    await api.put('/api/device', {
      priority: Number(document.getElementById('device-priority').value),
      iface: document.getElementById('device-iface').value.trim(),
      port: Number(document.getElementById('device-port').value) || undefined,
      sourceName: document.getElementById('device-sourcename').value.trim(),
    });
    await loadConfig();
    renderDevicePanel();
    resultEl.textContent = 'Guardado.';
  } catch (e) {
    resultEl.textContent = 'Erro ao guardar: ' + e.message;
  } finally {
    resultEl.classList.remove('hidden');
    btn.disabled = false;
  }
});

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
      `<div class="meta">${universes} universo(s) · ${channels} canal(is)${scene.preserveOthers ? ' · preserva' : ''}${scene.dimmable ? ' · fader' : ''}</div>`;
    card.addEventListener('click', () => openSceneModal(scene));
    list.appendChild(card);
  });
}

// ------------------------------------------------------------- Dispositivo

// ------------------------------------------------------------ Servidor web

async function renderWebserverPanel() {
  const w = state.config.webserver || {};
  document.getElementById('webserver-mode').value = w.mode || 'all';
  document.getElementById('webserver-port').value = w.port || 8888;
  document.getElementById('webserver-password').value = '';
  document.getElementById('webserver-clear-password').checked = false;
  document.getElementById('webserver-password-hint').textContent = w.hasPassword ? '(já guardada — deixa em branco para manter)' : '';
  await refreshWebserverStatus();
}

async function refreshWebserverStatus() {
  const el = document.getElementById('webserver-addresses');
  try {
    const res = await api.get('/api/webserver/status');
    el.textContent = res.addresses.length ? res.addresses.map((a) => `http://${a}`).join(', ') : '—';
  } catch (e) {
    el.textContent = '—';
  }
}

document.getElementById('webserver-save').addEventListener('click', async () => {
  const btn = document.getElementById('webserver-save');
  const resultEl = document.getElementById('webserver-save-result');
  btn.disabled = true;
  resultEl.classList.add('hidden');
  try {
    await api.put('/api/webserver', {
      mode: document.getElementById('webserver-mode').value,
      port: Number(document.getElementById('webserver-port').value) || undefined,
      password: document.getElementById('webserver-password').value,
      clearPassword: document.getElementById('webserver-clear-password').checked,
    });
    await loadConfig();
    renderWebserverPanel();
    resultEl.textContent = 'Guardado.';
  } catch (e) {
    resultEl.textContent = 'Erro ao guardar: ' + e.message;
  } finally {
    resultEl.classList.remove('hidden');
    btn.disabled = false;
  }
});

// ------------------------------------------------------ Rede de actualização

let updateDevicesCache = []; // [{device, type, state}] — última lista lida do nmcli

async function renderUpdateNetworkPanel() {
  const net = state.config.updateNetwork || {};
  document.getElementById('update-mode').value = net.mode || 'dhcp';
  document.getElementById('update-static-ip').value = net.staticIp || '';
  document.getElementById('update-static-mask').value = net.staticMask || '';
  document.getElementById('update-static-gateway').value = net.staticGateway || '';
  document.getElementById('update-static-dns').value = net.staticDns || '';

  // A password nunca volta do servidor — o campo fica sempre em branco;
  // uma dica mostra se já há uma guardada.
  document.getElementById('update-password').value = '';
  document.getElementById('update-password-hint').textContent = net.hasPassword ? '(já guardada — deixa em branco para manter)' : '';

  const ssidSelect = document.getElementById('update-ssid');
  ssidSelect.innerHTML = '<option value="">— escolher —</option>';
  if (net.ssid) {
    const opt = document.createElement('option');
    opt.value = net.ssid;
    opt.textContent = `(guardado) ${net.ssid}`;
    ssidSelect.appendChild(opt);
    ssidSelect.value = net.ssid;
  }

  toggleUpdateStaticFields();
  await populateUpdateDevices(net.iface);
}

function toggleUpdateStaticFields() {
  const isStatic = document.getElementById('update-mode').value === 'static';
  document.getElementById('update-static-fields').classList.toggle('hidden', !isStatic);
}

function toggleUpdateWifiFields() {
  const selected = document.getElementById('update-iface').value;
  const dev = updateDevicesCache.find((d) => d.device === selected);
  document.getElementById('update-wifi-fields').classList.toggle('hidden', dev?.type !== 'wifi');
}

document.getElementById('update-mode').addEventListener('change', toggleUpdateStaticFields);
document.getElementById('update-iface').addEventListener('change', toggleUpdateWifiFields);

async function populateUpdateDevices(selected) {
  const select = document.getElementById('update-iface');
  const unavailableNote = document.getElementById('update-unavailable');
  select.innerHTML = '<option value="">— nenhum —</option>';

  let res = { available: false, devices: [] };
  try {
    res = await api.get('/api/network/devices');
  } catch (e) { /* mantém "indisponível" */ }

  updateDevicesCache = res.devices || [];
  unavailableNote.classList.toggle('hidden', res.available !== false);

  updateDevicesCache.forEach((d) => {
    const opt = document.createElement('option');
    opt.value = d.device;
    opt.textContent = `${d.device} (${d.type}${d.state ? ', ' + d.state : ''})`;
    select.appendChild(opt);
  });

  if (selected && !updateDevicesCache.some((d) => d.device === selected)) {
    const opt = document.createElement('option');
    opt.value = selected;
    opt.textContent = `(guardado) ${selected}`;
    select.appendChild(opt);
  }

  select.value = selected || '';
  toggleUpdateWifiFields();
}

document.getElementById('update-devices-refresh').addEventListener('click', () => {
  populateUpdateDevices(document.getElementById('update-iface').value);
});

document.getElementById('update-scan').addEventListener('click', async () => {
  const device = document.getElementById('update-iface').value;
  if (!device) { alert('Escolhe primeiro um interface Wi-Fi.'); return; }

  const btn = document.getElementById('update-scan');
  const ssidSelect = document.getElementById('update-ssid');
  btn.disabled = true;
  try {
    const res = await api.get(`/api/network/wifi-scan?device=${encodeURIComponent(device)}`);
    const current = ssidSelect.value;
    ssidSelect.innerHTML = '<option value="">— escolher —</option>';
    res.networks.forEach((n) => {
      const opt = document.createElement('option');
      opt.value = n.ssid;
      opt.textContent = `${n.ssid} (${n.signal}%${n.security ? ', ' + n.security : ''})`;
      ssidSelect.appendChild(opt);
    });
    if (current && ![...ssidSelect.options].some((o) => o.value === current)) {
      const opt = document.createElement('option');
      opt.value = current;
      opt.textContent = `(guardado) ${current}`;
      ssidSelect.appendChild(opt);
    }
    ssidSelect.value = current;
  } catch (e) {
    alert('Falha ao procurar redes: ' + e.message);
  } finally {
    btn.disabled = false;
  }
});

document.getElementById('update-network-save').addEventListener('click', async () => {
  const btn = document.getElementById('update-network-save');
  const resultEl = document.getElementById('update-network-result');
  btn.disabled = true;
  resultEl.classList.add('hidden');
  try {
    const res = await api.put('/api/update-network', {
      iface: document.getElementById('update-iface').value,
      mode: document.getElementById('update-mode').value,
      ssid: document.getElementById('update-ssid').value,
      password: document.getElementById('update-password').value,
      staticIp: document.getElementById('update-static-ip').value.trim(),
      staticMask: document.getElementById('update-static-mask').value.trim(),
      staticGateway: document.getElementById('update-static-gateway').value.trim(),
      staticDns: document.getElementById('update-static-dns').value.trim(),
    });
    await loadConfig();
    renderUpdateNetworkPanel();
    refreshWebserverStatus();

    let text = 'Guardado.';
    if (res.applied) text += ' Aplicado com sucesso.';
    else if (res.applyError) text += ' ' + res.applyError;
    resultEl.textContent = text;
  } catch (e) {
    resultEl.textContent = 'Erro ao guardar: ' + e.message;
  } finally {
    resultEl.classList.remove('hidden');
    btn.disabled = false;
  }
});

document.getElementById('system-update').addEventListener('click', async () => {
  if (!confirm('Isto vai buscar a última versão ao GitHub, aplicá-la e reiniciar a app. A ligação pode cair por instantes durante o reinício. Continuar?')) return;

  const btn = document.getElementById('system-update');
  const resultEl = document.getElementById('system-update-result');
  btn.disabled = true;
  resultEl.classList.remove('hidden');
  resultEl.textContent = 'A actualizar… (a descarregar do GitHub, aguarda)';
  try {
    const res = await api.post('/api/system/update', {});
    resultEl.textContent = (res.mensagem || 'Actualizado.') + ' A confirmar nova versão…';
    // A app está a reiniciar: sondar a versão até voltar a responder.
    let confirmed = false;
    for (let i = 0; i < 15; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      try {
        const v = await api.get('/api/version');
        resultEl.textContent = `Actualizado para v${v.version} · ${v.date}. Pronto.`;
        const footer = document.getElementById('footer-version');
        if (footer) footer.textContent = `PARALELO v${v.version} · ${v.date}`;
        confirmed = true;
        break;
      } catch (_) { /* ainda a reiniciar */ }
    }
    if (!confirmed) resultEl.textContent = 'Actualizado e a reiniciar. Recarrega a página dentro de momentos.';
  } catch (e) {
    resultEl.textContent = 'Erro ao actualizar: ' + e.message;
  } finally {
    btn.disabled = false;
  }
});

// -------------------------------------------------------- Cópia de segurança

document.getElementById('backup-restore-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = ''; // permite voltar a escolher o mesmo ficheiro depois
  if (!file) return;

  const proceed = confirm(
    `Isto substitui as páginas, cenários e canais actuais pelo conteúdo de "${file.name}". A configuração actual fica guardada como salvaguarda no servidor antes de ser substituída. Continuar?`
  );
  if (!proceed) return;

  const includeNetwork = confirm(
    'Também queres substituir as definições de rede (servidor sACN, servidor web, rede de actualização) pelas guardadas no ficheiro?\n\nOK = substituir também as redes.\nCancelar = manter as definições de rede actuais, só trazer páginas/cenários/canais.'
  );

  const resultEl = document.getElementById('backup-restore-result');
  resultEl.classList.add('hidden');

  try {
    const base64 = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result.split(',')[1]);
      reader.onerror = () => reject(reader.error || new Error('Falha a ler o ficheiro'));
      reader.readAsDataURL(file);
    });

    const res = await api.post('/api/backup/restore', { data: base64, includeNetwork });
    await loadConfig();
    state.configPageId = null;
    renderConfig();
    let text = `Restaurado: ${res.pages} página(s), ${res.scenes} cenário(s), ${res.channels} valor(es) de canal.`;
    if (res.missingSheets?.length) text += ` Sem folha correspondente (sem valores): ${res.missingSheets.join(', ')}.`;
    if (includeNetwork) {
      text += res.networkApplied ? ' Redes substituídas e aplicadas.' : ` Redes substituídas. ${res.networkApplyError || ''}`;
    } else {
      text += ' Definições de rede mantidas.';
    }
    resultEl.textContent = text;
  } catch (err) {
    resultEl.textContent = 'Erro ao restaurar: ' + err.message;
  } finally {
    resultEl.classList.remove('hidden');
  }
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
  document.getElementById('scene-name').value = draft.name;
  document.getElementById('scene-preserve').checked = !!draft.preserveOthers;
  document.getElementById('scene-dimmable').checked = !!draft.dimmable;
  document.getElementById('scene-capture-panel').innerHTML = '';
  document.getElementById('scene-capture-extra').value = '';
  renderUniverseBlocks();
  document.getElementById('scene-modal').classList.remove('hidden');
}

function closeSceneModal() {
  draft = null;
  document.getElementById('scene-modal').classList.add('hidden');
  stopCaptureAutoRefresh();
  stopAllLiveTests(); // não deixar canais a piscar ou em solo depois de sair do editor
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
    dimmable: document.getElementById('scene-dimmable').checked,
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
      `<button class="icon-btn u-remove" data-universe="${universeKey}" title="Remover universo">✕</button>`;
    block.appendChild(head);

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
  const label = patchLabel(universeKey, chKey);
  row.innerHTML =
    `<input type="number" class="ch-number" min="1" max="512" value="${chKey}" />` +
    `<input type="range" class="ch-value-range" min="0" max="255" value="${value}" />` +
    `<input type="number" class="ch-value-num" min="0" max="255" value="${value}" />`;
  row.appendChild(buildIdentifyButton(Number(universeKey), Number(chKey)));
  row.appendChild(buildSoloButton(Number(universeKey), Number(chKey)));
  const removeBtn = document.createElement('button');
  removeBtn.className = 'ch-remove';
  removeBtn.title = 'Remover canal';
  removeBtn.textContent = '✕';
  row.appendChild(removeBtn);

  const labelInput = document.createElement('input');
  labelInput.type = 'text';
  labelInput.className = 'ch-patch-label';
  labelInput.placeholder = '+ etiqueta (Space · Device)';
  labelInput.value = label;
  labelInput.title = 'Clica para editar';
  row.appendChild(labelInput);

  return row;
}

// ------------------------------------------------------- Captura ao vivo
//
// Continua a actualizar sozinha (não é uma fotografia única): um valor que
// acabaste de mudar no teu equipamento pode não ter chegado ainda no exacto
// instante em que clicaste — em vez de teres de voltar a clicar, o painel
// vai buscar de novo a cada segundo até fechares o cenário ou importares.

let captureRefreshTimer = null;
let lastCaptureSig = '';
const captureSelections = new Map(); // "u:ch" -> boolean (mantém a tua escolha entre actualizações)

function stopCaptureAutoRefresh() {
  if (captureRefreshTimer) {
    clearInterval(captureRefreshTimer);
    captureRefreshTimer = null;
  }
  const btn = document.getElementById('scene-capture');
  if (btn) { btn.textContent = 'Capturar ao vivo (todos os universos)'; btn.classList.remove('capture-live-active'); }
}

async function refreshCapturePanel() {
  if (!draft) { stopCaptureAutoRefresh(); return; }
  const extraInput = document.getElementById('scene-capture-extra');
  const extras = new Set(Object.keys(draft.channels).map(Number));
  if (extraInput.value) extras.add(Number(extraInput.value));
  try {
    const res = await api.get(`/api/live?extra=${[...extras].join(',')}`);
    // Só redesenha se algo mudou — evita o painel a "piscar" e não perde o
    // hover/foco nos botões a cada segundo.
    const sig = JSON.stringify([res.universes, res.sources]);
    if (sig === lastCaptureSig) return;
    lastCaptureSig = sig;
    renderCapturePanel(res.universes, res.sources || {});
  } catch (e) { /* falha isolada — a próxima ronda tenta outra vez */ }
}

document.getElementById('scene-capture').addEventListener('click', () => {
  if (!draft) return;
  if (captureRefreshTimer) { stopCaptureAutoRefresh(); return; } // 2º clique pára

  captureSelections.clear();
  lastCaptureSig = '';
  const btn = document.getElementById('scene-capture');
  btn.textContent = '● A vigiar ao vivo… (clica para parar)';
  btn.classList.add('capture-live-active');
  refreshCapturePanel();
  captureRefreshTimer = setInterval(refreshCapturePanel, 1000);
});

function renderCapturePanel(universes, sources = {}) {
  const container = document.getElementById('scene-capture-panel');
  const universeKeys = Object.keys(universes).sort((a, b) => Number(a) - Number(b));
  const sourcesHtml = (u) => {
    const list = sources[u] || [];
    if (!list.length) return '';
    return `<span class="capture-sources">` + list.map((s) =>
      `<span class="capture-source${s.active ? '' : ' capture-source--idle'}" title="${s.active ? 'Em uso (prioridade mais alta)' : 'Ignorada: há uma fonte com prioridade mais alta'}">${escapeHtml(s.name || '?')} · P${s.priority}</span>`
    ).join('') + `</span>`;
  };

  if (!universeKeys.length) {
    container.innerHTML = '<p class="capture-empty">Nenhum canal activo detectado ainda — a continuar a vigiar…</p>';
    return;
  }

  const wrap = document.createElement('div');
  wrap.className = 'capture-panel';

  universeKeys.forEach((u) => {
    const group = document.createElement('div');
    group.className = 'capture-universe-group';
    group.innerHTML = `<div class="capture-universe-title">Universo ${u}${sourcesHtml(u)}</div>`;
    const list = document.createElement('div');
    list.className = 'capture-list';
    Object.entries(universes[u])
      .sort((a, b) => Number(a[0]) - Number(b[0]))
      .forEach(([ch, val]) => {
        const key = `${u}:${ch}`;
        if (!captureSelections.has(key)) captureSelections.set(key, true); // seleccionado por omissão
        const checked = captureSelections.get(key);

        const label = patchLabel(u, ch);
        const inputId = `cap-${u}-${ch}`;
        const chip = document.createElement('div');
        chip.className = 'capture-chip';
        chip.innerHTML =
          `<input type="checkbox" ${checked ? 'checked' : ''} id="${inputId}" data-u="${u}" data-ch="${ch}" data-val="${val}" />` +
          `<label for="${inputId}">CH ${ch} = ${val}${label ? ` <span class="capture-chip-label">${escapeHtml(label)}</span>` : ''}</label>`;
        chip.appendChild(buildIdentifyButton(Number(u), Number(ch)));
        chip.appendChild(buildSoloButton(Number(u), Number(ch)));
        list.appendChild(chip);
      });
    group.appendChild(list);
    wrap.appendChild(group);
  });

  const importBtn = document.createElement('button');
  importBtn.id = 'scene-capture-import';
  importBtn.className = 'btn btn--accent btn--sm';
  importBtn.textContent = 'Importar seleccionados';
  wrap.appendChild(importBtn);

  container.innerHTML = '';
  container.appendChild(wrap);
}

document.getElementById('scene-capture-panel').addEventListener('change', (e) => {
  if (!e.target.matches('input[type="checkbox"][data-u]')) return;
  captureSelections.set(`${e.target.dataset.u}:${e.target.dataset.ch}`, e.target.checked);
});

document.getElementById('scene-capture-panel').addEventListener('click', (e) => {
  if (!draft || e.target.id !== 'scene-capture-import') return;
  const panel = document.getElementById('scene-capture-panel');
  panel.querySelectorAll('input[type="checkbox"]:checked').forEach((cb) => {
    const u = cb.dataset.u;
    const ch = cb.dataset.ch;
    if (!draft.channels[u]) draft.channels[u] = {};
    draft.channels[u][ch] = Number(cb.dataset.val);
  });
  stopCaptureAutoRefresh();
  captureSelections.clear();
  panel.innerHTML = '';
  renderUniverseBlocks();
});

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
    return;
  }

  if (e.target.classList.contains('ch-patch-label')) {
    const row = e.target.closest('.channel-row');
    const u = Number(row.dataset.universe);
    const ch = Number(row.dataset.channelOld);
    const [space, device] = e.target.value.split('·').map((s) => (s || '').trim());
    api.put(`/api/patch/${u}/${ch}`, { space: space || '', device: device || '' })
      .then(() => loadConfig())
      .catch(() => {});
  }
});

document.getElementById('universe-blocks').addEventListener('click', (e) => {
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
  }
});

window.renderConfig = renderConfig;
