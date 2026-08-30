// PARALELO — servidor sACN
// npm install express cors sacn

const express = require('express');
const cors = require('cors');
const { Sender, Receiver } = require('sacn');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

// Uma falha de rede num universo (ex: interface mal configurada) não pode
// derrubar o controlador a meio de um espectáculo.
process.on('uncaughtException', (err) => {
  console.error('⚠️  Erro não tratado (ignorado para manter o servidor vivo):', err.message);
});

// Número de versão e data de publicação: editar em version.json.
const { version: VERSION, date: PUBLISH_DATE } = JSON.parse(fs.readFileSync(path.join(__dirname, 'version.json'), 'utf8'));
const PORT = 8888;

const CONFIG_PATH = path.join(__dirname, 'data', 'config.json');

// ---------------------------------------------------------------------------
// Config (persistido em disco)
// ---------------------------------------------------------------------------

let config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
if (!config.patch) config.patch = {}; // universe -> channel -> {space, device}, importado do Excel

function persistConfig() {
  const tmp = CONFIG_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2));
  fs.renameSync(tmp, CONFIG_PATH);
}

function findScene(sceneId) {
  for (const page of config.pages) {
    const scene = page.scenes.find((s) => s.id === sceneId);
    if (scene) return { page, scene };
  }
  return null;
}

function findPage(pageId) {
  return config.pages.find((p) => p.id === pageId) || null;
}

// ---------------------------------------------------------------------------
// Motor sACN
// ---------------------------------------------------------------------------

const senders = new Map(); // universe -> Sender
const universeIntervals = new Map(); // universe -> Timeout
const activeLayers = new Map(); // universe -> Map<sceneId, {channel:value}>
const preserveBase = new Map(); // universe -> {channel:value} (snapshot)
const preserveActiveCount = new Map(); // universe -> nº de cenas preserve activas
const activeSceneIds = new Set();
const sceneLevels = new Map(); // sceneId -> nível 0-1 (fader "premir e segurar")
const liveState = new Map(); // universe -> {channel:value} (última leitura externa)
const subscribedUniverses = new Set();

// --- Identificar ("olho"): pisca um canal 0↔255 a 1Hz, independente de
// qualquer cena, para se saber que máquina física corresponde a um canal.
const identifyChannels = new Map(); // universe -> Set<channel>
const identifyTimeouts = new Map(); // "universe:channel" -> Timeout (paragem automática de segurança)
const IDENTIFY_AUTO_STOP_MS = 60000;
let blinkPhase = false;
let blinkTimer = null;

// --- Solo ("S"): apaga TODO o resto do universo e deixa só o(s) canal(is)
// isolado(s) a 255 fixo — para não haver dúvidas de qual é a máquina.
const soloChannels = new Map(); // universe -> Set<channel>
const soloTimeouts = new Map(); // "universe:channel" -> Timeout (paragem automática de segurança)
const SOLO_AUTO_STOP_MS = 60000;

let receiver;

function createReceiver() {
  receiver = new Receiver({ iface: config.device.iface, reuseAddr: true });
  receiver.on('packet', (pkt) => {
    if (pkt.sourceName === config.device.sourceName) return; // ignora o nosso próprio tráfego
    const u = pkt.universe;
    if (!liveState.has(u)) liveState.set(u, {});
    const store = liveState.get(u);
    const payload = pkt.payload;
    for (const ch of Object.keys(payload)) {
      // A biblioteca sacn descodifica sempre em escala 0-100; convertemos
      // de volta para 0-255 para manter tudo internamente em raw DMX.
      store[ch] = Math.max(0, Math.min(255, Math.round(payload[ch] * 2.55)));
    }
  });
  receiver.on('error', (err) => console.error('Receiver sACN:', err.message));
  for (const u of subscribedUniverses) {
    try { receiver.addUniverse(u); } catch (e) { /* já subscrito */ }
  }
}

function subscribeReceiver(universe) {
  if (subscribedUniverses.has(universe)) return;
  subscribedUniverses.add(universe);
  try { receiver.addUniverse(universe); } catch (e) { /* ignora */ }
}

function getSender(universe) {
  if (!senders.has(universe)) {
    const sender = new Sender({ universe, reuseAddr: true, iface: config.device.iface });
    sender.on('error', (err) => console.error(`Sender U${universe}:`, err.message));
    senders.set(universe, sender);
  }
  return senders.get(universe);
}

function resetNetwork() {
  for (const s of senders.values()) { try { s.close(); } catch (e) { /* ignore */ } }
  senders.clear();
  if (receiver) { try { receiver.close(); } catch (e) { /* ignore */ } }
  createReceiver();
}

function composeUniverseOutput(universe) {
  const idSet = identifyChannels.get(universe);
  const soloSet = soloChannels.get(universe);

  // Solo apaga tudo o resto do universo — a mensagem sACN só leva os
  // canais isolados (qualquer canal omitido do payload é enviado como 0
  // pela biblioteca), por isso basta não incluir a base/cenas.
  if (soloSet && soloSet.size > 0) {
    const out = {};
    for (const ch of soloSet) out[ch] = 255;
    if (idSet) for (const ch of idSet) out[ch] = blinkPhase ? 255 : 0;
    return out;
  }

  // A base (snapshot "ao vivo" para cenas com preserveOthers) só preenche os
  // canais que NENHUMA cena activa configura. Entre cenas activas que
  // configuram o mesmo canal, aplica-se HTP — mas uma cena configurada
  // vence sempre a base, mesmo que o valor da base seja mais alto.
  const base = preserveBase.get(universe) || {};
  const layerMerged = {};
  const layers = activeLayers.get(universe);
  if (layers) {
    for (const chMap of layers.values()) {
      for (const [ch, val] of Object.entries(chMap)) {
        if (layerMerged[ch] === undefined || val > layerMerged[ch]) layerMerged[ch] = val;
      }
    }
  }
  const out = { ...base, ...layerMerged };

  // "Identificar" tem sempre a última palavra: força o canal a piscar
  // 0↔255 por cima de tudo o resto, para o operador o distinguir mesmo que
  // já esteja aceso por uma cena.
  if (idSet) {
    for (const ch of idSet) out[ch] = blinkPhase ? 255 : 0;
  }

  return out;
}

// Envia (ou liberta) o estado composto de um universo. Chamar sempre que
// activeLayers/preserveBase/identify/solo desse universo mudarem.
function pushUniverse(universe) {
  const layers = activeLayers.get(universe);
  const hasLayers = layers && layers.size > 0;
  const hasBase = preserveBase.has(universe);
  const hasIdentify = (identifyChannels.get(universe)?.size || 0) > 0;
  const hasSolo = (soloChannels.get(universe)?.size || 0) > 0;

  if (!hasLayers && !hasBase && !hasIdentify && !hasSolo) {
    if (universeIntervals.has(universe)) {
      clearInterval(universeIntervals.get(universe));
      universeIntervals.delete(universe);
    }
    activeLayers.delete(universe);
    const s = senders.get(universe);
    if (s) { s.close(); senders.delete(universe); }
    return;
  }

  const send = () => {
    const sender = getSender(universe);
    sender.send({
      payload: composeUniverseOutput(universe),
      priority: config.device.priority,
      sourceName: config.device.sourceName,
      useRawDmxValues: true,
    });
  };
  send();
  if (!universeIntervals.has(universe)) {
    universeIntervals.set(universe, setInterval(send, 1000));
  }
}

function affectedUniverses(scene) {
  return Object.keys(scene.channels).map(Number);
}

function scaleChannels(chMap, level) {
  const out = {};
  for (const [ch, val] of Object.entries(chMap)) {
    out[ch] = Math.max(0, Math.min(255, Math.round(val * level)));
  }
  return out;
}

function activateScene(sceneId, level = 1) {
  const found = findScene(sceneId);
  if (!found) return;
  const { page, scene } = found;

  if (page.exclusive) {
    for (const other of page.scenes) {
      if (other.id !== sceneId && activeSceneIds.has(other.id)) {
        deactivateScene(other.id);
      }
    }
  }

  if (activeSceneIds.has(sceneId)) return;

  sceneLevels.set(sceneId, level);

  for (const u of affectedUniverses(scene)) {
    subscribeReceiver(u);

    if (scene.preserveOthers) {
      preserveActiveCount.set(u, (preserveActiveCount.get(u) || 0) + 1);
      if (!preserveBase.has(u)) {
        preserveBase.set(u, { ...(liveState.get(u) || {}) });
      }
    }

    if (!activeLayers.has(u)) activeLayers.set(u, new Map());
    activeLayers.get(u).set(sceneId, scaleChannels(scene.channels[u], level));
    pushUniverse(u);
  }

  activeSceneIds.add(sceneId);
}

function deactivateScene(sceneId) {
  const found = findScene(sceneId);
  if (!found) return;
  const { scene } = found;
  if (!activeSceneIds.has(sceneId)) return;

  for (const u of affectedUniverses(scene)) {
    activeLayers.get(u)?.delete(sceneId);

    if (scene.preserveOthers) {
      const c = (preserveActiveCount.get(u) || 1) - 1;
      if (c <= 0) {
        preserveActiveCount.delete(u);
        preserveBase.delete(u);
      } else {
        preserveActiveCount.set(u, c);
      }
    }

    pushUniverse(u);
  }

  activeSceneIds.delete(sceneId);
  sceneLevels.delete(sceneId);
}

// Ajusta o nível (0-1) de uma cena activa em tempo real — usado pelo gesto
// "premir e segurar" no Play. Se a cena ainda não estiver activa, activa-a
// já nesse nível (permite arrastar o fader a partir do momento em que
// ultrapassa os 2s de espera).
function setSceneLevel(sceneId, level) {
  const found = findScene(sceneId);
  if (!found) return;
  const { scene } = found;
  const clamped = Math.max(0, Math.min(1, level));

  if (!activeSceneIds.has(sceneId)) {
    activateScene(sceneId, clamped);
    return;
  }

  sceneLevels.set(sceneId, clamped);
  for (const u of affectedUniverses(scene)) {
    activeLayers.get(u)?.set(sceneId, scaleChannels(scene.channels[u], clamped));
    pushUniverse(u);
  }
}

function ensureBlinkTimer() {
  if (blinkTimer) return;
  blinkTimer = setInterval(() => {
    blinkPhase = !blinkPhase;
    for (const u of identifyChannels.keys()) pushUniverse(u);
  }, 500); // meia fase = 500ms -> ciclo completo de 1s
}

function stopBlinkTimerIfIdle() {
  if (identifyChannels.size === 0 && blinkTimer) {
    clearInterval(blinkTimer);
    blinkTimer = null;
  }
}

function startIdentify(universe, channel) {
  if (!identifyChannels.has(universe)) identifyChannels.set(universe, new Set());
  identifyChannels.get(universe).add(channel);
  ensureBlinkTimer();
  pushUniverse(universe);

  const key = `${universe}:${channel}`;
  clearTimeout(identifyTimeouts.get(key));
  identifyTimeouts.set(key, setTimeout(() => stopIdentify(universe, channel), IDENTIFY_AUTO_STOP_MS));
}

function stopIdentify(universe, channel) {
  const set = identifyChannels.get(universe);
  if (set) {
    set.delete(channel);
    if (set.size === 0) identifyChannels.delete(universe);
  }
  const key = `${universe}:${channel}`;
  clearTimeout(identifyTimeouts.get(key));
  identifyTimeouts.delete(key);
  stopBlinkTimerIfIdle();
  pushUniverse(universe);
}

function startSolo(universe, channel) {
  if (!soloChannels.has(universe)) soloChannels.set(universe, new Set());
  soloChannels.get(universe).add(channel);
  pushUniverse(universe);

  const key = `${universe}:${channel}`;
  clearTimeout(soloTimeouts.get(key));
  soloTimeouts.set(key, setTimeout(() => stopSolo(universe, channel), SOLO_AUTO_STOP_MS));
}

function stopSolo(universe, channel) {
  const set = soloChannels.get(universe);
  if (set) {
    set.delete(channel);
    if (set.size === 0) soloChannels.delete(universe);
  }
  const key = `${universe}:${channel}`;
  clearTimeout(soloTimeouts.get(key));
  soloTimeouts.delete(key);
  pushUniverse(universe);
}

createReceiver();

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

const app = express();
app.use(express.json({ limit: '15mb' })); // backups .xlsx chegam em base64 no corpo do pedido
app.use(cors());

app.get('/api/version', (_req, res) => {
  res.json({ version: VERSION, date: PUBLISH_DATE });
});

app.get('/api/config', (_req, res) => {
  res.json(config);
});

app.get('/api/network-interfaces', (_req, res) => {
  const nets = os.networkInterfaces();
  const list = [];
  for (const [name, addrs] of Object.entries(nets)) {
    for (const addr of addrs || []) {
      if (addr.family === 'IPv4' && !addr.internal) {
        list.push({ name, address: addr.address });
      }
    }
  }
  res.json({ interfaces: list });
});

app.put('/api/device', (req, res) => {
  const { priority, iface, sourceName } = req.body;
  const ifaceChanged = iface !== undefined && iface !== config.device.iface;

  if (priority !== undefined) config.device.priority = Math.max(1, Math.min(200, Number(priority)));
  if (iface !== undefined) config.device.iface = String(iface);
  if (sourceName !== undefined) config.device.sourceName = String(sourceName).slice(0, 63);

  persistConfig();

  if (ifaceChanged) resetNetwork();
  for (const u of new Set([...activeLayers.keys(), ...preserveBase.keys()])) pushUniverse(u);

  res.json(config.device);
});

// --- Páginas ---

app.post('/api/pages', (req, res) => {
  const page = {
    id: crypto.randomUUID(),
    name: req.body.name || 'Nova Página',
    exclusive: !!req.body.exclusive,
    order: config.pages.length,
    scenes: [],
  };
  config.pages.push(page);
  persistConfig();
  res.json(page);
});

app.put('/api/pages/:id', (req, res) => {
  const page = findPage(req.params.id);
  if (!page) return res.status(404).json({ erro: 'Página não encontrada' });
  if (req.body.name !== undefined) page.name = req.body.name;
  if (req.body.exclusive !== undefined) page.exclusive = !!req.body.exclusive;
  if (req.body.order !== undefined) page.order = Number(req.body.order);
  persistConfig();
  res.json(page);
});

app.delete('/api/pages/:id', (req, res) => {
  const page = findPage(req.params.id);
  if (!page) return res.status(404).json({ erro: 'Página não encontrada' });
  for (const scene of [...page.scenes]) deactivateScene(scene.id);
  config.pages = config.pages.filter((p) => p.id !== page.id);
  persistConfig();
  res.json({ status: 'ok' });
});

// --- Cenas ---

app.post('/api/pages/:pageId/scenes', (req, res) => {
  const page = findPage(req.params.pageId);
  if (!page) return res.status(404).json({ erro: 'Página não encontrada' });
  const scene = {
    id: crypto.randomUUID(),
    name: req.body.name || 'Novo Cenário',
    order: page.scenes.length,
    preserveOthers: !!req.body.preserveOthers,
    dimmable: !!req.body.dimmable,
    channels: {},
  };
  page.scenes.push(scene);
  persistConfig();
  res.json(scene);
});

app.put('/api/scenes/:id', (req, res) => {
  const found = findScene(req.params.id);
  if (!found) return res.status(404).json({ erro: 'Cenário não encontrado' });
  const { scene } = found;
  const wasActive = activeSceneIds.has(scene.id);
  if (wasActive) deactivateScene(scene.id);

  if (req.body.name !== undefined) scene.name = req.body.name;
  if (req.body.order !== undefined) scene.order = Number(req.body.order);
  if (req.body.preserveOthers !== undefined) scene.preserveOthers = !!req.body.preserveOthers;
  if (req.body.dimmable !== undefined) scene.dimmable = !!req.body.dimmable;
  if (req.body.channels !== undefined) scene.channels = sanitizeChannels(req.body.channels);

  persistConfig();
  if (wasActive) activateScene(scene.id);
  res.json(scene);
});

app.delete('/api/scenes/:id', (req, res) => {
  const found = findScene(req.params.id);
  if (!found) return res.status(404).json({ erro: 'Cenário não encontrado' });
  const { page, scene } = found;
  deactivateScene(scene.id);
  page.scenes = page.scenes.filter((s) => s.id !== scene.id);
  persistConfig();
  res.json({ status: 'ok' });
});

app.post('/api/scenes/:id/activate', (req, res) => {
  const found = findScene(req.params.id);
  if (!found) return res.status(404).json({ erro: 'Cenário não encontrado' });
  if (req.body.active) activateScene(found.scene.id);
  else deactivateScene(found.scene.id);
  res.json(statusPayload());
});

app.post('/api/scenes/:id/level', (req, res) => {
  const found = findScene(req.params.id);
  if (!found) return res.status(404).json({ erro: 'Cenário não encontrado' });
  const level = Number(req.body.level);
  if (!Number.isFinite(level)) return res.status(400).json({ erro: 'Nível inválido' });
  setSceneLevel(found.scene.id, level);
  res.json(statusPayload());
});

app.post('/api/identify/:universe/:channel', (req, res) => {
  const universe = Math.round(Number(req.params.universe));
  const channel = Math.round(Number(req.params.channel));
  if (!Number.isFinite(universe) || universe < 1 || universe > 63999) return res.status(400).json({ erro: 'Universo inválido' });
  if (!Number.isFinite(channel) || channel < 1 || channel > 512) return res.status(400).json({ erro: 'Canal inválido' });
  if (req.body.active) startIdentify(universe, channel);
  else stopIdentify(universe, channel);
  res.json(statusPayload());
});

app.post('/api/solo/:universe/:channel', (req, res) => {
  const universe = Math.round(Number(req.params.universe));
  const channel = Math.round(Number(req.params.channel));
  if (!Number.isFinite(universe) || universe < 1 || universe > 63999) return res.status(400).json({ erro: 'Universo inválido' });
  if (!Number.isFinite(channel) || channel < 1 || channel > 512) return res.status(400).json({ erro: 'Canal inválido' });
  if (req.body.active) startSolo(universe, channel);
  else stopSolo(universe, channel);
  res.json(statusPayload());
});

function sanitizeChannels(raw) {
  const out = {};
  for (const [universeStr, chans] of Object.entries(raw || {})) {
    const universe = Math.round(Number(universeStr));
    if (!Number.isFinite(universe) || universe < 1 || universe > 63999) continue;
    const chOut = {};
    for (const [chStr, val] of Object.entries(chans || {})) {
      const ch = Math.round(Number(chStr));
      if (!Number.isFinite(ch) || ch < 1 || ch > 512) continue;
      chOut[ch] = Math.max(0, Math.min(255, Math.round(Number(val))));
    }
    if (Object.keys(chOut).length) out[universe] = chOut;
  }
  return out;
}

// --- Estado / captura ao vivo ---

function statusPayload() {
  const universes = {};
  for (const u of new Set([...activeLayers.keys(), ...identifyChannels.keys(), ...soloChannels.keys()])) {
    universes[u] = composeUniverseOutput(u);
  }
  const identify = {};
  for (const [u, set] of identifyChannels) identify[u] = [...set];
  const solo = {};
  for (const [u, set] of soloChannels) solo[u] = [...set];
  return { activeScenes: [...activeSceneIds], levels: Object.fromEntries(sceneLevels), identify, solo, universes };
}

app.get('/api/status', (_req, res) => {
  res.json(statusPayload());
});

// Universos "conhecidos": referenciados por alguma cena, com patch (Excel)
// importado, ou já subscritos anteriormente — é isto que "todos os
// universos" varre por omissão, sem precisar de percorrer o espaço inteiro
// 1-63999. `extra` permite ao editor incluir universos que só existem no
// rascunho ainda por gravar (ex: um bloco "+ Universo" acabado de criar).
function knownUniverses(extra = []) {
  const set = new Set(subscribedUniverses);
  for (const page of config.pages) {
    for (const scene of page.scenes) {
      for (const u of Object.keys(scene.channels)) set.add(Number(u));
    }
  }
  for (const u of Object.keys(config.patch)) set.add(Number(u));
  for (const u of extra) {
    const n = Math.round(Number(u));
    if (Number.isFinite(n) && n >= 1 && n <= 63999) set.add(n);
  }
  return [...set];
}

app.get('/api/live', async (req, res) => {
  const extra = String(req.query.extra || '').split(',').filter(Boolean);
  const universes = knownUniverses(extra);
  const firstSubscribe = universes.filter((u) => !subscribedUniverses.has(u));
  for (const u of universes) subscribeReceiver(u);
  // Nos universos ainda não subscritos, dar um instante ao Receiver para
  // apanhar pelo menos um frame antes de responder.
  if (firstSubscribe.length) await new Promise((r) => setTimeout(r, 350));

  const result = {};
  for (const u of universes) {
    const st = liveState.get(u) || {};
    const nonZero = {};
    for (const [ch, val] of Object.entries(st)) {
      if (val > 0) nonZero[ch] = val;
    }
    if (Object.keys(nonZero).length) result[u] = nonZero;
  }
  res.json({ universes: result });
});

// ---------------------------------------------------------------------------
// Cópia de segurança (.xlsx) — backup/restauro completo da configuração,
// pensado para ser editável em qualquer folha de cálculo.
// ---------------------------------------------------------------------------

const BACKUP_RESERVED_SHEETS = new Set(['dispositivo', 'cenários', 'canais']);

// Nome de folha Excel válido (máx. 31 caracteres, sem \/?*[]:) e único no
// livro — usado para as folhas por página, uma vez que o nome da página é
// texto livre e pode colidir ou exceder os limites do Excel.
function uniqueSheetName(rawName, used) {
  let clean = (rawName || 'Página').toString().replace(/[\\/?*[\]:]/g, '-').trim().slice(0, 31);
  if (!clean) clean = 'Página';
  let candidate = clean;
  let n = 2;
  while (used.has(candidate.toLowerCase()) || BACKUP_RESERVED_SHEETS.has(candidate.toLowerCase())) {
    const suffix = ` (${n})`;
    candidate = clean.slice(0, 31 - suffix.length) + suffix;
    n++;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

function buildBackupWorkbook() {
  const XLSX = require('xlsx');
  const sortedPages = [...config.pages].sort((a, b) => a.order - b.order);

  const deviceRows = [
    { Campo: 'Prioridade sACN', Valor: config.device.priority },
    { Campo: 'Interface', Valor: config.device.iface },
    { Campo: 'Nome da fonte', Valor: config.device.sourceName },
  ];

  // --- Cenários: só metadados (uma linha por cenário) ---
  const sceneRows = [];
  sortedPages.forEach((page, pIdx) => {
    const scenes = [...page.scenes].sort((a, b) => a.order - b.order);
    scenes.forEach((scene, sIdx) => {
      sceneRows.push({
        'Página': page.name,
        'Página Ordem': pIdx,
        'Página Exclusiva': page.exclusive ? 'Sim' : 'Não',
        'Cenário': scene.name,
        'Cenário Ordem': sIdx,
        'Preservar Canais': scene.preserveOthers ? 'Sim' : 'Não',
        'Fader': scene.dimmable ? 'Sim' : 'Não',
      });
    });
  });

  // --- Canais: catálogo global Space/Device, independente de cenas ---
  const catalogRows = [];
  for (const [uStr, chans] of Object.entries(config.patch)) {
    for (const [chStr, entry] of Object.entries(chans)) {
      catalogRows.push({ Space: entry.space || '', Device: entry.device || '', Universo: Number(uStr), Channel: Number(chStr) });
    }
  }
  catalogRows.sort((a, b) => a.Universo - b.Universo || a.Channel - b.Channel);

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(deviceRows), 'Dispositivo');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(sceneRows), 'Cenários');
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.json_to_sheet(catalogRows.length ? catalogRows : [{ Space: '', Device: '', Universo: '', Channel: '' }]),
    'Canais'
  );

  // --- Uma folha por página, com os valores dos seus próprios cenários ---
  const usedSheetNames = new Set(['dispositivo', 'cenários', 'canais']);
  sortedPages.forEach((page) => {
    const scenes = [...page.scenes].sort((a, b) => a.order - b.order);

    const channelKeys = new Map(); // "u:c" -> {universe, channel}
    for (const scene of scenes) {
      for (const [u, chans] of Object.entries(scene.channels)) {
        for (const ch of Object.keys(chans)) channelKeys.set(`${u}:${ch}`, { universe: Number(u), channel: Number(ch) });
      }
    }

    const rows = [...channelKeys.values()]
      .sort((a, b) => a.universe - b.universe || a.channel - b.channel)
      .map(({ universe, channel }) => {
        const patchEntry = config.patch[universe]?.[channel] || {};
        const row = { Space: patchEntry.space || '', Device: patchEntry.device || '', Universo: universe, Channel: channel };
        for (const scene of scenes) {
          const v255 = scene.channels[universe]?.[channel];
          row[scene.name] = v255 === undefined ? '' : Math.round(v255 / 2.55);
        }
        return row;
      });

    const sheetRows = rows.length ? rows : [{ Space: '', Device: '', Universo: '', Channel: '' }];
    const sheetName = uniqueSheetName(page.name, usedSheetNames);
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(sheetRows), sheetName);
  });

  return wb;
}

app.get('/api/backup/download', (_req, res) => {
  const XLSX = require('xlsx');
  const buffer = XLSX.write(buildBackupWorkbook(), { type: 'buffer', bookType: 'xlsx' });

  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}h${pad(now.getMinutes())}`;
  const filename = `paralelo-backup-${stamp}.xlsx`;

  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(buffer);
});

function isTruthyCell(v) {
  return ['sim', 'true', '1', 'x', 'yes'].includes((v ?? '').toString().trim().toLowerCase());
}

function parseBackupWorkbook(buffer) {
  const XLSX = require('xlsx');
  let workbook;
  try {
    workbook = XLSX.read(buffer, { type: 'buffer' });
  } catch (e) {
    const err = new Error('Não consegui ler o ficheiro — não parece ser um .xlsx válido');
    err.status = 400;
    throw err;
  }

  const scenesSheet = workbook.Sheets['Cenários'];
  const channelsSheet = workbook.Sheets['Canais'];
  if (!scenesSheet || !channelsSheet) {
    const err = new Error('Ficheiro inválido: faltam as folhas "Cenários" e/ou "Canais"');
    err.status = 400;
    throw err;
  }

  const device = { ...config.device };
  const deviceSheet = workbook.Sheets['Dispositivo'];
  if (deviceSheet) {
    for (const row of XLSX.utils.sheet_to_json(deviceSheet, { defval: null })) {
      const campo = (row.Campo || '').toString().trim().toLowerCase();
      const valor = row.Valor;
      if (valor === null || valor === undefined || valor === '') continue;
      if (campo === 'prioridade sacn') device.priority = Math.max(1, Math.min(200, Math.round(Number(valor)) || config.device.priority));
      if (campo === 'interface') device.iface = String(valor).trim();
      if (campo === 'nome da fonte') device.sourceName = String(valor).trim().slice(0, 63);
    }
  }

  const pages = [];
  const pageByName = new Map(); // nome (lowercase) -> {page, sceneByName}
  for (const row of XLSX.utils.sheet_to_json(scenesSheet, { defval: null })) {
    const pageName = (row['Página'] || '').toString().trim();
    const sceneName = (row['Cenário'] || '').toString().trim();
    if (!pageName || !sceneName) continue;

    const pageKey = pageName.toLowerCase();
    if (!pageByName.has(pageKey)) {
      const page = {
        id: crypto.randomUUID(),
        name: pageName,
        exclusive: isTruthyCell(row['Página Exclusiva']),
        order: pages.length,
        scenes: [],
      };
      pages.push(page);
      pageByName.set(pageKey, { page, sceneByName: new Map() });
    }
    const entry = pageByName.get(pageKey);
    const scene = {
      id: crypto.randomUUID(),
      name: sceneName,
      order: entry.page.scenes.length,
      preserveOthers: isTruthyCell(row['Preservar Canais']),
      dimmable: isTruthyCell(row['Fader']),
      channels: {},
    };
    entry.page.scenes.push(scene);
    entry.sceneByName.set(sceneName.toLowerCase(), scene);
  }

  if (!pages.length) {
    const err = new Error('A folha "Cenários" não tem nenhuma linha válida (precisa de "Página" e "Cenário")');
    err.status = 400;
    throw err;
  }

  // --- Canais: catálogo global Space/Device ---
  const patch = {};
  for (const row of XLSX.utils.sheet_to_json(channelsSheet, { defval: null })) {
    const universe = Math.round(Number(row.Universo));
    const channel = Math.round(Number(row.Channel));
    if (!Number.isFinite(universe) || !Number.isFinite(channel) || universe < 1 || universe > 63999 || channel < 1 || channel > 512) continue;
    const space = (row.Space || '').toString().trim();
    const device_ = (row.Device || '').toString().trim();
    if (!space && !device_) continue;
    if (!patch[universe]) patch[universe] = {};
    patch[universe][channel] = { space, device: device_ };
  }

  // --- Uma folha por página, com os valores dos seus cenários ---
  const metaCols = new Set(['Space', 'Device', 'Universo', 'Channel']);
  const sheetNamesLower = new Map(); // nome de folha em minúsculas -> nome real
  for (const name of workbook.SheetNames) sheetNamesLower.set(name.toLowerCase(), name);

  const missingSheets = [];
  let channelCount = 0;

  for (const { page, sceneByName } of pageByName.values()) {
    const realSheetName = sheetNamesLower.get(page.name.toLowerCase());
    const pageSheet = realSheetName ? workbook.Sheets[realSheetName] : null;
    if (!pageSheet) {
      missingSheets.push(page.name);
      continue;
    }

    for (const row of XLSX.utils.sheet_to_json(pageSheet, { defval: null })) {
      const universe = Math.round(Number(row.Universo));
      const channel = Math.round(Number(row.Channel));
      if (!Number.isFinite(universe) || !Number.isFinite(channel) || universe < 1 || universe > 63999 || channel < 1 || channel > 512) continue;

      const space = (row.Space || '').toString().trim();
      const device_ = (row.Device || '').toString().trim();
      if (space || device_) {
        if (!patch[universe]) patch[universe] = {};
        patch[universe][channel] = { space, device: device_ };
      }

      for (const [header, val] of Object.entries(row)) {
        if (metaCols.has(header) || val === null || val === undefined || val === '') continue;
        const scene = sceneByName.get(header.trim().toLowerCase());
        if (!scene) continue; // coluna sem cena correspondente nesta página — ignorada
        const v100 = Number(val);
        if (!Number.isFinite(v100)) continue;
        if (!scene.channels[universe]) scene.channels[universe] = {};
        scene.channels[universe][channel] = Math.max(0, Math.min(255, Math.round(v100 * 2.55)));
        channelCount++;
      }
    }
  }

  const totalScenes = [...pageByName.values()].reduce((n, e) => n + e.page.scenes.length, 0);

  return {
    device,
    pages,
    patch,
    summary: { pages: pages.length, scenes: totalScenes, channels: channelCount, missingSheets },
  };
}

function applyBackupRestore(parsed) {
  // Desliga tudo o que estiver activo — os ids de cena vão todos mudar.
  for (const sceneId of [...activeSceneIds]) deactivateScene(sceneId);
  for (const [u, set] of [...identifyChannels]) for (const ch of [...set]) stopIdentify(u, ch);
  for (const [u, set] of [...soloChannels]) for (const ch of [...set]) stopSolo(u, ch);

  // Salvaguarda: guarda a configuração anterior antes de a substituir.
  try {
    const backupPath = path.join(__dirname, 'data', `config.antes-de-restauro-${Date.now()}.json`);
    fs.writeFileSync(backupPath, JSON.stringify(config, null, 2));
  } catch (e) { /* não bloqueia o restauro por causa disto */ }

  const ifaceChanged = parsed.device.iface !== config.device.iface;
  config.device = parsed.device;
  config.pages = parsed.pages;
  config.patch = parsed.patch;
  persistConfig();
  if (ifaceChanged) resetNetwork();
}

app.post('/api/backup/restore', (req, res) => {
  try {
    if (!req.body.data) return res.status(400).json({ erro: 'Nenhum ficheiro enviado' });
    const buffer = Buffer.from(req.body.data, 'base64');
    const parsed = parseBackupWorkbook(buffer);
    applyBackupRestore(parsed);
    res.json({ status: 'ok', ...parsed.summary });
  } catch (e) {
    res.status(e.status || 400).json({ erro: e.message });
  }
});

// Etiqueta Space/Device de um canal — normalmente vem do Excel, mas pode
// ser editada à mão aqui (ex: um canal que o Excel não cobria).
app.put('/api/patch/:universe/:channel', (req, res) => {
  const universe = Math.round(Number(req.params.universe));
  const channel = Math.round(Number(req.params.channel));
  if (!Number.isFinite(universe) || universe < 1 || universe > 63999) return res.status(400).json({ erro: 'Universo inválido' });
  if (!Number.isFinite(channel) || channel < 1 || channel > 512) return res.status(400).json({ erro: 'Canal inválido' });

  const space = (req.body.space || '').toString().trim();
  const device = (req.body.device || '').toString().trim();

  if (!space && !device) {
    if (config.patch[universe]) {
      delete config.patch[universe][channel];
      if (Object.keys(config.patch[universe]).length === 0) delete config.patch[universe];
    }
  } else {
    if (!config.patch[universe]) config.patch[universe] = {};
    config.patch[universe][channel] = { space, device };
  }

  persistConfig();
  res.json(config.patch[universe]?.[channel] || { space: '', device: '' });
});

// --- Interface web estática ---
app.use(express.static(path.join(__dirname, 'public')));

app.listen(PORT, '0.0.0.0', () => {
  console.log(`🎛️  PARALELO v${VERSION} — http://0.0.0.0:${PORT}`);
});
