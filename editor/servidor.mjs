// Editor de pós-produção — servidor local (Node puro, sem pacotes).
//   node editor/servidor.mjs          → http://127.0.0.1:4850      (PROJETOS=<pasta> escolhe onde procurar)
// Lista os projetos de vídeo da pasta de projetos (cada um com index.html + events.json), serve os arquivos deles,
// guarda as escolhas do painel em <projeto>/edit.json e roda o build.sh do projeto (MODE=stems|audio|full).
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.env.PROJETOS || path.join(HERE, '..', 'videos'));   // por padrão, videos/ do pacote
const PORT = +(process.env.PORTA || 4850);
const PUBLIC = path.join(HERE, 'public');
const LIB = path.resolve(process.env.LIB || path.join(os.homedir(), 'lemo-opuscar'));   // three.js etc. for the WebGL styles' previews (Lemo-Opuscar)
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.ttf': 'font/ttf', '.woff2': 'font/woff2', '.mp4': 'video/mp4',
  '.m4a': 'audio/mp4', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.txt': 'text/plain; charset=utf-8', '.srt': 'text/plain; charset=utf-8',
};
const jobs = new Map();          // jobId → { projeto, modo, estado, log, saida, inicio, fim }
const running = new Map();       // projeto → jobId

// ---------------------------------------------------------------- helpers
const send = (res, code, body, type = 'application/json; charset=utf-8') => {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
};
const exists = p => fs.existsSync(p);
const readJSON = (p, d = null) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return d; } };
function inside(base, rel) {                       // resolves rel under base, refusing anything that climbs out
  const p = path.resolve(base, '.' + path.sep + rel);
  return p === base || p.startsWith(base + path.sep) ? p : null;
}
async function body(req, limit = 2e6) {
  let n = 0; const chunks = [];
  for await (const c of req) { n += c.length; if (n > limit) throw new Error('corpo grande demais'); chunks.push(c); }
  return Buffer.concat(chunks).toString('utf8');
}

// ---------------------------------------------------------------- projects
function projectInfo(id) {
  const dir = inside(ROOT, id);
  if (!dir || !exists(path.join(dir, 'index.html')) || !exists(path.join(dir, 'events.json'))) return null;
  const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
  const title = (html.match(/<title>([^<]*)<\/title>/) || [])[1] || id;
  const main = exists(path.join(dir, 'main.js')) ? fs.readFileSync(path.join(dir, 'main.js'), 'utf8') : '';
  const files = fs.readdirSync(dir);
  const versions = files.filter(f => /\.mp4$/i.test(f)).map(f => ({ file: f, mtime: fs.statSync(path.join(dir, f)).mtimeMs })).sort((a, b) => b.mtime - a.mtime);
  const ev = readJSON(path.join(dir, 'events.json'), {});
  return {
    id, title, dir, dur: ev.dur || null,
    stems: exists(path.join(dir, 'out/stems/stems.json')),
    build: exists(path.join(dir, 'build.sh')),
    ganchos: main.includes('EDITABLE'),
    webgl: /three|WebGL/i.test(main),
    vinheta: exists(path.join(dir, 'out/vinheta.mp4')),
    versions,
  };
}
function listProjects() {
  return fs.readdirSync(ROOT, { withFileTypes: true })
    .filter(d => d.isDirectory() && !d.name.startsWith('.') && d.name !== 'editor')
    .map(d => projectInfo(d.name)).filter(Boolean)
    .map(({ dir, ...rest }) => rest);
}

// ---------------------------------------------------------------- static files (with byte ranges, for video and audio seeking)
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
  const data = JSON.parse(text);                                   // refuse anything that isn't JSON
  if (typeof data !== 'object' || Array.isArray(data) || !data) throw new Error('edit.json precisa ser um objeto');
  data.atualizado = new Date().toISOString();
  const file = path.join(info.dir, 'edit.json'), hist = path.join(info.dir, 'out', 'edit-historico');
  if (exists(file)) { await fsp.mkdir(hist, { recursive: true }); await fsp.copyFile(file, path.join(hist, `edit-${Date.now()}.json`)); }
  await fsp.writeFile(file, JSON.stringify(data, null, 1));
  return data;
}
function startJob(id, modo) {
  const info = projectInfo(id); if (!info) throw new Error('projeto não encontrado');
  if (!info.build) throw new Error('este projeto não tem build.sh');
  if (!['stems', 'audio', 'full'].includes(modo)) throw new Error('modo inválido');
  if (running.has(id)) throw new Error('já há um trabalho rodando neste projeto');
  const jid = `${id}-${Date.now()}`;
  const job = { id: jid, projeto: id, modo, estado: 'rodando', log: '', saida: null, inicio: Date.now(), fim: null };
  jobs.set(jid, job); running.set(id, jid);
  const child = spawn('sh', ['build.sh'], { cwd: info.dir, env: { ...process.env, MODE: modo } });
  const take = d => { job.log = (job.log + d.toString()).slice(-60000); const m = job.log.match(/pronto: (\S+\.mp4)/); if (m) job.saida = m[1]; };
  child.stdout.on('data', take); child.stderr.on('data', take);
  child.on('close', code => { job.estado = code === 0 ? 'ok' : 'erro'; job.fim = Date.now(); running.delete(id); });
  return job;
}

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
      if (/(^|\/)\.env/.test(m[2])) return send(res, 403, { erro: 'arquivo protegido' });
      if (m[2] === 'edit.json' && !exists(path.join(info.dir, 'edit.json'))) return send(res, 200, '{}');
      const f = inside(info.dir, m[2] || 'index.html'); return f ? serveFile(req, res, f) : send(res, 403, { erro: 'caminho' });
    }
    if ((m = p.match(/^\/api\/projeto\/([^/]+)$/)) && req.method === 'GET') {
      const info = projectInfo(m[1]); if (!info) return send(res, 404, { erro: 'projeto' });
      const { dir, ...rest } = info;
      return send(res, 200, { ...rest, edit: readJSON(path.join(dir, 'edit.json'), {}), stemsMeta: readJSON(path.join(dir, 'out/stems/stems.json'), null),
        job: running.has(m[1]) ? jobs.get(running.get(m[1])) : null });
    }
    if ((m = p.match(/^\/api\/projeto\/([^/]+)\/edit$/)) && req.method === 'PUT') return send(res, 200, await saveEdit(m[1], await body(req)));
    if ((m = p.match(/^\/api\/projeto\/([^/]+)\/job$/)) && req.method === 'POST') { const { modo } = JSON.parse(await body(req) || '{}'); return send(res, 200, startJob(m[1], modo)); }
    if ((m = p.match(/^\/api\/job\/([^/]+)$/)) && req.method === 'GET') { const j = jobs.get(m[1]); return j ? send(res, 200, j) : send(res, 404, { erro: 'trabalho' }); }
    send(res, 404, { erro: 'rota não encontrada' });
  } catch (e) { send(res, 400, { erro: e.message }); }
});
server.listen(PORT, '127.0.0.1', () => console.log(`Editor de pós-produção: http://127.0.0.1:${PORT}  (projetos em ${ROOT})`));
