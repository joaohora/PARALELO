// PARALELO — servidor sACN
// npm install express cors sacn

const express = require('express');
const cors = require('cors');
const { Sender, Receiver } = require('sacn');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { execFile } = require('child_process');
const execFileAsync = require('util').promisify(execFile);

// Uma falha de rede num universo (ex: interface mal configurada) não pode
// derrubar o controlador a meio de um espectáculo.
process.on('uncaughtException', (err) => {
  console.error('⚠️  Erro não tratado (ignorado para manter o servidor vivo):', err.message);
});

// Número de versão e data de publicação: editar em version.json.
const { version: VERSION, date: PUBLISH_DATE } = JSON.parse(fs.readFileSync(path.join(__dirname, 'version.json'), 'utf8'));

const CONFIG_PATH = path.join(__dirname, 'data', 'config.json');

// ---------------------------------------------------------------------------
// Config (persistido em disco)
// ---------------------------------------------------------------------------
//
// Três parcelas independentes, cada uma com o seu próprio interface de rede:
//  - device: servidor sACN (nome, prioridade, porta, interface)
//  - webserver: onde e com que password se acede à própria app
//  - updateNetwork: qual o interface com internet, para ir ao GitHub

let config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
if (!config.patch) config.patch = {}; // universe -> channel -> {space, device}, importado do Excel
if (!Array.isArray(config.fixtures)) config.fixtures = []; // aparelhos patchados: {id, name, type, mode, universe, address}
if (!config.device.port) config.device.port = 5568; // porta sACN por omissão

// Migração: versões anteriores guardavam tudo num único "network".
if (config.network && !config.updateNetwork) {
  config.updateNetwork = {
    iface: config.network.iface || '',
    mode: config.network.mode || 'dhcp',
    ssid: config.network.ssid || '',
    password: config.network.password || '',
    staticIp: config.network.staticIp || '',
    staticMask: config.network.staticMask || '',
    staticGateway: config.network.staticGateway || '',
    staticDns: config.network.staticDns || '',
  };
  delete config.network;
}
if (!config.updateNetwork) {
  config.updateNetwork = {
    iface: '',
    mode: 'dhcp', // 'dhcp' | 'static'
    ssid: '',
    password: '',
    staticIp: '',
    staticMask: '',
    staticGateway: '',
    staticDns: '',
  };
}
if (!config.webserver) {
  config.webserver = {
    mode: 'all', // 'sacn' | 'update' | 'all'
    port: 8888,
    password: '',
  };
}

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
// Estado externo POR FONTE: universe -> Map<cid, {name, priority, data, len, seenAt}>.
// Antes guardava-se um único estado por universo, que cada pacote de
// qualquer fonte sobrescrevia — com duas fontes no mesmo universo (consola
// principal + backup, fontes com prioridades diferentes, uma fonte a enviar
// zeros...) os valores saltavam de pacote para pacote e a captura nunca
// estabilizava. Agora faz-se o merge como um receptor sACN a sério: ganha a
// prioridade mais alta; entre fontes com a mesma prioridade, HTP.
const liveSources = new Map();
const LIVE_STATE_STALE_MS = 3000; // sem pacotes há mais tempo que isto = fonte desapareceu, não é "ao vivo"
const subscribedUniverses = new Set();

// Merge das fontes externas vivas de um universo: {canal: valor} com TODOS os
// canais transmitidos (incluindo zeros), ou null se nenhuma fonte está viva.
function liveMerged(universe) {
  const sources = liveSources.get(universe);
  if (!sources || !sources.size) return null;
  const now = Date.now();
  let top = -1;
  const alive = [];
  for (const [cid, src] of sources) {
    if (now - src.seenAt > LIVE_STATE_STALE_MS) { sources.delete(cid); continue; }
    alive.push(src);
    if (src.priority > top) top = src.priority;
  }
  if (!alive.length) return null;
  const out = {};
  for (const src of alive) {
    if (src.priority !== top) continue;
    for (let i = 0; i < src.len; i++) {
      const ch = i + 1;
      const v = src.data[i];
      if (out[ch] === undefined || v > out[ch]) out[ch] = v;
    }
  }
  return out;
}

// Estado externo actual de um universo, ou {} se a fonte parou de emitir
// (nenhum pacote recebido há mais de LIVE_STATE_STALE_MS) — evita "canais
// fantasma" que ficavam presos com o último valor visto para sempre.
function getLiveState(universe) {
  const raw = liveMerged(universe);
  if (!raw) return {};
  // Um canal a 0 tem exactamente o mesmo efeito que um canal ausente (o
  // envio final trata os dois da mesma forma) — filtrar aqui mantém as
  // fotografias (preservar canais, identificar, captura) leves e legíveis
  // em vez de arrastarem centenas de entradas a zero sem qualquer efeito.
  const out = {};
  for (const [ch, val] of Object.entries(raw)) {
    if (val > 0) out[ch] = val;
  }
  return out;
}

// --- Identificar ("olho"): pisca um canal 0↔255 a 1Hz, independente de
// qualquer cena, para se saber que máquina física corresponde a um canal.
// Ao contrário do Solo, PRESERVA tudo o resto do universo (lê o estado
// actual antes de começar a piscar), tal como uma cena com "preservar
// canais" — só o Solo é que apaga tudo o resto de propósito.
const identifyChannels = new Map(); // universe -> Set<channel>
const identifyBase = new Map(); // universe -> {channel:value} snapshot capturado ao começar a piscar
const identifyTimeouts = new Map(); // "universe:channel" -> Timeout (paragem automática de segurança)
const IDENTIFY_AUTO_STOP_MS = 60000;
let blinkPhase = false;
let blinkTimer = null;

// --- Solo ("S"): apaga TODO o resto do universo e deixa só o(s) canal(is)
// isolado(s) a 255 fixo — para não haver dúvidas de qual é a máquina.
const soloChannels = new Map(); // universe -> Set<channel>
const soloTimeouts = new Map(); // "universe:channel" -> Timeout (paragem automática de segurança)
const SOLO_AUTO_STOP_MS = 60000;

// --- Teste de canais (Play > TESTE): força os canais escolhidos a um nível,
// independente de qualquer página/cena. PRESERVA o resto do universo, e não
// com uma fotografia fixa: o que a consola (ou outra fonte externa) está a
// emitir continua a passar AO VIVO enquanto o teste dura, e as nossas cenas
// activas também. Se a fonte externa parar, mantém os últimos valores vistos
// (o PARALELO é o backup). Não se liberta sozinho — só à mão.
const testChannels = new Map(); // universe -> Map<channel, valor 0-255>
const testBase = new Map(); // universe -> últimos valores externos vistos
// Valor especial no testChannels: o canal alterna 0↔100% a cada segundo.
// A fase sai do relógio (segundo par = aceso) para a interface piscar em
// sincronia sem precisar de mais mensagens.
const TEST_FLASH = -1;
const testFlashOn = () => Math.floor(Date.now() / 1000) % 2 === 0;
const testLevel = (val) => (val === TEST_FLASH ? (testFlashOn() ? 255 : 0) : val);

let receiver;

function createReceiver() {
  receiver = new Receiver({ iface: config.device.iface, port: config.device.port, reuseAddr: true });
  receiver.on('packet', (pkt) => {
    if (pkt.sourceName === config.device.sourceName) return; // ignora o nosso próprio tráfego
    const u = pkt.universe;
    const cid = pkt.cid ? pkt.cid.toString('hex') : pkt.sourceName;
    if (!liveSources.has(u)) liveSources.set(u, new Map());
    const sources = liveSources.get(u);
    // Opções E1.31: 0x80 = Preview (não é para palco), 0x40 = Stream terminated.
    if (pkt.options & 0x40) { sources.delete(cid); return; }
    if (pkt.options & 0x80) return;
    let src = sources.get(cid);
    if (!src) {
      src = { name: pkt.sourceName, priority: 100, data: new Uint8Array(512), len: 0, seenAt: 0 };
      sources.set(cid, src);
    }
    src.priority = pkt.priority;
    src.seenAt = Date.now();
    const store = src.data;

    // pkt.payload (a versão "conveniente" da biblioteca) corta em silêncio
    // qualquer canal a 0 — não dá para distinguir "voltou a 0" de "nunca
    // foi enviado". Por isso lemos o buffer bruto do pacote directamente
    // (já em 0-255, sem a conversão de escala que o objectify() aplica),
    // que tem sempre TODOS os canais que a fonte transmitiu, incluindo os
    // que estão deliberadamente a 0 — é a única forma de um fader posto a
    // zero apagar o valor antigo em vez de o deixar preso para sempre.
    const buf = pkt.payloadAsBuffer;
    if (buf) {
      const n = Math.min(buf.length, 512);
      for (let i = 0; i < n; i++) store[i] = buf[i];
      src.len = n;
    } else {
      const payload = pkt.payload;
      store.fill(0);
      let n = 0;
      for (const ch of Object.keys(payload)) {
        const idx = Number(ch) - 1;
        if (idx < 0 || idx >= 512) continue;
        store[idx] = Math.max(0, Math.min(255, Math.round(payload[ch] * 2.55)));
        if (idx + 1 > n) n = idx + 1;
      }
      src.len = n;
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
    const sender = new Sender({ universe, reuseAddr: true, iface: config.device.iface, port: config.device.port });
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

// Base ao vivo para o teste de canais: o estado externo actual COMPLETO
// (incluindo canais a 0, para um canal que a consola baixou a zero não
// ficar preso no valor antigo). Enquanto a fonte externa emite, vai
// actualizando testBase; se parar, fica-se com os últimos valores vistos.
function testLiveBase(universe) {
  const merged = liveMerged(universe);
  if (merged) testBase.set(universe, merged);
  return testBase.get(universe) || {};
}

function composeUniverseOutput(universe) {
  const idSet = identifyChannels.get(universe);
  const soloSet = soloChannels.get(universe);
  const testMap = testChannels.get(universe);

  // Solo apaga tudo o resto do universo — a mensagem sACN só leva os
  // canais isolados (qualquer canal omitido do payload é enviado como 0
  // pela biblioteca), por isso basta não incluir a base/cenas.
  if (soloSet && soloSet.size > 0) {
    const out = {};
    for (const ch of soloSet) out[ch] = 255;
    if (testMap) for (const [ch, val] of testMap) out[ch] = testLevel(val);
    if (idSet) for (const ch of idSet) out[ch] = blinkPhase ? 255 : 0;
    return out;
  }

  // A base (snapshot "ao vivo" para cenas com preserveOthers, ou para o
  // "identificar" a piscar) só preenche os canais que NENHUMA cena activa
  // configura. Entre cenas activas que configuram o mesmo canal, aplica-se
  // HTP — mas uma cena configurada vence sempre a base, mesmo que o valor
  // da base seja mais alto.
  const base = {
    ...(preserveBase.get(universe) || {}),
    ...(identifyBase.get(universe) || {}),
    // Em teste, o estado externo ao vivo vence as fotografias antigas.
    ...(testMap && testMap.size > 0 ? testLiveBase(universe) : {}),
  };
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

  // Teste de canais: o nível escolhido vence a base e as cenas.
  if (testMap) {
    for (const [ch, val] of testMap) out[ch] = testLevel(val);
  }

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
  const hasTest = (testChannels.get(universe)?.size || 0) > 0;

  if (!hasLayers && !hasBase && !hasIdentify && !hasSolo && !hasTest) {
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
    // 40 Hz (25 ms): ritmo normal do sACN. A 1 Hz, perder 2-3 pacotes seguidos
    // (reconvergência do anel, re-subscribe IGMP, rajada) ultrapassava o timeout
    // de perda de fonte de 2,5 s do E1.31 e o gateway largava este backup de
    // prioridade 150, caindo na consola e voltando a assumir — o entra-e-sai.
    universeIntervals.set(universe, setInterval(send, 25));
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

async function activateScene(sceneId, level = 1) {
  const found = findScene(sceneId);
  if (!found) return;
  const { page, scene } = found;

  if (activeSceneIds.has(sceneId)) return;

  const universes = affectedUniverses(scene);

  // "Preservar canais": se algum destes universos nunca foi ouvido antes,
  // o Receiver ainda não teve tempo de apanhar tráfego externo nenhum —
  // dá-lhe um instante antes de tirar a fotografia, senão a primeira
  // activação perde sempre o que uma consola externa estiver a emitir.
  if (scene.preserveOthers) {
    const firstSubscribe = universes.filter((u) => !subscribedUniverses.has(u));
    for (const u of universes) subscribeReceiver(u);
    if (firstSubscribe.length) await new Promise((r) => setTimeout(r, 350));
  }

  // Captura o que está composto AGORA em cada universo — antes de desligar
  // o que o modo exclusivo vai desligar — porque isso inclui o que as
  // NOSSAS PRÓPRIAS cenas estão a emitir neste momento (ex: a cena que
  // esta vai substituir). O liveState só vê tráfego externo (outras
  // consolas); sozinho não chega para este caso.
  const preSnapshot = new Map();
  if (scene.preserveOthers) {
    for (const u of universes) {
      preSnapshot.set(u, { ...getLiveState(u), ...composeUniverseOutput(u) });
    }
  }

  if (page.exclusive) {
    for (const other of page.scenes) {
      if (other.id !== sceneId && activeSceneIds.has(other.id)) {
        deactivateScene(other.id);
      }
    }
  }

  sceneLevels.set(sceneId, level);

  for (const u of universes) {
    subscribeReceiver(u);

    if (scene.preserveOthers) {
      preserveActiveCount.set(u, (preserveActiveCount.get(u) || 0) + 1);
      if (!preserveBase.has(u)) {
        preserveBase.set(u, preSnapshot.get(u) || {});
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
async function setSceneLevel(sceneId, level) {
  const found = findScene(sceneId);
  if (!found) return;
  const { scene } = found;
  const clamped = Math.max(0, Math.min(1, level));

  if (!activeSceneIds.has(sceneId)) {
    await activateScene(sceneId, clamped);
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

async function startIdentify(universe, channel) {
  const wasEmpty = !identifyChannels.has(universe) || identifyChannels.get(universe).size === 0;

  if (wasEmpty) {
    // Primeiro canal a piscar neste universo: lê o que lá está agora
    // (tráfego externo + o que as nossas próprias cenas já estejam a
    // emitir) para o preservar enquanto o "olho" estiver ligado. Se for a
    // primeira vez que ouvimos este universo, dá um instante ao Receiver.
    const firstSubscribe = !subscribedUniverses.has(universe);
    subscribeReceiver(universe);
    if (firstSubscribe) await new Promise((r) => setTimeout(r, 350));
    identifyBase.set(universe, { ...getLiveState(universe), ...composeUniverseOutput(universe) });
  }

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
    if (set.size === 0) {
      identifyChannels.delete(universe);
      identifyBase.delete(universe);
    }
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

async function setTestChannels(universe, channels, value) {
  if (!testChannels.has(universe)) {
    // Primeiro teste neste universo: subscreve para acompanhar a consola ao
    // vivo; se for a primeira vez que o ouvimos, dá um instante ao Receiver
    // para não arrancar com o resto do universo a zero.
    const firstSubscribe = !subscribedUniverses.has(universe);
    subscribeReceiver(universe);
    if (firstSubscribe) await new Promise((r) => setTimeout(r, 350));
    testBase.set(universe, { ...getLiveState(universe) });
    testChannels.set(universe, new Map());
  }
  const map = testChannels.get(universe);
  for (const ch of channels) map.set(ch, value);
  pushUniverse(universe);
}

// Vários canais com valores diferentes de uma vez (controlo de aparelhos).
async function setTestValues(universe, values) {
  if (!testChannels.has(universe)) {
    const firstSubscribe = !subscribedUniverses.has(universe);
    subscribeReceiver(universe);
    if (firstSubscribe) await new Promise((r) => setTimeout(r, 350));
    testBase.set(universe, { ...getLiveState(universe) });
    testChannels.set(universe, new Map());
  }
  const map = testChannels.get(universe);
  for (const [ch, val] of values) map.set(ch, val);
  pushUniverse(universe);
}

// channels vazio/omitido = liberta o universo inteiro; universe omitido = tudo.
function releaseTestChannels(universe, channels) {
  const universes = universe === undefined ? [...testChannels.keys()] : [universe];
  for (const u of universes) {
    const map = testChannels.get(u);
    if (!map) continue;
    if (channels && channels.length) for (const ch of channels) map.delete(ch);
    else map.clear();
    if (map.size === 0) {
      testChannels.delete(u);
      testBase.delete(u);
    }
    pushUniverse(u);
  }
}

createReceiver();

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

const app = express();
app.use(express.json({ limit: '15mb' })); // backups .xlsx chegam em base64 no corpo do pedido
app.use(cors());

// Password de acesso ao webserver (opcional). Pedidos vindos do próprio
// computador (localhost) nunca são bloqueados — evita ficar trancado de
// fora se a password for esquecida.
app.use((req, res, next) => {
  const pw = config.webserver.password;
  if (!pw) return next();

  const remote = req.socket.remoteAddress;
  if (remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1') return next();

  const auth = req.headers.authorization;
  if (auth && auth.startsWith('Basic ')) {
    const decoded = Buffer.from(auth.slice(6), 'base64').toString('utf8');
    const idx = decoded.indexOf(':');
    const suppliedPw = idx >= 0 ? decoded.slice(idx + 1) : decoded;
    if (suppliedPw === pw) return next();
  }
  res.setHeader('WWW-Authenticate', 'Basic realm="PARALELO"');
  res.status(401).send('Autenticação necessária.');
});

app.get('/api/version', (_req, res) => {
  res.json({ version: VERSION, date: PUBLISH_DATE });
});

app.get('/api/config', (_req, res) => {
  // As passwords nunca saem para o browser depois de gravadas.
  res.json({
    ...config,
    updateNetwork: { ...config.updateNetwork, password: undefined, hasPassword: !!config.updateNetwork.password },
    webserver: { ...config.webserver, password: undefined, hasPassword: !!config.webserver.password },
  });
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

// ---------------------------------------------------------------------------
// Rede secundária (Internet / Wi-Fi / actualizações) — interface separado do
// usado para sACN. Usa `nmcli` (NetworkManager), só existe em Linux/Raspberry
// Pi OS; nesta máquina de desenvolvimento (macOS) fica indisponível, o que é
// reportado com clareza em vez de falhar mal.
// ---------------------------------------------------------------------------

async function nmcliAvailable() {
  try {
    await execFileAsync('nmcli', ['--version']);
    return true;
  } catch (e) {
    return false;
  }
}

function maskToCidr(mask) {
  if (!mask) return null;
  const parts = mask.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) return null;
  return parts.reduce((bits, octet) => bits + octet.toString(2).split('1').length - 1, 0);
}

app.get('/api/network/devices', async (_req, res) => {
  if (!(await nmcliAvailable())) {
    return res.json({ available: false, reason: 'nmcli não encontrado nesta máquina (só existe em Linux/Raspberry Pi OS).', devices: [] });
  }
  try {
    const { stdout } = await execFileAsync('nmcli', ['-t', '-f', 'DEVICE,TYPE,STATE', 'device', 'status']);
    const devices = stdout.trim().split('\n').filter(Boolean).map((line) => {
      const [device, type, state] = line.split(':');
      return { device, type, state };
    }).filter((d) => d.type !== 'loopback' && d.device !== 'lo');
    res.json({ available: true, devices });
  } catch (e) {
    res.status(500).json({ available: false, reason: e.message, devices: [] });
  }
});

app.get('/api/network/wifi-scan', async (req, res) => {
  const device = String(req.query.device || '').trim();
  if (!device) return res.status(400).json({ erro: 'Falta o parâmetro device' });
  if (!(await nmcliAvailable())) {
    return res.status(400).json({ erro: 'nmcli não encontrado nesta máquina.' });
  }
  try {
    await execFileAsync('nmcli', ['device', 'wifi', 'rescan', 'ifname', device]).catch(() => {});
    await new Promise((r) => setTimeout(r, 1500)); // dar tempo ao scan antes de listar
    const { stdout } = await execFileAsync('nmcli', ['-t', '-f', 'SSID,SIGNAL,SECURITY', 'device', 'wifi', 'list', 'ifname', device]);
    const bySsid = new Map();
    for (const line of stdout.trim().split('\n')) {
      if (!line) continue;
      const [ssid, signal, security] = line.split(':');
      if (!ssid) continue;
      const existing = bySsid.get(ssid);
      if (!existing || Number(signal) > Number(existing.signal)) bySsid.set(ssid, { ssid, signal: Number(signal) || 0, security: security || '' });
    }
    res.json({ networks: [...bySsid.values()].sort((a, b) => b.signal - a.signal) });
  } catch (e) {
    res.status(500).json({ erro: 'Falha ao procurar redes: ' + e.message });
  }
});

// Liga o interface escolhido (Wi-Fi, com password se aplicável) e aplica o
// modo de IP (DHCP ou estático) via nmcli. Requer sudo sem password
// configurado na máquina para o comando nmcli (ver install.txt).
async function applyNetworkConfig(net) {
  const device = net.iface;
  if (!device) throw new Error('Escolhe um interface de rede');

  if (net.ssid) {
    const args = ['nmcli', 'device', 'wifi', 'connect', net.ssid, 'ifname', device];
    if (net.password) args.push('password', net.password);
    await execFileAsync('sudo', args);
  }

  const { stdout } = await execFileAsync('nmcli', ['-t', '-f', 'DEVICE,CONNECTION', 'device', 'status']);
  const line = stdout.trim().split('\n').find((l) => l.startsWith(`${device}:`));
  const connName = line ? line.split(':')[1] : null;
  if (!connName || connName === '--') throw new Error(`Sem ligação activa em ${device} para configurar o IP`);

  if (net.mode === 'static') {
    const cidr = maskToCidr(net.staticMask) ?? 24;
    const modArgs = ['nmcli', 'con', 'mod', connName, 'ipv4.method', 'manual', 'ipv4.addresses', `${net.staticIp}/${cidr}`];
    if (net.staticGateway) modArgs.push('ipv4.gateway', net.staticGateway);
    if (net.staticDns) modArgs.push('ipv4.dns', net.staticDns);
    await execFileAsync('sudo', modArgs);
  } else {
    await execFileAsync('sudo', ['nmcli', 'con', 'mod', connName, 'ipv4.method', 'auto']);
  }

  await execFileAsync('sudo', ['nmcli', 'con', 'down', connName]).catch(() => {});
  await execFileAsync('sudo', ['nmcli', 'con', 'up', connName]);
}

app.put('/api/update-network', async (req, res) => {
  const body = req.body || {};
  const net = config.updateNetwork;

  if (body.iface !== undefined) net.iface = String(body.iface).trim();
  if (body.mode !== undefined) net.mode = body.mode === 'static' ? 'static' : 'dhcp';
  if (body.ssid !== undefined) net.ssid = String(body.ssid).trim();
  if (body.password) net.password = String(body.password); // vazio = manter a password guardada
  if (body.staticIp !== undefined) net.staticIp = String(body.staticIp).trim();
  if (body.staticMask !== undefined) net.staticMask = String(body.staticMask).trim();
  if (body.staticGateway !== undefined) net.staticGateway = String(body.staticGateway).trim();
  if (body.staticDns !== undefined) net.staticDns = String(body.staticDns).trim();

  persistConfig();
  if (config.webserver.mode === 'update') await applyWebserverBinding();

  let applied = false;
  let applyError = null;
  if (await nmcliAvailable()) {
    try {
      await applyNetworkConfig(net);
      applied = true;
    } catch (e) {
      applyError = e.message;
    }
  } else {
    applyError = 'nmcli não disponível nesta máquina — guardado, mas não aplicado ao sistema (normal fora da Raspberry Pi).';
  }

  res.json({ status: 'ok', applied, applyError });
});

// ---------------------------------------------------------------------------
// Servidor web de controlo — onde e com que password se acede à própria app.
// "sacn" e "update" vinculam só ao IP dessa interface; "all" fica em 0.0.0.0
// (todas). Se a interface escolhida não tiver IP, cai sempre para 0.0.0.0
// como salvaguarda — nunca deve ficar completamente inacessível.
// ---------------------------------------------------------------------------

let webListeners = []; // [{server, host, port}]

function stopWebListeners() {
  for (const l of webListeners) { try { l.server.close(); } catch (e) { /* ignore */ } }
  webListeners = [];
}

function currentWebserverAddresses() {
  if (webListeners.length === 0) return [];
  if (webListeners[0].host === '0.0.0.0') {
    const port = webListeners[0].port;
    const addrs = [];
    for (const list of Object.values(os.networkInterfaces())) {
      for (const a of list || []) {
        if (a.family === 'IPv4' && !a.internal) addrs.push(`${a.address}:${port}`);
      }
    }
    return addrs.length ? addrs : [`localhost:${port}`];
  }
  return webListeners.map((l) => `${l.host}:${l.port}`);
}

// Tenta vincular; só resolve depois de saber se o "listen" teve sucesso ou
// falhou (o Node faz isto de forma assíncrona — verificar logo a seguir ao
// app.listen() não chega, o servidor ainda não sabe se conseguiu).
function startWebListener(host, port) {
  return new Promise((resolve) => {
    const server = app.listen(port, host);
    let settled = false;
    server.once('listening', () => {
      if (settled) return;
      settled = true;
      console.log(`🌐 Web: http://${host}:${port}`);
      webListeners.push({ server, host, port });
      resolve(true);
    });
    server.once('error', (err) => {
      if (settled) return;
      settled = true;
      console.error(`Servidor web (${host}:${port}):`, err.message);
      try { server.close(); } catch (e) { /* ignore */ }
      resolve(false);
    });
  });
}

async function applyWebserverBinding() {
  stopWebListeners();
  const { mode, port } = config.webserver;
  let ok = false;

  if (mode === 'sacn' && config.device.iface) {
    ok = await startWebListener(config.device.iface, port);
  } else if (mode === 'update' && config.updateNetwork.iface) {
    const addrs = os.networkInterfaces()[config.updateNetwork.iface];
    const addr = addrs?.find((a) => a.family === 'IPv4')?.address;
    if (addr) ok = await startWebListener(addr, port);
  } else if (mode === 'all') {
    ok = await startWebListener('0.0.0.0', port);
  }

  // Salvaguarda: nunca deve ficar completamente inacessível.
  if (!ok) {
    console.warn('⚠️  Não consegui vincular à rede escolhida para o servidor web — a usar todas as redes como salvaguarda.');
    await startWebListener('0.0.0.0', port);
  }
}

app.put('/api/webserver', async (req, res) => {
  const body = req.body || {};
  const w = config.webserver;

  if (body.mode !== undefined && ['sacn', 'update', 'all'].includes(body.mode)) w.mode = body.mode;
  if (body.port !== undefined) w.port = Math.max(1, Math.min(65535, Math.round(Number(body.port)) || w.port));
  if (body.clearPassword) w.password = '';
  else if (body.password) w.password = String(body.password); // vazio (sem clearPassword) = manter a guardada

  persistConfig();
  await applyWebserverBinding();
  res.json({ status: 'ok', addresses: currentWebserverAddresses() });
});

app.get('/api/webserver/status', (_req, res) => {
  res.json({ addresses: currentWebserverAddresses() });
});

// --- Actualizar via GitHub (sem clone git nem terminal) ---
// Descarrega o tar.gz do repositório, aplica só os ficheiros de código e
// reinicia. NÃO toca em data/ (configuração, páginas, cenários), node_modules
// nem presets.xlsx. Corre "npm install" apenas se as dependências mudarem.
// Requer que a rede de actualização (com internet) esteja ligada.
const REPO_TARBALL = 'https://codeload.github.com/joaohora/PARALELO/tar.gz/refs/heads/main';
const UPDATE_CODE_ITEMS = ['server.js', 'version.json', 'package.json', 'package-lock.json', 'public'];

async function downloadFile(url, dest) {
  try {
    await execFileAsync('curl', ['-fsSL', '--max-time', '120', '-o', dest, url]);
  } catch (e) {
    if (e.code === 'ENOENT') {
      await execFileAsync('wget', ['-q', '--timeout=120', '-O', dest, url]); // sem curl, tenta wget
    } else {
      throw e;
    }
  }
}

app.post('/api/system/update', async (_req, res) => {
  const tmp = path.join(os.tmpdir(), 'paralelo-update-' + Date.now());
  try {
    fs.mkdirSync(tmp, { recursive: true });
    const tarball = path.join(tmp, 'src.tar.gz');

    // 1. Descarregar do GitHub
    await downloadFile(REPO_TARBALL, tarball);

    // 2. Extrair
    await execFileAsync('tar', ['-xzf', tarball, '-C', tmp]);
    const sub = fs.readdirSync(tmp).find((d) => {
      try { return fs.statSync(path.join(tmp, d)).isDirectory(); } catch (_) { return false; }
    });
    if (!sub) throw new Error('Arquivo descarregado sem pasta de código.');
    const srcDir = path.join(tmp, sub);
    if (!fs.existsSync(path.join(srcDir, 'server.js'))) {
      throw new Error('O arquivo descarregado não parece ser o PARALELO.');
    }

    // 3. As dependências mudaram? (decide se corre npm install)
    const readOrNull = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch (_) { return null; } };
    const depsChanged =
      readOrNull(path.join(srcDir, 'package-lock.json')) !== readOrNull(path.join(__dirname, 'package-lock.json'));

    // 4. Aplicar o código de forma atómica (preserva data/, node_modules, presets.xlsx)
    for (const item of UPDATE_CODE_ITEMS) {
      const from = path.join(srcDir, item);
      if (!fs.existsSync(from)) continue;
      const to = path.join(__dirname, item);
      const stage = to + '.update-tmp';
      await execFileAsync('rm', ['-rf', stage]);
      await execFileAsync('cp', ['-a', from, stage]);
      await execFileAsync('rm', ['-rf', to]);
      fs.renameSync(stage, to);
    }

    // 5. npm install só se as dependências mudaram (precisa de internet, que já temos)
    if (depsChanged) {
      await execFileAsync('npm', ['install', '--no-audit', '--no-fund'], { cwd: __dirname });
    }
  } catch (e) {
    execFile('rm', ['-rf', tmp], () => {});
    const msg = (e.stderr || e.message || '').toString().trim();
    return res.status(500).json({
      erro: 'Falhou a actualizar: ' + msg + ' — confirma que a rede de actualização (com internet) está ligada.',
    });
  }
  execFile('rm', ['-rf', tmp], () => {});

  res.json({ status: 'ok', mensagem: 'Actualizado. A reiniciar a app...' });
  setTimeout(() => {
    execFile('pm2', ['restart', 'PARALELO'], (err) => {
      if (err) console.warn('Não consegui reiniciar via pm2 — o código novo já está em disco, reinicia a app para o aplicar.');
    });
  }, 800);
});

app.put('/api/device', async (req, res) => {
  const { priority, iface, port, sourceName } = req.body;
  const ifaceChanged = iface !== undefined && iface !== config.device.iface;
  const portChanged = port !== undefined && Number(port) !== config.device.port;

  if (priority !== undefined) config.device.priority = Math.max(1, Math.min(200, Number(priority)));
  if (iface !== undefined) config.device.iface = String(iface);
  if (port !== undefined) config.device.port = Math.max(1, Math.min(65535, Math.round(Number(port)) || config.device.port));
  if (sourceName !== undefined) config.device.sourceName = String(sourceName).slice(0, 63);

  persistConfig();

  if (ifaceChanged || portChanged) resetNetwork();
  if (ifaceChanged && config.webserver.mode === 'sacn') await applyWebserverBinding();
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

app.put('/api/scenes/:id', async (req, res) => {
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
  if (wasActive) await activateScene(scene.id);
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

app.post('/api/scenes/:id/activate', async (req, res) => {
  const found = findScene(req.params.id);
  if (!found) return res.status(404).json({ erro: 'Cenário não encontrado' });
  if (req.body.active) await activateScene(found.scene.id);
  else deactivateScene(found.scene.id);
  res.json(statusPayload());
});

app.post('/api/scenes/:id/level', async (req, res) => {
  const found = findScene(req.params.id);
  if (!found) return res.status(404).json({ erro: 'Cenário não encontrado' });
  const level = Number(req.body.level);
  if (!Number.isFinite(level)) return res.status(400).json({ erro: 'Nível inválido' });
  await setSceneLevel(found.scene.id, level);
  res.json(statusPayload());
});

app.post('/api/identify/:universe/:channel', async (req, res) => {
  const universe = Math.round(Number(req.params.universe));
  const channel = Math.round(Number(req.params.channel));
  if (!Number.isFinite(universe) || universe < 1 || universe > 63999) return res.status(400).json({ erro: 'Universo inválido' });
  if (!Number.isFinite(channel) || channel < 1 || channel > 512) return res.status(400).json({ erro: 'Canal inválido' });
  if (req.body.active) await startIdentify(universe, channel);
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

// --- Teste de canais (Play > TESTE) ---

function parseTestUniverse(raw) {
  const u = Math.round(Number(raw));
  return Number.isFinite(u) && u >= 1 && u <= 63999 ? u : null;
}

function parseTestChannelList(raw) {
  if (!Array.isArray(raw)) return null;
  const set = new Set();
  for (const c of raw) {
    const ch = Math.round(Number(c));
    if (!Number.isFinite(ch) || ch < 1 || ch > 512) return null;
    set.add(ch);
  }
  return [...set];
}

app.post('/api/test', async (req, res) => {
  const universe = parseTestUniverse(req.body.universe);
  if (universe === null) return res.status(400).json({ erro: 'Universo inválido (1–63999).' });
  const channels = parseTestChannelList(req.body.channels);
  if (!channels || channels.length === 0) return res.status(400).json({ erro: 'Canais inválidos (1–512).' });
  // value: 0-255, ou "flash" para alternar 0↔100% a cada segundo.
  const value = req.body.value === 'flash' ? TEST_FLASH : Math.round(Number(req.body.value));
  if (value !== TEST_FLASH && (!Number.isFinite(value) || value < 0 || value > 255)) return res.status(400).json({ erro: 'Nível inválido (0–255).' });
  await setTestChannels(universe, channels, value);
  res.json(statusPayload());
});

app.post('/api/test/release', (req, res) => {
  let universe;
  if (req.body.universe !== undefined && req.body.universe !== null) {
    universe = parseTestUniverse(req.body.universe);
    if (universe === null) return res.status(400).json({ erro: 'Universo inválido (1–63999).' });
  }
  let channels;
  if (req.body.channels !== undefined) {
    channels = parseTestChannelList(req.body.channels);
    if (!channels) return res.status(400).json({ erro: 'Canais inválidos (1–512).' });
  }
  releaseTestChannels(universe, channels);
  res.json(statusPayload());
});

// {universe, values: {canal: 0-255 | "flash"}} — usado pelo controlo de aparelhos.
app.post('/api/test/batch', async (req, res) => {
  const universe = parseTestUniverse(req.body.universe);
  if (universe === null) return res.status(400).json({ erro: 'Universo inválido (1–63999).' });
  const values = [];
  for (const [chStr, raw] of Object.entries(req.body.values || {})) {
    const ch = Math.round(Number(chStr));
    if (!Number.isFinite(ch) || ch < 1 || ch > 512) return res.status(400).json({ erro: 'Canais inválidos (1–512).' });
    const val = raw === 'flash' ? TEST_FLASH : Math.round(Number(raw));
    if (val !== TEST_FLASH && (!Number.isFinite(val) || val < 0 || val > 255)) return res.status(400).json({ erro: 'Nível inválido (0–255).' });
    values.push([ch, val]);
  }
  if (values.length === 0) return res.status(400).json({ erro: 'Sem canais.' });
  await setTestValues(universe, values);
  res.json(statusPayload());
});

// --- Aparelhos (biblioteca + patch) ---
// A biblioteca vive em public/fixtures/*.json (vai com o botão de
// actualização). O patch fica em config.fixtures.

const FIXTURE_DIR = path.join(__dirname, 'public', 'fixtures');

function loadFixtureLibrary() {
  const lib = {};
  let files = [];
  try { files = fs.readdirSync(FIXTURE_DIR).filter((f) => f.endsWith('.json')); } catch (_) { return lib; }
  for (const f of files) {
    try {
      const def = JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, f), 'utf8'));
      if (def && def.id && Array.isArray(def.modes)) lib[def.id] = def;
    } catch (e) {
      console.error(`Biblioteca de máquinas: ${f} ignorado (${e.message})`);
    }
  }
  return lib;
}

function fixtureFootprint(type, mode) {
  const def = loadFixtureLibrary()[type];
  const m = def && def.modes.find((x) => x.id === mode);
  return m ? m.footprint : null;
}

function fixtureFromBody(body, base = {}) {
  const f = { ...base };
  if (body.name !== undefined) f.name = String(body.name).trim().slice(0, 60);
  if (body.type !== undefined) f.type = String(body.type);
  if (body.mode !== undefined) f.mode = String(body.mode);
  if (body.universe !== undefined) f.universe = Math.round(Number(body.universe));
  if (body.address !== undefined) f.address = Math.round(Number(body.address));
  const fp = fixtureFootprint(f.type, f.mode);
  if (!fp) throw new Error('Tipo ou modo de máquina desconhecido.');
  if (!Number.isFinite(f.universe) || f.universe < 1 || f.universe > 63999) throw new Error('Universo inválido (1–63999).');
  if (!Number.isFinite(f.address) || f.address < 1 || f.address + fp - 1 > 512) throw new Error(`Endereço inválido: este modo ocupa ${fp} canais e tem de caber em 1–512.`);
  if (!f.name) f.name = 'Máquina';
  return f;
}

app.get('/api/fixtures/library', (_req, res) => {
  res.json(loadFixtureLibrary());
});

// Cria 1 ou mais aparelhos seguidos (count), com endereços consecutivos.
app.post('/api/fixtures', (req, res) => {
  const count = Math.max(1, Math.min(64, Math.round(Number(req.body.count) || 1)));
  try {
    const first = fixtureFromBody(req.body);
    const fp = fixtureFootprint(first.type, first.mode);
    const created = [];
    for (let i = 0; i < count; i++) {
      const f = fixtureFromBody({
        ...req.body,
        name: count > 1 ? `${first.name} ${i + 1}` : first.name,
        address: first.address + i * fp,
      });
      f.id = crypto.randomUUID();
      created.push(f);
    }
    config.fixtures.push(...created);
    persistConfig();
    res.json({ created, fixtures: config.fixtures });
  } catch (e) {
    res.status(400).json({ erro: e.message });
  }
});

app.put('/api/fixtures/:id', (req, res) => {
  const idx = config.fixtures.findIndex((f) => f.id === req.params.id);
  if (idx < 0) return res.status(404).json({ erro: 'Máquina não encontrada' });
  try {
    config.fixtures[idx] = fixtureFromBody(req.body, config.fixtures[idx]);
    persistConfig();
    res.json({ fixtures: config.fixtures });
  } catch (e) {
    res.status(400).json({ erro: e.message });
  }
});

app.delete('/api/fixtures/:id', (req, res) => {
  config.fixtures = config.fixtures.filter((f) => f.id !== req.params.id);
  persistConfig();
  res.json({ fixtures: config.fixtures });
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
  for (const u of new Set([...activeLayers.keys(), ...identifyChannels.keys(), ...soloChannels.keys(), ...testChannels.keys()])) {
    universes[u] = composeUniverseOutput(u);
  }
  const identify = {};
  for (const [u, set] of identifyChannels) identify[u] = [...set];
  const solo = {};
  for (const [u, set] of soloChannels) solo[u] = [...set];
  const test = {};
  for (const [u, map] of testChannels) {
    test[u] = Object.fromEntries([...map].map(([ch, v]) => [ch, v === TEST_FLASH ? 'flash' : v]));
  }
  return { activeScenes: [...activeSceneIds], levels: Object.fromEntries(sceneLevels), identify, solo, test, universes };
}

app.get('/api/status', (_req, res) => {
  res.json(statusPayload());
});

// Universos "conhecidos": um intervalo generoso varrido sempre (cobre
// praticamente qualquer venue sem teres de indicar nada), mais os
// referenciados por alguma cena, patch (Excel) importado, já subscritos
// anteriormente, ou passados em `extra` (ex: um bloco "+ Universo" ainda
// por gravar no editor).
const CAPTURE_SCAN_RANGE = 256; // universos 1..N sempre incluídos na captura "todos os universos"

function knownUniverses(extra = []) {
  const set = new Set(subscribedUniverses);
  for (let u = 1; u <= CAPTURE_SCAN_RANGE; u++) set.add(u);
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
  const sources = {};
  for (const u of universes) {
    const st = getLiveState(u); // já só traz canais > 0 (merge prioridade + HTP)
    if (Object.keys(st).length) result[u] = st;
    const srcs = liveSources.get(u);
    if (srcs && srcs.size) {
      const top = Math.max(...[...srcs.values()].map((s) => s.priority));
      sources[u] = [...srcs.values()]
        .map((s) => ({ name: s.name, priority: s.priority, active: s.priority === top }))
        .sort((a, b) => b.priority - a.priority || a.name.localeCompare(b.name));
    }
  }
  res.json({ universes: result, sources });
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

  // Inclui as passwords Wi-Fi e do servidor web em texto simples — o
  // ficheiro fica sensível, trata-o como tal (não partilhes à toa).
  const deviceRows = [
    { Campo: 'Prioridade sACN', Valor: config.device.priority },
    { Campo: 'Interface sACN', Valor: config.device.iface },
    { Campo: 'Porta sACN', Valor: config.device.port },
    { Campo: 'Nome da fonte', Valor: config.device.sourceName },
    { Campo: 'Servidor Web - Modo', Valor: config.webserver.mode },
    { Campo: 'Servidor Web - Porta', Valor: config.webserver.port },
    { Campo: 'Servidor Web - Password', Valor: config.webserver.password || '' },
    { Campo: 'Rede Actualização - Interface', Valor: config.updateNetwork.iface },
    { Campo: 'Rede Actualização - Modo IP', Valor: config.updateNetwork.mode },
    { Campo: 'Rede Actualização - SSID', Valor: config.updateNetwork.ssid },
    { Campo: 'Rede Actualização - Password', Valor: config.updateNetwork.password || '' },
    { Campo: 'Rede Actualização - IP Estático', Valor: config.updateNetwork.staticIp },
    { Campo: 'Rede Actualização - Máscara', Valor: config.updateNetwork.staticMask },
    { Campo: 'Rede Actualização - Gateway', Valor: config.updateNetwork.staticGateway },
    { Campo: 'Rede Actualização - DNS', Valor: config.updateNetwork.staticDns },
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
  const webserver = { ...config.webserver };
  const updateNetwork = { ...config.updateNetwork };
  const deviceSheet = workbook.Sheets['Dispositivo'];
  if (deviceSheet) {
    for (const row of XLSX.utils.sheet_to_json(deviceSheet, { defval: null })) {
      const campo = (row.Campo || '').toString().trim().toLowerCase();
      const valor = row.Valor;
      if (valor === null || valor === undefined) continue;
      const str = String(valor).trim();

      if (campo === 'prioridade sacn') device.priority = Math.max(1, Math.min(200, Math.round(Number(valor)) || device.priority));
      else if (campo === 'interface sacn') device.iface = str;
      else if (campo === 'porta sacn') device.port = Math.max(1, Math.min(65535, Math.round(Number(valor)) || device.port));
      else if (campo === 'nome da fonte') device.sourceName = str.slice(0, 63);
      else if (campo === 'servidor web - modo') webserver.mode = ['sacn', 'update', 'all'].includes(str) ? str : webserver.mode;
      else if (campo === 'servidor web - porta') webserver.port = Math.max(1, Math.min(65535, Math.round(Number(valor)) || webserver.port));
      else if (campo === 'servidor web - password') webserver.password = str;
      else if (campo === 'rede actualização - interface') updateNetwork.iface = str;
      else if (campo === 'rede actualização - modo ip') updateNetwork.mode = str === 'static' ? 'static' : 'dhcp';
      else if (campo === 'rede actualização - ssid') updateNetwork.ssid = str;
      else if (campo === 'rede actualização - password') updateNetwork.password = str;
      else if (campo === 'rede actualização - ip estático') updateNetwork.staticIp = str;
      else if (campo === 'rede actualização - máscara') updateNetwork.staticMask = str;
      else if (campo === 'rede actualização - gateway') updateNetwork.staticGateway = str;
      else if (campo === 'rede actualização - dns') updateNetwork.staticDns = str;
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
    webserver,
    updateNetwork,
    pages,
    patch,
    summary: { pages: pages.length, scenes: totalScenes, channels: channelCount, missingSheets },
  };
}

// `includeNetwork`: se falso, mantém o dispositivo sACN, o servidor web e a
// rede de actualização actuais — só substitui páginas, cenários e canais.
async function applyBackupRestore(parsed, includeNetwork) {
  // Desliga tudo o que estiver activo — os ids de cena vão todos mudar.
  for (const sceneId of [...activeSceneIds]) deactivateScene(sceneId);
  for (const [u, set] of [...identifyChannels]) for (const ch of [...set]) stopIdentify(u, ch);
  for (const [u, set] of [...soloChannels]) for (const ch of [...set]) stopSolo(u, ch);

  // Salvaguarda: guarda a configuração anterior antes de a substituir.
  try {
    const backupPath = path.join(__dirname, 'data', `config.antes-de-restauro-${Date.now()}.json`);
    fs.writeFileSync(backupPath, JSON.stringify(config, null, 2));
  } catch (e) { /* não bloqueia o restauro por causa disto */ }

  config.pages = parsed.pages;
  config.patch = parsed.patch;

  let networkApplied = false;
  let networkApplyError = null;

  if (includeNetwork) {
    const ifaceChanged = parsed.device.iface !== config.device.iface || parsed.device.port !== config.device.port;
    config.device = parsed.device;
    config.webserver = parsed.webserver;
    config.updateNetwork = parsed.updateNetwork;

    persistConfig();
    if (ifaceChanged) resetNetwork();
    await applyWebserverBinding();

    if (await nmcliAvailable()) {
      try {
        await applyNetworkConfig(config.updateNetwork);
        networkApplied = true;
      } catch (e) {
        networkApplyError = e.message;
      }
    } else {
      networkApplyError = 'nmcli não disponível nesta máquina — guardado, mas não aplicado ao sistema.';
    }
  } else {
    persistConfig();
  }

  return { networkApplied, networkApplyError };
}

app.post('/api/backup/restore', async (req, res) => {
  try {
    if (!req.body.data) return res.status(400).json({ erro: 'Nenhum ficheiro enviado' });
    const includeNetwork = !!req.body.includeNetwork;
    const buffer = Buffer.from(req.body.data, 'base64');
    const parsed = parseBackupWorkbook(buffer);
    const result = await applyBackupRestore(parsed, includeNetwork);
    res.json({ status: 'ok', ...parsed.summary, includeNetwork, ...result });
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

console.log(`🎛️  PARALELO v${VERSION}`);
applyWebserverBinding();
