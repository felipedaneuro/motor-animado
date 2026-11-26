// Editor de pós-produção — a prévia é a própria página do vídeo (render(t)) num iframe; o som são as faixas
// (out/stems/*.m4a) tocadas pela Web Audio com um volume por faixa; tudo o que muda vai para <projeto>/edit.json.
const $ = s => document.querySelector(s);
const dbToGain = db => Math.pow(10, db / 20);
const fmt = t => { t = Math.max(0, t); const m = Math.floor(t / 60), s = t - m * 60; return `${String(m).padStart(2, '0')}:${s.toFixed(2).padStart(5, '0')}`; };
const FPS = 24; let SCALE = 1 / 3;
const TRACK_H = 26, RULER_H = 22;

const S = {
  id: null, info: null, edit: {}, def: null, cur: null, meta: null, dur: 60, t: 0, playing: false,
  ctx: null, master: null, nodes: {}, buffers: {}, peaks: {}, sources: [], c0: 0, t0: 0, pxs: 18, saveTimer: null, reloadTimer: null,
};

// ---------------------------------------------------------------- edit.json helpers
function ed(path, value) {                    // set edit at a dotted path (value undefined = delete)
  const keys = path.split('.'); let o = S.edit;
  for (let i = 0; i < keys.length - 1; i++) o = o[keys[i]] = o[keys[i]] || {};
  if (value === undefined) delete o[keys.at(-1)]; else o[keys.at(-1)] = value;
}
const get = (path, d) => path.split('.').reduce((o, k) => (o && k in o ? o[k] : undefined), S.edit) ?? d;
function save(reloadPreview = false) {
  $('#salvo').textContent = 'salvando…'; $('#salvo').className = 'chip';
  clearTimeout(S.saveTimer);
  S.saveTimer = setTimeout(async () => {
    const r = await fetch(`/api/projeto/${S.id}/edit`, { method: 'PUT', body: JSON.stringify(S.edit) });
    $('#salvo').textContent = r.ok ? 'salvo' : 'erro ao salvar'; $('#salvo').className = 'chip ' + (r.ok ? 'ok' : 'err');
    if (reloadPreview) reloadFrame();
    staleCheck();
  }, 350);
}
function staleCheck() {
  const a = JSON.stringify(S.edit.timing || {}), b = JSON.stringify((S.meta && S.meta.timing) || {});
  const stale = S.meta && a !== b;
  $('#aviso').hidden = !stale && !!S.meta;
  $('#aviso').textContent = !S.meta ? 'sem faixas de som: clique em "Atualizar som da prévia"' : 'falas ou momentos mudaram: o som da prévia está desatualizado';
}

// ---------------------------------------------------------------- projects
async function loadProjects() {
  const list = await (await fetch('/api/projetos')).json();
  const sel = $('#projeto'); sel.innerHTML = '';
  for (const p of list) { const o = document.createElement('option'); o.value = p.id; o.textContent = `${p.kind === 'motor' ? '[painel] ' : ''}${p.title}  (${p.id})${p.stems ? '' : ' · sem faixas'}`; sel.append(o); }
  const want = localStorage.getItem('editor.projeto'); if (want && list.some(p => p.id === want)) sel.value = want;
  sel.onchange = () => openProject(sel.value);
  if (sel.value) openProject(sel.value);
}
async function openProject(id) {
  stop(); S.id = id; localStorage.setItem('editor.projeto', id);
  S.info = await (await fetch(`/api/projeto/${id}`)).json();
  S.edit = S.info.edit || {}; delete S.edit.atualizado; S.meta = S.info.stemsMeta;
  S.dur = (S.meta && S.meta.dur) || S.info.dur || 60; S.t = Math.min(S.t, S.dur);
  $('#stageMsg').hidden = false; $('#stageMsg').textContent = 'carregando a prévia…';
  setButtons();
  S.def = S.info.kind === 'lemo' ? await readEditable(`/p/${id}/${S.info.page}?original=1`, true) : null;
  await reloadFrame();
  await loadStems();
  buildMixer(); buildClips(); buildLayers(); buildMoments(); layoutTimeline(); draw();
  $('#salvo').textContent = 'salvo'; $('#salvo').className = 'chip ok'; staleCheck();
  if (S.info.job) watchJob(S.info.job.id);
}
// the defaults (what the code says without edit.json) come from a hidden copy of the page
function readEditable(src, hidden) {
  return new Promise(resolve => {
    const f = hidden ? document.createElement('iframe') : $('#frame');
    if (hidden) { f.style.cssText = 'position:absolute;width:1080px;height:1920px;left:-99999px;top:0'; document.body.append(f); }
    f.onload = () => {
      const t0 = performance.now();
      const poll = () => {
        const w = f.contentWindow;
        const hf = w && w.__hf && w.__hf.buildReady && Object.keys(w.__hf.buildReady).length;   // cena HyperFrames (motor-animado)
        if (hf && !f._hf) { f._hf = true; Promise.all(Object.values(w.__hf.buildReady)).then(() => { w.READY = true; }); }
        if (w && w.READY) { const e = w.EDITABLE ? JSON.parse(JSON.stringify(w.EDITABLE)) : null; if (hidden) f.remove(); resolve(e); }
        else if (performance.now() - t0 > 20000) { if (hidden) f.remove(); resolve(null); }
        else setTimeout(poll, 60);
      };
      poll();
    };
    f.src = src;
  });
}
async function reloadFrame() {
  const fr = $('#frame');
  S.cur = await readEditable(`/p/${S.id}/${S.info.page}?t=${Date.now()}`, false);
  const ok = fr.contentWindow && (typeof fr.contentWindow.render === 'function' || !!fr.contentWindow.__hf);
  $('#stageMsg').hidden = ok;
  if (!ok) $('#stageMsg').textContent = 'esta página não expõe render(t) nem a cena HyperFrames: a prévia ao vivo não funciona aqui';
  if (S.cur && S.cur.dur) S.dur = Math.max(S.dur, S.cur.dur);
  $('#vin').src = S.info.vinheta ? `/p/${S.id}/out/vinheta.mp4` : '';
  paint(S.t); drawTimelineSoon();
}

// ---------------------------------------------------------------- audio
function ensureCtx() {
  if (S.ctx) return;
  S.ctx = new AudioContext({ sampleRate: 48000 });
  S.master = S.ctx.createGain(); S.master.connect(S.ctx.destination);
}
async function loadStems() {
  ensureCtx(); S.buffers = {}; S.peaks = {}; S.nodes = {};
  if (!S.meta) return;
  await Promise.all(S.meta.stems.map(async st => {
    const data = await (await fetch(`/p/${S.id}/${st.file}?v=${Date.now()}`)).arrayBuffer();
    const buf = await S.ctx.decodeAudioData(data); S.buffers[st.id] = buf; S.peaks[st.id] = peaks(buf, 4000);
  }));
  for (const st of S.meta.stems) {
    const clip = S.ctx.createGain(), g = S.ctx.createGain(), an = S.ctx.createAnalyser(); an.fftSize = 512;
    clip.connect(g); g.connect(an); an.connect(S.master);
    S.nodes[st.id] = { clip, g, an, buf: new Float32Array(512) };
  }
  applyGains();
}
function peaks(buf, n) {
  const d = buf.getChannelData(0), step = Math.max(1, Math.floor(d.length / n)), out = new Float32Array(n);
  for (let i = 0; i < n; i++) { let m = 0; for (let j = i * step, e = Math.min(d.length, j + step); j < e; j++) { const v = Math.abs(d[j]); if (v > m) m = v; } out[i] = m; }
  const mx = Math.max(...out) || 1; return out.map(v => Math.sqrt(v / mx));
}
const tracks = () => (S.meta ? S.meta.stems : []);
function trackGain(id) {
  const tr = get(`audio.tracks.${id}`, {}), solo = tracks().some(s => get(`audio.tracks.${s.id}.solo`, false));
  if (tr.mute || (solo && !tr.solo)) return 0;
  const st = tracks().find(s => s.id === id);
  return dbToGain(tr.db || 0) * (st && st.base !== undefined ? st.base : 1);   // base: o volume que o mix do projeto já usa
}
function applyGains() {
  if (!S.ctx) return;
  for (const st of tracks()) { const n = S.nodes[st.id]; if (n) n.g.gain.setTargetAtTime(trackGain(st.id), S.ctx.currentTime, 0.015); }
  S.master.gain.setTargetAtTime(dbToGain(get('audio.master_db', 0)), S.ctx.currentTime, 0.015);
  scheduleClipGains();
}
function clipDb(id) { return get(`audio.clips.${id}.db`, 0); }
function scheduleClipGains() {                // the voice track's volume follows each clip's own setting
  const n = S.nodes.voz; if (!n || !S.meta) return;
  const p = n.clip.gain; p.cancelScheduledValues(0);
  const now = S.ctx.currentTime, tNow = S.playing ? S.t0 + (now - S.c0) : S.t;
  const at = t => S.meta.clips.find(c => t >= c.t && t < c.t + c.d + 0.5);
  const c = at(tNow); p.setValueAtTime(dbToGain(c ? clipDb(c.id) : 0), now);
  if (!S.playing) return;
  for (const cl of S.meta.clips) {
    const a = cl.t - tNow, b = cl.t + cl.d + 0.5 - tNow;
    if (a > 0) p.setValueAtTime(dbToGain(clipDb(cl.id)), now + a);
    if (b > 0) p.setValueAtTime(1, now + b);
  }
}
function play() {
  if (S.playing) return; ensureCtx(); S.ctx.resume();
  if (S.t >= S.dur - 0.05) S.t = 0;
  S.playing = true; S.c0 = S.ctx.currentTime + 0.05; S.t0 = S.t;
  for (const st of tracks()) {
    const b = S.buffers[st.id]; if (!b) continue;
    const src = S.ctx.createBufferSource(); src.buffer = b; src.connect(S.nodes[st.id].clip);
    src.start(S.c0, Math.min(S.t, b.duration)); S.sources.push(src);
  }
  scheduleClipGains(); $('#btnPlay').textContent = '❚❚'; loop();
}
function stop() {
  if (!S.playing) return;
  S.playing = false; S.sources.forEach(s => { try { s.stop(); } catch (e) { } }); S.sources = [];
  $('#btnPlay').textContent = '▶︎'; $('#vin').pause(); scheduleClipGains();
}
function seek(t) { const was = S.playing; stop(); S.t = Math.max(0, Math.min(S.dur, t)); paint(S.t); draw(); if (was) play(); }

// ---------------------------------------------------------------- preview frame
function paint(t) {
  const w = $('#frame').contentWindow;
  try {
    if (w && w.render) w.render(t);
    else if (w && w.__hf) { w.__hfThreeTime = t; w.dispatchEvent(new w.CustomEvent('hf-seek', { detail: { time: t } })); }   // cena do motor-animado
  } catch (e) { console.error(e); }
  // the closing vignette is laid in by the build; here it plays on top of the page, below the top band
  const v = $('#vin'), T = (S.cur && S.cur.T) || {}, vin = T.vin, on = get('layers.vinheta.visible', true);
  if (vin && on && S.info && S.info.vinheta && t >= vin[0] && t < vin[0] + 7) {
    v.style.display = 'block';
    const want = t - vin[0];
    if (S.playing) { if (v.paused || Math.abs(v.currentTime - want) > 0.15) { v.currentTime = want; v.play().catch(() => { }); } }
    else { v.pause(); if (Math.abs(v.currentTime - want) > 0.02) v.currentTime = want; }
  } else { v.style.display = 'none'; if (!v.paused) v.pause(); }
  $('#tc').textContent = `${fmt(t)} / ${fmt(S.dur)}`;
}
function loop() {
  if (!S.playing) return;
  S.t = S.t0 + Math.max(0, S.ctx.currentTime - S.c0);
  if (S.t >= S.dur) { S.t = S.dur; stop(); }
  paint(S.t); draw(); meters();
  requestAnimationFrame(loop);
}
function meters() {
  for (const st of tracks()) {
    const n = S.nodes[st.id], el = document.querySelector(`.meter[data-id="${st.id}"] i`); if (!n || !el) continue;
    n.an.getFloatTimeDomainData(n.buf); let m = 0; for (const v of n.buf) m = Math.max(m, Math.abs(v));
    const db = 20 * Math.log10(m + 1e-6); el.style.height = `${Math.max(0, Math.min(100, (db + 60) / 60 * 100))}%`;
  }
}

// ---------------------------------------------------------------- side panels
function dbControl(value, onInput, min = -40, max = 12) {
  const wrap = document.createElement('div'); wrap.className = 'ctrl';
  const r = Object.assign(document.createElement('input'), { type: 'range', min, max, step: 0.5, value });
  const n = Object.assign(document.createElement('input'), { type: 'number', min, max, step: 0.5, value });
  const set = v => { v = Math.max(min, Math.min(max, +v || 0)); r.value = n.value = v; onInput(v); };
  r.oninput = () => set(r.value); n.onchange = () => set(n.value);
  r.ondblclick = () => set(0);
  wrap.append(r, n, Object.assign(document.createElement('span'), { className: 'sub', textContent: 'dB' }));
  return wrap;
}
function buildMixer() {
  const box = $('#mixer'); box.innerHTML = '';
  if (!S.meta) { box.innerHTML = '<p class="hint">Este projeto ainda não tem faixas de som separadas. Clique em "Atualizar som da prévia" (o mix.py precisa gravar out/stems/).</p>'; return; }
  const strip = (id, label, kind, master = false) => {
    const el = document.createElement('div'); el.className = 'strip' + (master ? ' master' : '');
    const path = master ? 'audio.master_db' : `audio.tracks.${id}.db`;
    el.innerHTML = `<div class="nm"><b>${label}</b><br>${master ? 'saída' : kind}</div>`;
    const row = document.createElement('div'); row.className = 'faderRow';
    const f = Object.assign(document.createElement('input'), { type: 'range', min: -40, max: 12, step: 0.5, value: get(path, 0), className: 'fader' });
    const meter = document.createElement('div'); meter.className = 'meter'; meter.dataset.id = id; meter.innerHTML = '<i></i>';
    row.append(f); if (!master) row.append(meter); el.append(row);
    const db = Object.assign(document.createElement('input'), { type: 'number', min: -40, max: 12, step: 0.5, value: get(path, 0), className: 'db' });
    const set = v => { v = Math.max(-40, Math.min(12, +v || 0)); f.value = db.value = v; ed(path, v || undefined); applyGains(); save(); syncHeads(); };
    f.oninput = () => set(f.value); db.onchange = () => set(db.value); f.ondblclick = () => set(0);
    el.append(db);
    if (!master) {
      const ms = document.createElement('div'); ms.className = 'ms';
      for (const [k, txt] of [['mute', 'M'], ['solo', 'S']]) {
        const b = document.createElement('button'); b.textContent = txt; b.className = (k === 'mute' ? 'm' : 's') + (get(`audio.tracks.${id}.${k}`, false) ? ' on' : '');
        b.dataset.track = id; b.dataset.k = k;
        b.onclick = () => toggle(id, k); ms.append(b);
      }
      el.append(ms);
    }
    box.append(el);
  };
  for (const st of S.meta.stems) strip(st.id, st.label, st.kind === 'efeito' && st.events.length ? `efeito · ${st.events.length}×` : st.kind);
  strip('master', 'Geral', '', true);
}
function toggle(id, k) {
  const v = !get(`audio.tracks.${id}.${k}`, false); ed(`audio.tracks.${id}.${k}`, v || undefined);
  document.querySelectorAll(`[data-track="${id}"][data-k="${k}"]`).forEach(b => b.classList.toggle('on', v));
  applyGains(); save(); draw();
}
function syncHeads() {
  for (const st of tracks()) { const el = document.querySelector(`.head[data-id="${st.id}"] .v`); if (el) el.textContent = `${(get(`audio.tracks.${st.id}.db`, 0)).toFixed(1)}`; }
}
function buildClips() {
  const box = $('#clips'); box.innerHTML = '';
  const defs = (S.def && S.def.voz) || {}, clips = S.meta ? S.meta.clips : [];
  const ids = Object.keys(defs).length ? Object.keys(defs) : clips.map(c => c.id);
  if (!ids.length) { box.innerHTML = '<p class="hint">Sem falas neste projeto.</p>'; return; }
  box.insertAdjacentHTML('beforeend', S.meta && S.meta.fixos ? '<p class="hint">Volume de cada frase (ouve na hora). A voz deste vídeo é uma tomada só, então o início das frases fica como está.</p>' : '<p class="hint">Volume de cada fala (ouve na hora) e onde ela começa (pede "Atualizar som da prévia").</p>');
  for (const id of ids) {
    const row = document.createElement('div'); row.className = 'row';
    const fixo = S.meta && S.meta.fixos, cm = S.meta ? S.meta.clips.find(c => c.id === id) : null;
    const start = fixo ? cm.t : get(`timing.voz.${id}`, defs[id]);
    if (get(`timing.voz.${id}`) !== undefined || clipDb(id)) row.classList.add('changed');
    const words = (S.meta && S.meta.clips.find(c => c.id === id)) || {};
    row.innerHTML = `<div><div class="lbl">${id}${cm && cm.texto ? ` · <span class="sub">${cm.texto.replace(/</g, '&lt;').slice(0, 70)}</span>` : ''}</div><div class="sub">começa em ${(+start).toFixed(2)} s${words.d ? ` · ${words.d.toFixed(1)} s` : ''}</div></div>`;
    const c = document.createElement('div'); c.className = 'ctrl';
    const st = Object.assign(document.createElement('input'), { type: 'number', step: 0.05, value: (+start).toFixed(2), title: 'início (s)' });
    st.onchange = () => { const v = +st.value; ed(`timing.voz.${id}`, Math.abs(v - defs[id]) < 1e-6 ? undefined : v); save(true); buildClips(); draw(); };
    if (fixo) st.disabled = true, st.title = 'a voz deste vídeo é uma tomada só: o início não muda aqui';
    c.append(Object.assign(document.createElement('span'), { className: 'sub', textContent: 'início' }), st,
      dbControl(clipDb(id), v => { ed(`audio.clips.${id}.db`, v || undefined); if (!v) ed(`audio.clips.${id}`, Object.keys(get(`audio.clips.${id}`, {})).length ? get(`audio.clips.${id}`) : undefined); scheduleClipGains(); save(); }, -20, 12));
    row.append(c); box.append(row);
  }
}
function buildLayers() {
  const box = $('#layers'); box.innerHTML = '';
  const L = (S.def && S.def.layers) || [];
  if (!L.length) { box.innerHTML = '<p class="hint">Esta página não declara camadas editáveis (window.EDITABLE.layers).</p>'; return; }
  for (const l of L) {
    const row = document.createElement('div'); row.className = 'row';
    const vis = get(`layers.${l.id}.visible`, true);
    if (get(`layers.${l.id}`)) row.classList.add('changed');
    row.innerHTML = `<div><div class="lbl">${l.label}</div>${l.obrigatorio ? `<div class="req">obrigatório: ${l.obrigatorio}</div>` : ''}${l.nota ? `<div class="sub">${l.nota}</div>` : ''}</div>`;
    const c = document.createElement('div'); c.className = 'ctrl';
    const cb = Object.assign(document.createElement('input'), { type: 'checkbox', checked: vis });
    cb.onchange = () => {
      if (!cb.checked && l.obrigatorio && !confirm(`"${l.label}" é obrigatório (${l.obrigatorio}). Esconder mesmo assim?`)) { cb.checked = true; return; }
      ed(`layers.${l.id}.visible`, cb.checked ? undefined : false); tidy(`layers.${l.id}`); save(true); buildLayers();
    };
    const lab = document.createElement('label'); lab.append(cb, ' visível'); c.append(lab);
    for (const [k, [mn, mx, stp]] of Object.entries(l.props || {})) {
      const dflt = k === 'deslocY' ? 0 : 1, val = get(`layers.${l.id}.${k}`, dflt);
      const r = Object.assign(document.createElement('input'), { type: 'range', min: mn, max: mx, step: stp, value: val, title: k });
      const out = Object.assign(document.createElement('span'), { className: 'sub', textContent: `${k} ${(+val).toFixed(2)}` });
      r.oninput = () => { out.textContent = `${k} ${(+r.value).toFixed(2)}`; };
      r.onchange = () => { ed(`layers.${l.id}.${k}`, +r.value === dflt ? undefined : +r.value); tidy(`layers.${l.id}`); save(true); };
      c.append(out, r);
    }
    row.append(c); box.append(row);
  }
}
function tidy(path) { const o = get(path); if (o && !Object.keys(o).length) ed(path, undefined); }
function buildMoments() {
  const box = $('#moments'); box.innerHTML = '';
  const T = (S.def && S.def.T) || {};
  if (!Object.keys(T).length) { box.innerHTML = '<p class="hint">Esta página não declara momentos editáveis (window.EDITABLE.T).</p>'; return; }
  for (const [k, dv] of Object.entries(T)) {
    const cur = get(`timing.T.${k}`, dv), arr = Array.isArray(dv);
    const row = document.createElement('div'); row.className = 'row' + (get(`timing.T.${k}`) !== undefined ? ' changed' : '');
    row.innerHTML = `<div><div class="lbl">${k}</div><div class="sub">original: ${arr ? dv.join(' → ') : dv}</div></div>`;
    const c = document.createElement('div'); c.className = 'ctrl';
    const vals = arr ? [...cur] : [cur];
    vals.forEach((v, i) => {
      const n = Object.assign(document.createElement('input'), { type: 'number', step: 0.05, value: (+v).toFixed(2) });
      n.onchange = () => { vals[i] = +n.value; setMoment(k, arr ? [...vals] : vals[0]); };
      c.append(n);
    });
    const back = document.createElement('button'); back.textContent = '↺'; back.title = 'voltar ao original';
    back.onclick = () => setMoment(k, undefined); c.append(back);
    row.append(c); box.append(row);
  }
}
function setMoment(k, v) {
  const dv = S.def.T[k];
  if (v !== undefined && JSON.stringify(v) === JSON.stringify(dv)) v = undefined;
  ed(`timing.T.${k}`, v); tidy('timing.T'); tidy('timing'); save(true); buildMoments(); draw();
}

// ---------------------------------------------------------------- timeline
let rows = [];
function layoutTimeline() {
  rows = [{ id: 'cenas', label: 'Cenas', kind: 'cenas' }, { id: 'momentos', label: 'Momentos', kind: 'momentos' }];
  for (const st of tracks()) rows.push({ id: st.id, label: st.label, kind: st.kind, st });
  const heads = $('#heads'); heads.innerHTML = '<div class="head ruler">tempo</div>';
  for (const r of rows) {
    const h = document.createElement('div'); h.className = 'head'; h.dataset.id = r.id;
    h.innerHTML = `<span class="t">${r.label}</span>`;
    if (r.st) {
      h.insertAdjacentHTML('beforeend', `<span class="v">${(get(`audio.tracks.${r.id}.db`, 0)).toFixed(1)}</span>`);
      for (const [k, txt] of [['mute', 'M'], ['solo', 'S']]) {
        const b = document.createElement('button'); b.textContent = txt; b.className = (k === 'mute' ? 'm' : 's') + (get(`audio.tracks.${r.id}.${k}`, false) ? ' on' : '');
        b.dataset.track = r.id; b.dataset.k = k; b.onclick = () => toggle(r.id, k); h.append(b);
      }
    }
    heads.append(h);
  }
  draw();
}
let drawQueued = false;
function drawTimelineSoon() { if (!drawQueued) { drawQueued = true; requestAnimationFrame(() => { drawQueued = false; draw(); }); } }
function draw() {
  const cv = $('#tl'), lanes = $('#lanes'); if (!cv) return;
  const W = Math.max(lanes.clientWidth, Math.ceil(S.dur * S.pxs) + 40), H = RULER_H + rows.length * TRACK_H, dpr = devicePixelRatio || 1;
  if (cv.width !== W * dpr || cv.height !== H * dpr) { cv.width = W * dpr; cv.height = H * dpr; cv.style.width = W + 'px'; cv.style.height = H + 'px'; }
  const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
  const X = t => 10 + t * S.pxs;
  // ruler
  g.fillStyle = '#1b1e27'; g.fillRect(0, 0, W, RULER_H); g.fillStyle = '#9aa0b2'; g.font = '11px sans-serif';
  const step = S.pxs > 40 ? 1 : S.pxs > 15 ? 5 : 10;
  for (let s = 0; s <= S.dur; s += step) { g.fillRect(X(s), RULER_H - 8, 1, 8); g.fillText(fmt(s).replace(/\.00$/, ''), X(s) + 3, 12); }
  const T = (S.cur && S.cur.T) || {}, shots = (S.cur && S.cur.shots) || [];
  rows.forEach((r, i) => {
    const y = RULER_H + i * TRACK_H;
    g.fillStyle = i % 2 ? '#1d2029' : '#1a1d25'; g.fillRect(0, y, W, TRACK_H);
    g.fillStyle = '#262a37'; g.fillRect(0, y + TRACK_H - 1, W, 1);
    if (r.kind === 'cenas') {
      shots.forEach((s, k) => { const e = shots[k + 1] ?? S.dur; g.fillStyle = k % 2 ? '#2b3550' : '#33405f'; g.fillRect(X(s), y + 3, (e - s) * S.pxs - 1, TRACK_H - 6); g.fillStyle = '#cfd5e6'; g.fillText(`S${k + 1}`, X(s) + 3, y + 17); });
    } else if (r.kind === 'momentos') {
      for (const [k, v] of Object.entries(T)) {
        const ts = Array.isArray(v) ? v : [v], moved = get(`timing.T.${k}`) !== undefined;
        ts.forEach((tv, j) => { g.fillStyle = moved ? '#BF8E63' : '#8b93ad'; g.fillRect(X(tv) - 1, y + 3, 2, TRACK_H - 6); if (j === 0 && S.pxs > 12) { g.fillStyle = '#9aa0b2'; g.fillText(k, X(tv) + 3, y + 16); } });
      }
    } else {
      const pk = S.peaks[r.id], buf = S.buffers[r.id], muted = trackGain(r.id) === 0;
      if (pk && buf) {
        g.fillStyle = muted ? '#3a3f50' : r.kind === 'voz' ? '#BF8E63' : r.kind === 'trilha' ? '#5b74c9' : '#4fb17f';
        const n = pk.length, mid = y + TRACK_H / 2, amp = (TRACK_H - 6) / 2, gain = Math.min(2, trackGain(r.id));
        const x0 = Math.max(0, Math.floor((lanes.scrollLeft - 10) / S.pxs / buf.duration * n)), x1 = Math.min(n, Math.ceil((lanes.scrollLeft + lanes.clientWidth) / S.pxs / buf.duration * n));
        for (let k = x0; k < x1; k++) { const x = X(k / n * buf.duration), h = Math.max(0.5, pk[k] * amp * (gain > 0 ? 1 : 0.3)); g.fillRect(x, mid - h, Math.max(1, S.pxs * buf.duration / n), h * 2); }
      }
      if (r.kind === 'voz' && S.meta) {
        for (const c of S.meta.clips) {
          const start = get(`timing.voz.${c.id}`, c.t), moved = Math.abs(start - c.t) > 1e-6;
          g.strokeStyle = moved ? '#ffffff' : '#e7c9a8'; g.lineWidth = 1; g.strokeRect(X(start) + 0.5, y + 2.5, c.d * S.pxs, TRACK_H - 5);
          g.fillStyle = '#fff'; if (S.pxs > 10) g.fillText(c.id + (clipDb(c.id) ? ` ${clipDb(c.id) > 0 ? '+' : ''}${clipDb(c.id)}` : ''), X(start) + 3, y + 11);
        }
      }
      if (r.st && r.st.events && r.st.events.length) { g.fillStyle = '#ffffff55'; for (const e of r.st.events) g.fillRect(X(e), y + 1, 1, 4); }
    }
  });
  g.fillStyle = '#e0675b'; g.fillRect(X(S.t) - 0.5, 0, 2, H);
  if (S.playing) { const px = X(S.t); if (px > lanes.scrollLeft + lanes.clientWidth - 40 || px < lanes.scrollLeft) lanes.scrollLeft = px - 60; }
}
function hit(ev) {
  const lanes = $('#lanes'), rect = $('#tl').getBoundingClientRect();
  const x = ev.clientX - rect.left, y = ev.clientY - rect.top, t = (x - 10) / S.pxs, ri = Math.floor((y - RULER_H) / TRACK_H);
  return { t, row: rows[ri], y, x, lanes };
}
let drag = null;
function setupTimeline() {
  const cv = $('#tl');
  cv.onmousedown = ev => {
    const h = hit(ev); if (!h.row) return seek(h.t);
    const near = (tt) => Math.abs(tt - h.t) * S.pxs < 6;
    if (h.row.kind === 'voz' && S.meta && !S.meta.fixos) {
      const c = S.meta.clips.find(c => { const s = get(`timing.voz.${c.id}`, c.t); return h.t >= s && h.t <= s + c.d; });
      if (c) { drag = { kind: 'clip', id: c.id, off: h.t - get(`timing.voz.${c.id}`, c.t), def: (S.def && S.def.voz && S.def.voz[c.id]) ?? c.t }; return; }
    }
    if (h.row.kind === 'momentos') {
      const T = (S.cur && S.cur.T) || {};
      for (const [k, v] of Object.entries(T)) {
        const arr = Array.isArray(v) ? v : [v];
        const j = arr.findIndex(near); if (j >= 0) { drag = { kind: 'moment', k, j, arr: Array.isArray(v) }; return; }
      }
    }
    seek(h.t); drag = { kind: 'seek' };
  };
  window.addEventListener('mousemove', ev => {
    if (!drag) return; const h = hit(ev), t = Math.max(0, Math.round(h.t * 20) / 20);
    if (drag.kind === 'seek') return seek(h.t);
    if (drag.kind === 'clip') { const v = Math.max(0, Math.round((h.t - drag.off) * 20) / 20); ed(`timing.voz.${drag.id}`, Math.abs(v - drag.def) < 1e-6 ? undefined : v); drag.moved = true; draw(); }
    if (drag.kind === 'moment') {
      const cur = S.cur.T[drag.k]; if (drag.arr) { cur[drag.j] = t; } else S.cur.T[drag.k] = t; drag.moved = true; draw();
    }
  });
  window.addEventListener('mouseup', () => {
    if (!drag) return; const d = drag; drag = null;
    if (d.kind === 'clip' && d.moved) { tidy('timing.voz'); tidy('timing'); save(true); buildClips(); }
    if (d.kind === 'moment' && d.moved) setMoment(d.k, JSON.parse(JSON.stringify(S.cur.T[d.k])));
  });
  $('#lanes').addEventListener('wheel', ev => { if (!ev.ctrlKey && !ev.metaKey) return; ev.preventDefault(); zoom(ev.deltaY < 0 ? 1.2 : 1 / 1.2); }, { passive: false });
  $('#lanes').addEventListener('scroll', drawTimelineSoon);
  $('#zoomIn').onclick = () => zoom(1.4); $('#zoomOut').onclick = () => zoom(1 / 1.4);
  new ResizeObserver(drawTimelineSoon).observe($('#lanes'));
}
function zoom(k) { S.pxs = Math.max(4, Math.min(240, S.pxs * k)); draw(); }

// ---------------------------------------------------------------- jobs (build.sh) and versions
function setButtons(busy = false) {
  const m = (S.info && S.info.modos) || [], can = S.info && S.info.build;
  $('#btnStems').hidden = !m.includes('stems'); $('#btnFull').hidden = !m.includes('full');
  $('#btnStems').disabled = busy || !can || !m.includes('stems'); $('#btnAudio').disabled = busy || !can || !m.includes('audio'); $('#btnFull').disabled = busy || !can || !m.includes('full');
  $('#btnAudio').title = S.info && S.info.kind === 'motor' ? 'Mixa de novo voz, efeitos e trilha com os volumes daqui, sobre o último render (o mixar.py do motor)' : 'Gera um vídeo novo com a mesma imagem e o som com os volumes atuais';
}
let jobTimer = null;
async function runJob(modo) {
  const label = { stems: 'Atualizar som da prévia', audio: 'Exportar com novo som', full: 'Exportar vídeo completo' }[modo];
  if (modo === 'full' && !confirm('Renderizar o vídeo inteiro de novo? Leva cerca de 1 minuto e cria uma versão nova (não apaga as anteriores).')) return;
  clearTimeout(S.saveTimer); await fetch(`/api/projeto/${S.id}/edit`, { method: 'PUT', body: JSON.stringify(S.edit) });
  const r = await fetch(`/api/projeto/${S.id}/job`, { method: 'POST', body: JSON.stringify({ modo }) });
  const j = await r.json(); if (!r.ok) return alert(j.erro);
  $('#jobTitle').textContent = label; watchJob(j.id);
}
function watchJob(jid) {
  $('#drawer').hidden = false; setButtons(true);
  clearInterval(jobTimer);
  jobTimer = setInterval(async () => {
    const j = await (await fetch(`/api/job/${jid}`)).json();
    $('#jobLog').textContent = j.log.split('\n').filter(l => !/^w\d+ /.test(l)).slice(-40).join('\n'); $('#jobLog').scrollTop = 1e9;
    const secs = Math.round(((j.fim || Date.now()) - j.inicio) / 1000);
    $('#jobState').textContent = j.estado === 'rodando' ? `rodando · ${secs} s` : j.estado === 'ok' ? `pronto · ${secs} s${j.saida ? ' · ' + j.saida : ''}` : 'erro';
    $('#jobState').className = 'chip ' + (j.estado === 'ok' ? 'ok' : j.estado === 'erro' ? 'err' : '');
    if (j.estado !== 'rodando') {
      clearInterval(jobTimer); setButtons(false);
      if (j.estado === 'ok') {
        const info = await (await fetch(`/api/projeto/${S.id}`)).json(); S.info = info; S.meta = info.stemsMeta;
        await loadStems(); buildMixer(); buildClips(); layoutTimeline(); staleCheck();
        if (j.saida) openVersions(j.saida);
      }
    }
  }, 800);
}
async function openVersions(pick) {
  const info = await (await fetch(`/api/projeto/${S.id}`)).json(); S.info = info;
  const ul = $('#vlist'); ul.innerHTML = '';
  for (const v of info.versions) {
    const li = document.createElement('li'); li.textContent = `${v.file}  ·  ${new Date(v.mtime).toLocaleString('pt-BR')}`;
    li.onclick = () => { ul.querySelectorAll('li').forEach(x => x.classList.remove('on')); li.classList.add('on'); $('#vplayer').src = `/p/${S.id}/${encodeURIComponent(v.file)}`; };
    ul.append(li);
    if ((pick && v.file === pick) || (!pick && ul.children.length === 1)) li.click();
  }
  $('#modal').hidden = false;
}

// ---------------------------------------------------------------- wiring
function setup() {
  const fit = () => {                         // the 9:16 preview takes the height the work area has
    const h = $('.work').clientHeight - 64; SCALE = Math.max(0.15, Math.min(0.5, h / 1920));
    const st = $('#stage'); st.style.width = 1080 * SCALE + 'px'; st.style.height = 1920 * SCALE + 'px';
    $('#frame').style.transform = `scale(${SCALE})`;
    const v = $('#vin'); v.style.transform = `scale(${SCALE})`; v.style.top = (132 * SCALE) + 'px';
    v.style.height = (1920 - 132) + 'px'; v.style.objectFit = 'none'; v.style.objectPosition = 'center bottom';
  };
  fit(); new ResizeObserver(fit).observe($('.work'));
  document.querySelectorAll('.tabs button').forEach(b => b.onclick = () => {
    document.querySelectorAll('.tabs button').forEach(x => x.classList.toggle('on', x === b));
    document.querySelectorAll('.tab').forEach(x => x.classList.toggle('on', x.id === 'tab-' + b.dataset.tab));
  });
  $('#btnPlay').onclick = () => (S.playing ? stop() : play());
  $('#btnStart').onclick = () => seek(0);
  $('#btnBack').onclick = () => seek(S.t - 1 / FPS); $('#btnFwd').onclick = () => seek(S.t + 1 / FPS);
  $('#btnStems').onclick = () => runJob('stems'); $('#btnAudio').onclick = () => runJob('audio'); $('#btnFull').onclick = () => runJob('full');
  $('#btnVersoes').onclick = () => openVersions(); $('#closeModal').onclick = () => { $('#modal').hidden = true; $('#vplayer').pause(); };
  $('#closeDrawer').onclick = () => ($('#drawer').hidden = true);
  window.addEventListener('keydown', ev => {
    if (/INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) return;
    if (ev.code === 'Space') { ev.preventDefault(); S.playing ? stop() : play(); }
    if (ev.code === 'ArrowLeft') seek(S.t - (ev.shiftKey ? 1 : 1 / FPS));
    if (ev.code === 'ArrowRight') seek(S.t + (ev.shiftKey ? 1 : 1 / FPS));
    if (ev.code === 'Home') seek(0);
  });
  setupTimeline();
  loadProjects();
}
setup();
