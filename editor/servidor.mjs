// Editor de pós-produção — servidor local (Node puro, sem pacotes).
//   node editor/servidor.mjs          → http://127.0.0.1:4850
//   PROJETOS=<pasta>[:<pasta>…]       onde procurar projetos (padrão: videos/ do pacote)
// Dois formatos de projeto:
//   lemo  — filme do Lemo-Opuscar: index.html + events.json na raiz, faixas em out/stems/, build.sh com MODE/OUT
//   motor — vídeo do passo a passo do painel (motor-animado): cena/index.html (HyperFrames), voz/voz.wav,
//           som/efeitos.wav e som/musica.wav; a exportação refaz só o som, com o mixar.py do motor, sobre o último render
// As escolhas do painel ficam em <projeto>/edit.json; cada exportação vira uma versão nova.
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOTS = (process.env.PROJETOS || path.join(HERE, '..', 'videos')).split(path.delimiter).filter(Boolean).map(p => path.resolve(p));
const PORT = +(process.env.PORTA || 4850);
const PUBLIC = path.join(HERE, 'public');
const LIB = path.resolve(process.env.LIB || path.join(os.homedir(), 'lemo-opuscar'));       // three.js para a prévia dos filmes Lemo em WebGL
const MOTOR_PY = process.env.MOTOR_PY || [path.join(HERE, '..', 'motor-animado', 'ferramentas', 'py'),
  path.join(os.homedir(), '.claude', 'skills', 'motor-animado', 'ferramentas', 'py')].find(p => fs.existsSync(p));
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.ttf': 'font/ttf', '.woff2': 'font/woff2', '.woff': 'font/woff', '.mp4': 'video/mp4',
  '.m4a': 'audio/mp4', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.txt': 'text/plain; charset=utf-8', '.srt': 'text/plain; charset=utf-8',
};
const jobs = new Map(), running = new Map();

// ---------------------------------------------------------------- helpers
const send = (res, code, body, type = 'application/json; charset=utf-8') => {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
};
const exists = p => fs.existsSync(p);
const readJSON = (p, d = null) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return d; } };
function inside(base, rel) {                       // resolve rel dentro de base, recusando o que tentar sair dela
  const p = path.resolve(base, '.' + path.sep + rel);
  return p === base || p.startsWith(base + path.sep) ? p : null;
}
async function body(req, limit = 2e6) {
  let n = 0; const chunks = [];
  for await (const c of req) { n += c.length; if (n > limit) throw new Error('corpo grande demais'); chunks.push(c); }
  return Buffer.concat(chunks).toString('utf8');
}
const findDir = id => { if (!/^[^/\\]+$/.test(id) || id.startsWith('.')) return null; for (const r of ROOTS) { const d = inside(r, id); if (d && exists(d)) return d; } return null; };

// ---------------------------------------------------------------- the motor-animado format
const motorVideos = dir => fs.readdirSync(dir).filter(f => /^video-v(\d+)\.mp4$/.test(f)).sort((a, b) => +b.match(/\d+/)[0] - +a.match(/\d+/)[0]);
function motorBase(dir) {                           // os volumes da última mixagem do motor (não do editor), no registro.md
  const reg = exists(path.join(dir, 'registro.md')) ? fs.readFileSync(path.join(dir, 'registro.md'), 'utf8') : '';
  const lines = reg.split('\n').filter(l => /mixagem: /.test(l) && !/-editado-/.test(l));
  const m = (lines.at(-1) || '').match(/efeitos x([\d.]+), música x([\d.]+), (\w+)/);
  return m ? { efeitos: +m[1] || 0.35, musica: +m[2] || 0.07, acabamento: m[3] } : { efeitos: 0.35, musica: 0.07, acabamento: 'limpo' };
}
function motorMeta(dir) {
  const tempos = readJSON(path.join(dir, 'voz', 'tempos.json'), { phrases: [] });
  const html = fs.readFileSync(path.join(dir, 'cena', 'index.html'), 'utf8');
  const dur = +((html.match(/data-duration="([\d.]+)"/) || [])[1] || tempos.duration || 60);
  const base = motorBase(dir), stems = [];
  const st = (id, label, kind, file, gain) => { if (exists(path.join(dir, file))) stems.push({ id, label, kind, file, base: gain, events: [] }); };
  st('voz', 'Voz', 'voz', 'voz/voz.wav', 1);
  st('efeitos', 'Efeitos', 'efeito', 'som/efeitos.wav', base.efeitos);
  st('trilha', 'Trilha', 'trilha', 'som/musica.wav', base.musica);
  const clips = (tempos.phrases || []).map((p, i) => ({ id: `f${i + 1}`, t: p.start, d: p.end - p.start, texto: p.text }));
  return { dur, sr: 48000, stems, clips, timing: {}, fixos: true, base };
}

// ---------------------------------------------------------------- projects
function projectInfo(id) {
  const dir = findDir(id); if (!dir) return null;
  const lemo = exists(path.join(dir, 'index.html')) && exists(path.join(dir, 'events.json'));
  const motor = !lemo && exists(path.join(dir, 'cena', 'index.html')) && exists(path.join(dir, 'voz', 'voz.wav'));
  if (!lemo && !motor) return null;
  const page = lemo ? 'index.html' : 'cena/index.html';
  const html = fs.readFileSync(path.join(dir, page), 'utf8');
  const painel = readJSON(path.join(dir, 'painel.json'), {});
  let title = (html.match(/<title>([^<]*)<\/title>/) || [])[1] || id;
  if (motor) title = painel.frase ? painel.frase.slice(0, 70) : id;
  const versions = fs.readdirSync(dir).filter(f => /\.mp4$/i.test(f)).map(f => ({ file: f, mtime: fs.statSync(path.join(dir, f)).mtimeMs })).sort((a, b) => b.mtime - a.mtime);
  const main = lemo && exists(path.join(dir, 'main.js')) ? fs.readFileSync(path.join(dir, 'main.js'), 'utf8') : '';
  return {
    id, dir, title, kind: lemo ? 'lemo' : 'motor', page,
    dur: lemo ? (readJSON(path.join(dir, 'events.json'), {}).dur || null) : motorMeta(dir).dur,
    stems: lemo ? exists(path.join(dir, 'out/stems/stems.json')) : true,
    build: lemo ? exists(path.join(dir, 'build.sh')) : !!MOTOR_PY && motorVideos(dir).length > 0,
    modos: lemo ? ['stems', 'audio', 'full'] : ['audio'],
    ganchos: main.includes('EDITABLE'),
    vinheta: exists(path.join(dir, 'out/vinheta.mp4')),
    versions,
  };
}
function listProjects() {
  const out = [];
  for (const r of ROOTS) {
    if (!exists(r)) continue;
    for (const d of fs.readdirSync(r, { withFileTypes: true })) {
      if (!d.isDirectory() || d.name.startsWith('.') || d.name.startsWith('_') || d.name === 'editor') continue;
      if (out.some(p => p.id === d.name)) continue;
      const info = projectInfo(d.name); if (info) { const { dir, ...rest } = info; out.push(rest); }
    }
  }
  return out;
}

// ---------------------------------------------------------------- static files (com faixas de bytes, para vídeo e áudio)
async function serveFile(req, res, file) {
  let st; try { st = await fsp.stat(file); } catch { return send(res, 404, { erro: 'não encontrado' }); }
  if (st.isDirectory()) return send(res, 404, { erro: 'não encontrado' });
  const type = TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';
  const range = req.headers.range;
  if (range) {
    const m = range.match(/bytes=(\d*)-(\d*)/); let a = m && m[1] ? +m[1] : 0, b = m && m[2] ? +m[2] : st.size - 1;
    if (!m || a > b || b >= st.size) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
    res.writeHead(206, { 'Content-Type': type, 'Content-Range': `bytes ${a}-${b}/${st.size}`, 'Accept-Ranges': 'bytes', 'Content-Length': b - a + 1, 'Cache-Control': 'no-store' });
    return fs.createReadStream(file, { start: a, end: b }).pipe(res);
  }
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': st.size, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' });
  fs.createReadStream(file).pipe(res);
}

// ---------------------------------------------------------------- edits and jobs
async function saveEdit(id, text) {
  const info = projectInfo(id); if (!info) throw new Error('projeto não encontrado');
  const data = JSON.parse(text);
  if (typeof data !== 'object' || Array.isArray(data) || !data) throw new Error('edit.json precisa ser um objeto');
  data.atualizado = new Date().toISOString();
  const file = path.join(info.dir, 'edit.json'), hist = path.join(info.dir, 'out', 'edit-historico');
  if (exists(file)) { await fsp.mkdir(hist, { recursive: true }); await fsp.copyFile(file, path.join(hist, `edit-${Date.now()}.json`)); }
  await fsp.writeFile(file, JSON.stringify(data, null, 1));
  return data;
}
function newJob(id, modo) {
  if (running.has(id)) throw new Error('já há um trabalho rodando neste projeto');
  const job = { id: `${id}-${Date.now()}`, projeto: id, modo, estado: 'rodando', log: '', saida: null, inicio: Date.now(), fim: null };
  jobs.set(job.id, job); running.set(id, job.id);
  job.take = d => { job.log = (job.log + d.toString()).slice(-60000); const m = job.log.match(/pronto: (\S+\.mp4)/); if (m) job.saida = m[1]; };
  job.done = ok => { job.estado = ok ? 'ok' : 'erro'; job.fim = Date.now(); running.delete(id); };
  return job;
}
const runStep = (job, cmd, args, cwd) => new Promise(resolve => {
  job.take(`$ ${path.basename(cmd)} ${args.map(a => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')}\n`);
  const c = spawn(cmd, args, { cwd, env: process.env });
  c.stdout.on('data', job.take); c.stderr.on('data', job.take);
  c.on('close', code => resolve(code === 0)); c.on('error', e => { job.take(String(e) + '\n'); resolve(false); });
});
// motor-animado: os volumes do editor viram uma voz preparada (volume por frase e da faixa) e os volumes do mixar.py
async function motorExport(job, info) {
  const dir = info.dir, meta = motorMeta(dir), edit = readJSON(path.join(dir, 'edit.json'), {}), aud = edit.audio || {};
  const tracks = aud.tracks || {}, solo = meta.stems.filter(s => (tracks[s.id] || {}).solo).map(s => s.id);
  const g = id => { const t = tracks[id] || {}; return t.mute || (solo.length && !solo.includes(id)) ? 0 : Math.pow(10, (t.db || 0) / 20); };
  const video = motorVideos(dir)[0];
  if (!video) { job.take('nenhum render (video-vN.mp4) encontrado: renderize pelo painel antes\n'); return job.done(false); }
  const vn = video.match(/\d+/)[0]; let k = 1; while (exists(path.join(dir, `video-v${vn}-editado-${k}.mp4`))) k++;
  const out = `video-v${vn}-editado-${k}.mp4`;
  await fsp.mkdir(path.join(dir, 'out', 'editor'), { recursive: true });
  const filters = meta.clips.filter(c => (aud.clips || {})[c.id] && aud.clips[c.id].db)
    .map(c => `volume=enable='between(t,${c.t.toFixed(3)},${(c.t + c.d + 0.15).toFixed(3)})':volume=${Math.pow(10, aud.clips[c.id].db / 20).toFixed(4)}`);
  filters.push(`volume=${g('voz').toFixed(4)}`);
  const voz = path.join('out', 'editor', `voz-editada-${k}.wav`);
  job.take(`[1] voz: ${filters.length - 1} frase(s) com volume próprio, faixa ×${g('voz').toFixed(2)}\n`);
  if (!await runStep(job, 'ffmpeg', ['-y', '-loglevel', 'error', '-i', 'voz/voz.wav', '-af', filters.join(','), '-ar', '48000', voz], dir)) return job.done(false);
  const args = ['mixar.py', video, voz, '--saida', out, '--acabamento', meta.base.acabamento, '--ganho', String(aud.master_db || 0)];
  if (exists(path.join(dir, 'som/efeitos.wav'))) args.push('--efeitos', 'som/efeitos.wav', '--efeitos-vol', (meta.base.efeitos * g('efeitos')).toFixed(4));
  if (exists(path.join(dir, 'som/musica.wav'))) args.push('--musica', 'som/musica.wav', '--musica-vol', (meta.base.musica * g('trilha')).toFixed(4));
  job.take(`[2] mixagem sobre ${video} (efeitos ×${(meta.base.efeitos * g('efeitos')).toFixed(3)}, música ×${(meta.base.musica * g('trilha')).toFixed(3)})\n`);
  const ok = await runStep(job, MOTOR_PY, args, dir);
  if (ok) job.take(`pronto: ${out}\n`);
  job.done(ok);
}
function startJob(id, modo) {
  const info = projectInfo(id); if (!info) throw new Error('projeto não encontrado');
  if (!info.modos.includes(modo)) throw new Error(info.kind === 'motor' ? 'nos vídeos do painel o editor refaz só o som; para mudar a imagem, use o passo a passo do painel' : 'modo inválido');
  if (!info.build) throw new Error(info.kind === 'motor' ? 'falta um render (video-vN.mp4) ou o motor-animado não foi encontrado (MOTOR_PY)' : 'este projeto não tem build.sh');
  const job = newJob(id, modo);
  if (info.kind === 'motor') { motorExport(job, info).catch(e => { job.take(String(e) + '\n'); job.done(false); }); return job; }
  const child = spawn('sh', ['build.sh'], { cwd: info.dir, env: { ...process.env, MODE: modo } });
  child.stdout.on('data', job.take); child.stderr.on('data', job.take);
  child.on('close', code => job.done(code === 0));
  return job;
}
const pub = j => j && (({ take, done, ...rest }) => rest)(j);

// ---------------------------------------------------------------- routes
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x'), p = decodeURIComponent(url.pathname);
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) return serveFile(req, res, path.join(PUBLIC, 'index.html'));
    if (req.method === 'GET' && p.startsWith('/static/')) { const f = inside(PUBLIC, p.slice(8)); return f ? serveFile(req, res, f) : send(res, 403, { erro: 'caminho' }); }
    if (req.method === 'GET' && p === '/api/projetos') return send(res, 200, listProjects());
    if (req.method === 'GET' && (p.startsWith('/node_modules/') || p.startsWith('/core/'))) { const f = inside(LIB, p.slice(1)); return f ? serveFile(req, res, f) : send(res, 403, { erro: 'caminho' }); }
    let m;
    if ((m = p.match(/^\/p\/([^/]+)\/(.*)$/)) && req.method === 'GET') {
      const info = projectInfo(m[1]); if (!info) return send(res, 404, { erro: 'projeto' });
      if (/(^|\/)\.env|perfil\.json$|config\.json$/.test(m[2])) return send(res, 403, { erro: 'arquivo protegido' });
      if (m[2] === 'edit.json' && !exists(path.join(info.dir, 'edit.json'))) return send(res, 200, '{}');
      const f = inside(info.dir, m[2] || info.page); return f ? serveFile(req, res, f) : send(res, 403, { erro: 'caminho' });
    }
    if ((m = p.match(/^\/api\/projeto\/([^/]+)$/)) && req.method === 'GET') {
      const info = projectInfo(m[1]); if (!info) return send(res, 404, { erro: 'projeto' });
      const { dir, ...rest } = info;
      const stemsMeta = info.kind === 'motor' ? motorMeta(dir) : readJSON(path.join(dir, 'out/stems/stems.json'), null);
      return send(res, 200, { ...rest, edit: readJSON(path.join(dir, 'edit.json'), {}), stemsMeta, job: pub(running.has(m[1]) ? jobs.get(running.get(m[1])) : null) });
    }
    if ((m = p.match(/^\/api\/projeto\/([^/]+)\/edit$/)) && req.method === 'PUT') return send(res, 200, await saveEdit(m[1], await body(req)));
    if ((m = p.match(/^\/api\/projeto\/([^/]+)\/job$/)) && req.method === 'POST') { const { modo } = JSON.parse(await body(req) || '{}'); return send(res, 200, pub(startJob(m[1], modo))); }
    if ((m = p.match(/^\/api\/job\/([^/]+)$/)) && req.method === 'GET') { const j = jobs.get(m[1]); return j ? send(res, 200, pub(j)) : send(res, 404, { erro: 'trabalho' }); }
    send(res, 404, { erro: 'rota não encontrada' });
  } catch (e) { send(res, 400, { erro: e.message }); }
});
server.listen(PORT, '127.0.0.1', () => console.log(`Editor de pós-produção: http://127.0.0.1:${PORT}  (projetos em ${ROOTS.join(', ')})`));
