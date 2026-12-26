// PARALELO — DMX > Aparelhos: patch e controlo de aparelhos para verificação.
//
// A biblioteca (public/fixtures/*.json) diz o que é cada canal de cada modo;
// o patch (config.fixtures) diz onde está cada aparelho. Os valores vão pelo
// mesmo mecanismo do teste de canais (/api/test/batch): o resto do universo
// continua a passar e o que se mexe aqui fica preso até se libertar.

const FX_GROUPS = [
  ['intensity', 'Intensidade'],
  ['position', 'Posição'],
  ['color', 'Cor'],
  ['beam', 'Feixe'],
  ['control', 'Controlo'],
];

const fx = {
  lib: null,          // { typeId: definição }
  libError: null,
  selected: [],       // ids de aparelhos seleccionados (mesmo tipo + modo)
  multi: false,
  group: 'intensity',
  patchOpen: false,
  carry: true,        // ◀ ▶ leva os valores para o aparelho seguinte
  lastSend: 0,
};

function fxFixtures() { return state.config?.fixtures || []; }
function fxDef(f) { return fx.lib?.[f.type] || null; }
function fxMode(f) { return fxDef(f)?.modes.find((m) => m.id === f.mode) || null; }
function fxById(id) { return fxFixtures().find((f) => f.id === id) || null; }
function fxSelected() { return fx.selected.map(fxById).filter(Boolean); }

function fxTypeLabel(def) { return def ? `${def.manufacturer} ${def.model}` : '?'; }

// Valor preso neste momento (do servidor) de um canal do aparelho, ou undefined.
function fxHeld(f, offset) {
  const v = state.status.test?.[f.universe]?.[f.address + offset - 1];
  return v === undefined ? undefined : v;
}

async function fxLoadLibrary() {
  if (fx.lib || fx.libLoading) return;
  fx.libLoading = true;
  try {
    fx.lib = await api.get('/api/fixtures/library');
  } catch (e) {
    fx.libError = e.message;
  }
  fx.libLoading = false;
  renderPlay();
}

// ------------------------------------------------------------------ Envio

// pairs: [[offset, valor 0-255], ...] aplicados a todos os aparelhos seleccionados.
async function fxSend(pairs, { quiet } = {}) {
  const byUniverse = new Map();
  for (const f of fxSelected()) {
    if (!byUniverse.has(f.universe)) byUniverse.set(f.universe, {});
    const vals = byUniverse.get(f.universe);
    for (const [off, val] of pairs) vals[f.address + off - 1] = val;
  }
  try {
    for (const [universe, values] of byUniverse) {
      state.status = await api.post('/api/test/batch', { universe, values });
    }
    if (!quiet) renderPlay();
  } catch (e) {
    fxMsg('Erro: ' + e.message, true);
  }
}

function fxSendThrottled(pairs) {
  const now = Date.now();
  if (now - fx.lastSend < LEVEL_THROTTLE_MS) return;
  fx.lastSend = now;
  fxSend(pairs, { quiet: true });
}

async function fxRelease(fixtures) {
  try {
    for (const f of fixtures) {
      const mode = fxMode(f);
      if (!mode) continue;
      const channels = mode.channels.map((c) => f.address + c.offset - 1);
      state.status = await api.post('/api/test/release', { universe: f.universe, channels });
    }
    renderPlay();
  } catch (e) {
    fxMsg('Erro: ' + e.message, true);
  }
}

function fxHomePairs(mode, { locate } = {}) {
  return mode.channels.map((c) => {
    let v = c.home ?? 0;
    if (locate && c.group === 'intensity' && !c.fineOf && !c.ranges && /dimmer|intensity|intensidade|master/i.test(c.name)) v = 255;
    // Aparelhos RGBW sem roda de cor (ex.: ArcPod) não dão luz com as cores a 0.
    if (locate && c.group === 'color' && !c.fineOf && !c.ranges && /^(red|green|blue|white)\b/i.test(c.name)) v = 255;
    return [c.offset, v];
  });
}

function fxMsg(text, isError) {
  const el = document.getElementById('fx-msg');
  if (!el) return;
  el.textContent = text || '';
  el.classList.toggle('test-msg--error', !!isError);
}

// ------------------------------------------------------------------ Selecção

function fxSelect(id, additive) {
  const f = fxById(id);
  if (!f) return;
  if (additive && fx.selected.length) {
    const first = fxById(fx.selected[0]);
    if (first && (first.type !== f.type || first.mode !== f.mode)) {
      fxMsg('Só se podem juntar máquinas do mesmo tipo e modo.', true);
      return;
    }
    fx.selected = fx.selected.includes(id) ? fx.selected.filter((x) => x !== id) : [...fx.selected, id];
  } else {
    fx.selected = [id];
  }
  const mode = fxMode(f);
  if (mode && !mode.channels.some((c) => c.group === fx.group)) fx.group = mode.channels[0]?.group || 'intensity';
  renderPlay();
}

// ◀ ▶: passa ao aparelho anterior/seguinte (mesmo tipo e modo). Com "levar
// valores", o seguinte fica com o que o actual tinha e o actual é libertado.
async function fxStep(dir) {
  const cur = fxSelected()[0];
  if (!cur) return;
  const list = fxFixtures().filter((f) => f.type === cur.type && f.mode === cur.mode);
  const idx = list.findIndex((f) => f.id === cur.id);
  const next = list[(idx + dir + list.length) % list.length];
  if (!next || next.id === cur.id) return;
  const mode = fxMode(cur);
  const carried = fx.carry && mode
    ? mode.channels.map((c) => [c.offset, fxHeld(cur, c.offset)]).filter(([, v]) => v !== undefined)
    : [];
  if (fx.carry) await fxRelease([cur]);
  fx.selected = [next.id];
  if (carried.length) await fxSend(carried);
  else renderPlay();
}

// ------------------------------------------------------------------ Render

function renderFixtures(root) {
  if (!fx.lib && !fx.libError) { fxLoadLibrary(); root.innerHTML = '<p class="panel-hint fx-pad">A carregar biblioteca…</p>'; return; }
  if (fx.libError) { root.innerHTML = `<p class="panel-hint fx-pad test-msg--error">Biblioteca de máquinas indisponível: ${escapeHtml(fx.libError)}</p>`; return; }

  fx.selected = fx.selected.filter((id) => fxById(id));
  const sel = fxSelected();
  const key = JSON.stringify([fx.patchOpen, fx.selected, fx.group, fx.multi, fx.carry,
    fxFixtures().map((f) => [f.id, f.name, f.universe, f.address, f.mode])]);

  if (root.dataset.key !== key) {
    root.dataset.key = key;
    root.innerHTML = `
      <div class="fx-layout">
        <aside class="fx-list">
          <div class="fx-list-head">
            <span class="test-card-title">Máquinas</span>
            <button type="button" class="btn btn--sm ${fx.patchOpen ? 'btn--accent' : ''}" data-fx="patch">Patch</button>
          </div>
          <label class="fx-check"><input type="checkbox" data-fx="multi" ${fx.multi ? 'checked' : ''}/> Seleccionar vários</label>
          <div class="fx-items"></div>
        </aside>
        <section class="fx-main"></section>
      </div>
      <p id="fx-msg" class="test-msg fx-pad"></p>`;
    root.querySelector('[data-fx="patch"]').addEventListener('click', () => { fx.patchOpen = !fx.patchOpen; renderPlay(); });
    root.querySelector('[data-fx="multi"]').addEventListener('change', (e) => { fx.multi = e.target.checked; renderPlay(); });
    fxRenderList(root.querySelector('.fx-items'));
    const main = root.querySelector('.fx-main');
    if (fx.patchOpen || fxFixtures().length === 0) fxRenderPatch(main);
    else if (sel.length === 0) main.innerHTML = '<p class="panel-hint fx-empty">Escolhe uma máquina na lista.</p>';
    else fxRenderControl(main, sel);
  }
  fxUpdateValues(root, sel);
}
window.renderFixtures = renderFixtures;

function fxRenderList(el) {
  const fixtures = fxFixtures();
  if (fixtures.length === 0) { el.innerHTML = '<p class="panel-hint">Ainda não há máquinas. Usa o Patch.</p>'; return; }
  const byType = new Map();
  for (const f of fixtures) {
    if (!byType.has(f.type)) byType.set(f.type, []);
    byType.get(f.type).push(f);
  }
  for (const [type, list] of byType) {
    const h = document.createElement('div');
    h.className = 'fx-type';
    h.textContent = fxTypeLabel(fx.lib[type]);
    el.appendChild(h);
    for (const f of list) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'fx-item' + (fx.selected.includes(f.id) ? ' active' : '');
      b.dataset.id = f.id;
      b.innerHTML = `<span class="fx-item-dot"></span><span class="fx-item-name">${escapeHtml(f.name)}</span><span class="fx-item-addr">${f.universe}.${f.address}</span>`;
      b.addEventListener('click', (e) => { fx.patchOpen = false; fxSelect(f.id, fx.multi || e.shiftKey || e.metaKey); });
      el.appendChild(b);
    }
  }
}

function fxRenderControl(main, sel) {
  const f = sel[0];
  const def = fxDef(f);
  const mode = fxMode(f);
  if (!def || !mode) { main.innerHTML = '<p class="panel-hint">Tipo/modo desta máquina não existe na biblioteca.</p>'; return; }
  const groups = FX_GROUPS.filter(([g]) => mode.channels.some((c) => c.group === g && !c.fineOf));
  if (!groups.some(([g]) => g === fx.group)) fx.group = groups[0]?.[0];

  const names = sel.length > 1 ? `${sel.length} máquinas (${sel.map((s) => s.name).join(', ')})` : f.name;
  const addr = sel.length > 1 ? '' : ` · U${f.universe} · ${f.address}–${f.address + mode.footprint - 1}`;
  main.innerHTML = `
    <div class="fx-head">
      <div class="fx-head-title">
        <button type="button" class="btn btn--sm fx-step" data-step="-1" title="Máquina anterior">◀</button>
        <div>
          <div class="fx-name">${escapeHtml(names)}</div>
          <div class="fx-sub">${escapeHtml(fxTypeLabel(def))} · ${escapeHtml(mode.name)}${addr}</div>
        </div>
        <button type="button" class="btn btn--sm fx-step" data-step="1" title="Máquina seguinte">▶</button>
      </div>
      <div class="fx-head-actions">
        <label class="fx-check" title="Ao passar para outra máquina, leva os valores e liberta a actual"><input type="checkbox" data-fx="carry" ${fx.carry ? 'checked' : ''}/> Levar valores</label>
        <button type="button" class="btn btn--sm" data-fx="home" title="Shutter aberto, cor branca, centro, dimmer a 0">Home</button>
        <button type="button" class="btn btn--sm btn--accent" data-fx="locate" title="Home + dimmer a 100%">Locate</button>
        <button type="button" class="btn btn--sm btn--danger" data-fx="release">Libertar</button>
      </div>
    </div>
    <nav class="fx-tabs">${groups.map(([g, label]) => `<button type="button" data-group="${g}" class="${g === fx.group ? 'active' : ''}">${label}</button>`).join('')}</nav>
    <div class="fx-cards"></div>`;

  main.querySelectorAll('[data-step]').forEach((b) => b.addEventListener('click', () => fxStep(Number(b.dataset.step))));
  main.querySelector('[data-fx="carry"]').addEventListener('change', (e) => { fx.carry = e.target.checked; });
  main.querySelector('[data-fx="home"]').addEventListener('click', () => fxSend(fxHomePairs(mode)));
  main.querySelector('[data-fx="locate"]').addEventListener('click', () => fxSend(fxHomePairs(mode, { locate: true })));
  main.querySelector('[data-fx="release"]').addEventListener('click', () => fxRelease(sel));
  main.querySelectorAll('[data-group]').forEach((b) => b.addEventListener('click', () => { fx.group = b.dataset.group; renderPlay(); }));

  const cards = main.querySelector('.fx-cards');
  if (fx.group === 'position') {
    const pad = fxBuildPanTiltPad(mode);
    if (pad) cards.appendChild(pad);
  }
  for (const ch of mode.channels.filter((c) => c.group === fx.group && !c.fineOf)) {
    cards.appendChild(fxBuildCard(mode, ch));
  }
  if (def.notes) {
    const n = document.createElement('details');
    n.className = 'fx-notes';
    n.innerHTML = `<summary>Notas e fonte do mapa de canais</summary><p>${escapeHtml(def.notes)}</p>` +
      (def.sources || []).map((s) => `<p><a href="${escapeHtml(s.url)}" target="_blank" rel="noopener">${escapeHtml(s.title || s.url)}</a> ${escapeHtml(s.version || '')}</p>`).join('');
    main.appendChild(n);
  }
}

// Um cartão por canal (16 bits juntam coarse + fine num só fader).
function fxBuildCard(mode, ch) {
  const fine = mode.channels.find((c) => c.fineOf === ch.offset);
  const max = fine ? 65535 : 255;
  const toPairs = (v) => (fine ? [[ch.offset, v >> 8], [fine.offset, v & 255]] : [[ch.offset, v]]);

  const card = document.createElement('div');
  card.className = 'fx-card' + (ch.ranges ? ' fx-card--ranges' : '');
  card.dataset.offset = ch.offset;
  card.innerHTML = `
    <div class="fx-card-head">
      <span class="fx-card-name" title="${escapeHtml(ch.name)}">${escapeHtml(ch.name)}</span>
      <span class="fx-card-val">—</span>
    </div>
    <div class="fx-card-body">
      <div class="test-vfader fx-fader" role="slider" tabindex="0" aria-label="${escapeHtml(ch.name)}">
        <div class="test-vfader-fill"></div><div class="test-vfader-knob"></div>
      </div>
      <div class="fx-ranges"></div>
    </div>
    <div class="fx-card-ch">canal ${ch.offset}${fine ? '+' + fine.offset + ' · 16 bit' : ''}</div>`;

  const rangesEl = card.querySelector('.fx-ranges');
  const ranges = ch.ranges || [
    { from: 255, to: 255, label: 'Full' },
    { from: 128, to: 128, label: '50%' },
    { from: 0, to: 0, label: '0' },
  ];
  for (const r of ranges) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'fx-range' + (r.danger ? ' fx-range--danger' : '') + (r.proportional ? ' fx-range--prop' : '');
    b.dataset.from = r.from;
    b.dataset.to = r.to;
    b.innerHTML = `<span>${escapeHtml(r.label)}</span><small>${r.from === r.to ? r.from : `${r.from}–${r.to}`}</small>`;
    b.title = r.proportional ? 'Gama proporcional: toca para ir ao início e afina no fader' : '';
    b.addEventListener('click', () => {
      if (r.danger && !confirm(`${ch.name}: "${r.label}"${r.hold ? ` (manter ${r.hold})` : ''}.\n\nO valor fica a ser enviado até mudares este canal ou libertares a máquina. Continuar?`)) return;
      const v8 = r.proportional ? r.from : Math.round((r.from + r.to) / 2);
      fxSend(toPairs(fine ? v8 * 257 : v8));
    });
    rangesEl.appendChild(b);
  }

  // Fader vertical
  const fader = card.querySelector('.fx-fader');
  let dragging = false;
  const valAt = (y) => {
    const r = fader.getBoundingClientRect();
    return Math.round(Math.min(1, Math.max(0, 1 - (y - r.top) / r.height)) * max);
  };
  const show = (v) => {
    fxPaintCard(card, v, max);
    // Se for o Pan ou o Tilt, o ponto do pad X/Y acompanha.
    const xy = card.closest('.fx-cards')?.querySelector('.fx-xy-card');
    if (xy && xy._pt) {
      const v16 = fine ? v : v * 257;
      const isPan = xy._pt.pan.offset === ch.offset, isTilt = xy._pt.tilt.offset === ch.offset;
      if (isPan || isTilt) {
        const x = isPan ? v16 : Number(xy.dataset.x ?? 32768);
        const y = isTilt ? v16 : Number(xy.dataset.y ?? 32768);
        fxPaintXY(xy, x, y);
      }
    }
  };
  fader.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    fader.setPointerCapture(e.pointerId);
    dragging = true; pointerBusy = true; fader.classList.add('dragging');
    const v = valAt(e.clientY); show(v); fxSendThrottled(toPairs(v));
  });
  fader.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const v = valAt(e.clientY); show(v); fxSendThrottled(toPairs(v));
  });
  const end = (e) => {
    if (!dragging) return;
    dragging = false; pointerBusy = false; fader.classList.remove('dragging');
    fxSend(toPairs(valAt(e.clientY)));
  };
  fader.addEventListener('pointerup', end);
  fader.addEventListener('pointercancel', () => { dragging = false; pointerBusy = false; fader.classList.remove('dragging'); });
  fader.addEventListener('keydown', (e) => {
    const step = { ArrowUp: 1, ArrowDown: -1, PageUp: 16, PageDown: -16 }[e.key];
    if (step === undefined) return;
    e.preventDefault();
    const cur = Number(card.dataset.value || 0);
    const v = Math.min(max, Math.max(0, cur + step * (fine ? 257 : 1)));
    show(v); fxSendThrottled(toPairs(v));
  });
  fader.addEventListener('keyup', () => fxSend(toPairs(Number(card.dataset.value || 0))));

  card._fine = fine;
  return card;
}

// ------------------------------------------------------------------ Pan/Tilt XY
// Um quadrado: horizontal = pan, vertical = tilt (cima = máximo). Usa os
// canais fine quando existem (16 bits). "Fino" torna o arrasto relativo e
// 10x mais lento, para apontar com precisão.

function fxPanTiltChannels(mode) {
  const coarse = mode.channels.filter((c) => c.group === 'position' && !c.fineOf && !/speed|time|velocidade/i.test(c.name));
  const pan = coarse.find((c) => /^pan/i.test(c.name));
  const tilt = coarse.find((c) => /^tilt/i.test(c.name));
  if (!pan || !tilt) return null;
  const fineOf = (c) => mode.channels.find((x) => x.fineOf === c.offset) || null;
  return { pan, tilt, panFine: fineOf(pan), tiltFine: fineOf(tilt) };
}

function fxBuildPanTiltPad(mode) {
  const pt = fxPanTiltChannels(mode);
  if (!pt) return null;
  const pairsFor = (x, y) => { // x, y em 0..65535
    const out = [];
    const put = (c, fine, v) => {
      if (fine) { out.push([c.offset, v >> 8], [fine.offset, v & 255]); }
      else out.push([c.offset, Math.round(v / 257)]);
    };
    put(pt.pan, pt.panFine, x);
    put(pt.tilt, pt.tiltFine, y);
    return out;
  };

  const card = document.createElement('div');
  card.className = 'fx-card fx-xy-card';
  card.innerHTML = `
    <div class="fx-card-head">
      <span class="fx-card-name">Pan / Tilt</span>
      <span class="fx-card-val fx-xy-val">livre</span>
    </div>
    <div class="fx-xy" tabindex="0" aria-label="Pan e tilt">
      <div class="fx-xy-grid"></div>
      <div class="fx-xy-dot"></div>
      <span class="fx-xy-axis fx-xy-axis--x">PAN →</span>
      <span class="fx-xy-axis fx-xy-axis--y">TILT →</span>
    </div>
    <div class="fx-xy-actions">
      <button type="button" class="btn btn--sm" data-xy="center">Centro</button>
      <label class="fx-check"><input type="checkbox" data-xy="fine" ${fx.xyFine ? 'checked' : ''}/> Fino</label>
    </div>
    <div class="fx-card-ch">pan canal ${pt.pan.offset}${pt.panFine ? '+' + pt.panFine.offset : ''} · tilt canal ${pt.tilt.offset}${pt.tiltFine ? '+' + pt.tiltFine.offset : ''}</div>`;

  const padEl = card.querySelector('.fx-xy');
  let drag = null;
  const clamp = (v) => Math.min(65535, Math.max(0, Math.round(v)));
  const absAt = (e) => {
    const r = padEl.getBoundingClientRect();
    return [clamp(((e.clientX - r.left) / r.width) * 65535), clamp((1 - (e.clientY - r.top) / r.height) * 65535)];
  };
  const set = (x, y, final) => {
    fxPaintXY(card, x, y);
    // Faders de Pan/Tilt acompanham o pad em tempo real.
    const root = card.closest('.fx-cards');
    const sync = (c, fine, v) => {
      const fc = root?.querySelector(`.fx-card[data-offset="${c.offset}"]`);
      if (fc) fxPaintCard(fc, fine ? v : Math.round(v / 257), fine ? 65535 : 255);
    };
    sync(pt.pan, pt.panFine, x);
    sync(pt.tilt, pt.tiltFine, y);
    if (final) fxSend(pairsFor(x, y)); else fxSendThrottled(pairsFor(x, y));
  };
  padEl.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    padEl.setPointerCapture(e.pointerId);
    pointerBusy = true;
    padEl.classList.add('dragging');
    const cur = [Number(card.dataset.x ?? 32768), Number(card.dataset.y ?? 32768)];
    drag = { startX: e.clientX, startY: e.clientY, from: cur };
    if (!fx.xyFine) { const [x, y] = absAt(e); set(x, y); }
  });
  padEl.addEventListener('pointermove', (e) => {
    if (!drag) return;
    if (fx.xyFine) {
      const r = padEl.getBoundingClientRect();
      const dx = ((e.clientX - drag.startX) / r.width) * 65535 * 0.1;
      const dy = (-(e.clientY - drag.startY) / r.height) * 65535 * 0.1;
      set(clamp(drag.from[0] + dx), clamp(drag.from[1] + dy));
    } else {
      const [x, y] = absAt(e); set(x, y);
    }
  });
  const end = () => {
    if (!drag) return;
    drag = null; pointerBusy = false; padEl.classList.remove('dragging');
    set(Number(card.dataset.x), Number(card.dataset.y), true);
  };
  padEl.addEventListener('pointerup', end);
  padEl.addEventListener('pointercancel', end);
  padEl.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 2048 : 256;
    const d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] }[e.key];
    if (!d) return;
    e.preventDefault();
    set(clamp(Number(card.dataset.x ?? 32768) + d[0]), clamp(Number(card.dataset.y ?? 32768) + d[1]));
  });
  padEl.addEventListener('keyup', () => { if (card.dataset.x !== undefined) set(Number(card.dataset.x), Number(card.dataset.y), true); });
  card.querySelector('[data-xy="center"]').addEventListener('click', () => set(32768, 32768, true));
  card.querySelector('[data-xy="fine"]').addEventListener('change', (e) => { fx.xyFine = e.target.checked; });

  card._pt = pt;
  return card;
}

function fxPaintXY(card, x, y) {
  card.dataset.x = x;
  card.dataset.y = y;
  const dot = card.querySelector('.fx-xy-dot');
  dot.style.left = `${(x / 65535) * 100}%`;
  dot.style.top = `${(1 - y / 65535) * 100}%`;
  card.querySelector('.fx-xy-val').textContent = `Pan ${Math.round((x / 65535) * 100)}% · Tilt ${Math.round((y / 65535) * 100)}%`;
  card.classList.add('held');
}

function fxPaintCard(card, v, max) {
  card.dataset.value = v;
  card.classList.add('held');
  card.querySelector('.fx-fader').style.setProperty('--level', v / max);
  const v8 = max > 255 ? v >> 8 : v;
  card.querySelector('.fx-card-val').textContent = `${v8} · ${Math.round((v / max) * 100)}%`;
  card.querySelectorAll('.fx-range').forEach((b) => {
    b.classList.toggle('active', v8 >= Number(b.dataset.from) && v8 <= Number(b.dataset.to));
  });
}

// Actualiza faders/valores a partir do que o servidor tem preso (1.º aparelho).
function fxUpdateValues(root, sel) {
  const f = sel[0];
  if (!f || fx.patchOpen) return;
  const xy = root.querySelector('.fx-xy-card');
  if (xy && !xy.querySelector('.fx-xy.dragging')) {
    const { pan, tilt, panFine, tiltFine } = xy._pt;
    const read = (c, fine) => {
      const hi = fxHeld(f, c.offset);
      if (typeof hi !== 'number') return undefined;
      const lo = fine ? fxHeld(f, fine.offset) : undefined;
      return fine ? hi * 256 + (typeof lo === 'number' ? lo : 0) : hi * 257;
    };
    const x = read(pan, panFine), y = read(tilt, tiltFine);
    if (x === undefined || y === undefined) {
      xy.classList.remove('held');
      xy.querySelector('.fx-xy-dot').style.left = '50%';
      xy.querySelector('.fx-xy-dot').style.top = '50%';
      xy.querySelector('.fx-xy-val').textContent = 'livre';
      delete xy.dataset.x; delete xy.dataset.y;
    } else {
      fxPaintXY(xy, x, y);
    }
  }
  root.querySelectorAll('.fx-card:not(.fx-xy-card)').forEach((card) => {
    if (card.querySelector('.fx-fader.dragging')) return;
    const off = Number(card.dataset.offset);
    const coarse = fxHeld(f, off);
    const fine = card._fine ? fxHeld(f, card._fine.offset) : undefined;
    if (coarse === undefined || coarse === 'flash') {
      card.classList.remove('held');
      card.querySelector('.fx-fader').style.setProperty('--level', 0);
      card.querySelector('.fx-card-val').textContent = 'livre';
      card.querySelectorAll('.fx-range').forEach((b) => b.classList.remove('active'));
      delete card.dataset.value;
      return;
    }
    card.classList.add('held');
    if (card._fine) fxPaintCard(card, coarse * 256 + (typeof fine === 'number' ? fine : 0), 65535);
    else fxPaintCard(card, coarse, 255);
  });
  root.querySelectorAll('.fx-item').forEach((b) => {
    const it = fxById(b.dataset.id);
    const mode = it && fxMode(it);
    const held = mode && mode.channels.some((c) => fxHeld(it, c.offset) !== undefined);
    b.classList.toggle('held', !!held);
  });
}

// ------------------------------------------------------------------ Patch

function fxRenderPatch(main) {
  const types = Object.values(fx.lib).sort((a, b) => fxTypeLabel(a).localeCompare(fxTypeLabel(b)));
  if (types.length === 0) { main.innerHTML = '<p class="panel-hint">Biblioteca vazia.</p>'; return; }
  const draft = fx.patchDraft || (fx.patchDraft = { type: types[0].id, mode: types[0].modes[0].id, universe: 1, address: 1, count: 1, name: '' });
  if (!fx.lib[draft.type]) Object.assign(draft, { type: types[0].id, mode: types[0].modes[0].id });

  main.innerHTML = `
    <div class="fx-patch">
      <h4 class="test-card-title">Adicionar máquinas</h4>
      <div class="fx-patch-form">
        <label class="field fx-f-type"><span>Tipo</span><select data-p="type">${types.map((t) => `<option value="${t.id}">${escapeHtml(fxTypeLabel(t))}</option>`).join('')}</select></label>
        <label class="field fx-f-mode"><span>Modo</span><select data-p="mode"></select></label>
        <label class="field"><span>Universo</span><input data-p="universe" type="number" min="1" max="63999" /></label>
        <label class="field"><span>Endereço</span><input data-p="address" type="number" min="1" max="512" /></label>
        <label class="field"><span>Quantidade</span><input data-p="count" type="number" min="1" max="64" /></label>
        <label class="field fx-f-name"><span>Nome</span><input data-p="name" type="text" placeholder="ex.: Aura" /></label>
        <button type="button" class="btn btn--accent fx-f-add" data-p="add">Adicionar</button>
      </div>
      <p class="panel-hint fx-patch-hint"></p>
      <h4 class="test-card-title">Patch</h4>
      <div class="fx-patch-table"></div>
    </div>`;

  const q = (k) => main.querySelector(`[data-p="${k}"]`);
  const fillModes = () => {
    const def = fx.lib[draft.type];
    q('mode').innerHTML = def.modes.map((m) => `<option value="${m.id}">${escapeHtml(m.name)}</option>`).join('');
    if (!def.modes.some((m) => m.id === draft.mode)) draft.mode = def.modes[0].id;
    q('mode').value = draft.mode;
  };
  const hint = () => {
    const def = fx.lib[draft.type];
    const m = def.modes.find((x) => x.id === draft.mode);
    const n = Math.max(1, Number(draft.count) || 1);
    const last = Number(draft.address) + n * m.footprint - 1;
    main.querySelector('.fx-patch-hint').textContent =
      `${m.footprint} canais por máquina · ocupa ${draft.universe}.${draft.address}–${last}` + (last > 512 ? ' — NÃO CABE no universo' : '');
  };
  q('type').value = draft.type;
  fillModes();
  for (const k of ['universe', 'address', 'count', 'name']) q(k).value = draft[k];
  hint();
  q('type').addEventListener('change', () => { draft.type = q('type').value; fillModes(); hint(); });
  q('mode').addEventListener('change', () => { draft.mode = q('mode').value; hint(); });
  for (const k of ['universe', 'address', 'count', 'name']) q(k).addEventListener('input', () => { draft[k] = q(k).value; hint(); });
  q('add').addEventListener('click', async () => {
    try {
      const def = fx.lib[draft.type];
      const r = await api.post('/api/fixtures', { ...draft, name: draft.name || def.model });
      state.config.fixtures = r.fixtures;
      const m = def.modes.find((x) => x.id === draft.mode);
      draft.address = Number(draft.address) + r.created.length * m.footprint; // próximo livre
      fxMsg(`${r.created.length} máquina(s) adicionada(s).`);
      fx.patchOpen = true;
      document.getElementById('dmx-fixtures').dataset.key = '';
      renderPlay();
    } catch (e) {
      fxMsg('Erro: ' + e.message, true);
    }
  });

  fxRenderPatchTable(main.querySelector('.fx-patch-table'));
}

function fxOverlaps() {
  const out = new Set();
  const list = fxFixtures();
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = list[i], b = list[j];
      if (a.universe !== b.universe) continue;
      const ma = fxMode(a), mb = fxMode(b);
      if (!ma || !mb) continue;
      if (a.address <= b.address + mb.footprint - 1 && b.address <= a.address + ma.footprint - 1) { out.add(a.id); out.add(b.id); }
    }
  }
  return out;
}

function fxRenderPatchTable(el) {
  const list = [...fxFixtures()].sort((a, b) => a.universe - b.universe || a.address - b.address);
  if (list.length === 0) { el.innerHTML = '<p class="panel-hint">Vazio.</p>'; return; }
  const overlaps = fxOverlaps();
  el.innerHTML = '';
  for (const f of list) {
    const def = fxDef(f), mode = fxMode(f);
    const row = document.createElement('div');
    row.className = 'fx-prow' + (overlaps.has(f.id) ? ' fx-prow--warn' : '');
    row.innerHTML = `
      <input class="fx-pname" type="text" value="${escapeHtml(f.name)}" />
      <span class="fx-ptype">${escapeHtml(fxTypeLabel(def))}<br><small>${escapeHtml(mode ? mode.name : f.mode)}</small></span>
      <input class="fx-pu" type="number" min="1" max="63999" value="${f.universe}" title="Universo" />
      <input class="fx-pa" type="number" min="1" max="512" value="${f.address}" title="Endereço" />
      <span class="fx-pend">–${mode ? f.address + mode.footprint - 1 : '?'}${overlaps.has(f.id) ? ' ⚠ sobrepõe' : ''}</span>
      <button type="button" class="btn btn--sm btn--danger" title="Apagar do patch">✕</button>`;
    const save = async () => {
      try {
        const r = await api.put(`/api/fixtures/${f.id}`, {
          name: row.querySelector('.fx-pname').value,
          universe: row.querySelector('.fx-pu').value,
          address: row.querySelector('.fx-pa').value,
        });
        state.config.fixtures = r.fixtures;
        fxMsg('');
      } catch (e) {
        fxMsg('Erro: ' + e.message, true);
      }
      renderPlay();
    };
    row.querySelectorAll('input').forEach((i) => i.addEventListener('change', save));
    row.querySelector('button').addEventListener('click', async () => {
      if (!confirm(`Apagar "${f.name}" do patch?`)) return;
      await fxRelease([f]);
      const r = await api.del(`/api/fixtures/${f.id}`);
      state.config.fixtures = r.fixtures;
      renderPlay();
    });
    el.appendChild(row);
  }
}
