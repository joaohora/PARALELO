// PARALELO — servidor sACN
// npm install express cors sacn

const express = require('express');
const cors = require('cors');
const { Sender, Receiver } = require('sacn');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Uma falha de rede num universo (ex: interface mal configurada) não pode
// derrubar o controlador a meio de um espectáculo.
process.on('uncaughtException', (err) => {
  console.error('⚠️  Erro não tratado (ignorado para manter o servidor vivo):', err.message);
});

const VERSION = '1.0.0';
const PUBLISH_DATE = '2026-08-30';
const PORT = 8888;

const CONFIG_PATH = path.join(__dirname, 'data', 'config.json');

// ---------------------------------------------------------------------------
// Config (persistido em disco)
// ---------------------------------------------------------------------------

let config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));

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
const liveState = new Map(); // universe -> {channel:value} (última leitura externa)
const subscribedUniverses = new Set();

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
  return { ...base, ...layerMerged };
}

// Envia (ou liberta) o estado composto de um universo. Chamar sempre que
// activeLayers/preserveBase desse universo mudarem.
function pushUniverse(universe) {
  const layers = activeLayers.get(universe);
  const hasLayers = layers && layers.size > 0;
  const hasBase = preserveBase.has(universe);

  if (!hasLayers && !hasBase) {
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

function activateScene(sceneId) {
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

  for (const u of affectedUniverses(scene)) {
    subscribeReceiver(u);

    if (scene.preserveOthers) {
      preserveActiveCount.set(u, (preserveActiveCount.get(u) || 0) + 1);
      if (!preserveBase.has(u)) {
        preserveBase.set(u, { ...(liveState.get(u) || {}) });
      }
    }

    if (!activeLayers.has(u)) activeLayers.set(u, new Map());
    activeLayers.get(u).set(sceneId, scene.channels[u]);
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
}

createReceiver();

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

const app = express();
app.use(express.json());
app.use(cors());

app.get('/api/version', (_req, res) => {
  res.json({ version: VERSION, date: PUBLISH_DATE });
});

app.get('/api/config', (_req, res) => {
  res.json(config);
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
  for (const u of activeLayers.keys()) universes[u] = composeUniverseOutput(u);
  return { activeScenes: [...activeSceneIds], universes };
}

app.get('/api/status', (_req, res) => {
  res.json(statusPayload());
});

app.get('/api/live/:universe', async (req, res) => {
  const universe = Math.round(Number(req.params.universe));
  if (!Number.isFinite(universe) || universe < 1 || universe > 63999) {
    return res.status(400).json({ erro: 'Universo inválido' });
  }
  const firstSubscribe = !subscribedUniverses.has(universe);
  subscribeReceiver(universe);
  // Na primeira subscrição a um universo ainda não vimos nenhum pacote —
  // dar um instante ao Receiver para apanhar pelo menos um frame.
  if (firstSubscribe) await new Promise((r) => setTimeout(r, 350));

  const state = liveState.get(universe) || {};
  const nonZero = {};
  for (const [ch, val] of Object.entries(state)) {
    if (val > 0) nonZero[ch] = val;
  }
  res.json({ universe, channels: nonZero });
});

// --- Interface web estática ---
app.use(express.static(path.join(__dirname, 'public')));

app.listen(PORT, '0.0.0.0', () => {
  console.log(`🎛️  PARALELO v${VERSION} — http://0.0.0.0:${PORT}`);
});
