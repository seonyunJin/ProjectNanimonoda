// Hitman : Who's there — 온라인 랭킹 서버
// index.html을 제공하고, 5스테이지 클리어 TOTAL 기록(상위 10위)을 저장한다.
//   GET  /api/ranking  → { top: [{ initials, time, date }] }
//   POST /api/ranking  { initials: "ABC", time: 12.345 } → { top, rank }  (rank 0 = 10위 밖)
// 저장소: 환경변수 DATABASE_URL이 있으면 PostgreSQL, 없으면 ranking.json 파일.
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const RANK_MAX = 10;
const INDEX = path.join(__dirname, 'index.html');

// ====== 저장소 ======
function fileStore() {
  const file = process.env.RANKING_FILE || path.join(__dirname, 'ranking.json');
  let list = [];
  try { list = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { list = []; }
  if (!Array.isArray(list)) list = [];
  let nextId = list.reduce((m, r) => Math.max(m, r.id || 0), 0) + 1;
  let queue = Promise.resolve();
  return {
    async top() { return list.slice(0, RANK_MAX); },
    add(initials, time) {
      // 동시에 들어온 요청이 섞이지 않도록 순서대로 처리
      const job = queue.then(() => {
        const rec = { id: nextId++, initials, time, date: new Date().toISOString() };
        list.push(rec);
        list.sort((a, b) => a.time - b.time || a.id - b.id);
        list = list.slice(0, RANK_MAX);
        fs.writeFileSync(file, JSON.stringify(list));
        return rec.id;
      });
      queue = job.catch(() => {});
      return job;
    },
  };
}

function pgStore(url) {
  const { Pool } = require('pg');
  const pool = new Pool({
    connectionString: url,
    ssl: process.env.PGSSL === 'disable' ? false : { rejectUnauthorized: false },
  });
  const ready = pool.query(`CREATE TABLE IF NOT EXISTS ranking (
    id SERIAL PRIMARY KEY,
    initials CHAR(3) NOT NULL,
    time DOUBLE PRECISION NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  const SELECT_TOP = `SELECT id, initials, time, created_at AS date FROM ranking ORDER BY time, id LIMIT ${RANK_MAX}`;
  return {
    async top() {
      await ready;
      return (await pool.query(SELECT_TOP)).rows;
    },
    async add(initials, time) {
      await ready;
      const { rows } = await pool.query('INSERT INTO ranking (initials, time) VALUES ($1, $2) RETURNING id', [initials, time]);
      // 10위 밖 기록은 지워서 테이블을 작게 유지
      await pool.query(`DELETE FROM ranking WHERE id NOT IN (SELECT id FROM ranking ORDER BY time, id LIMIT ${RANK_MAX})`);
      return rows[0].id;
    },
  };
}

const store = process.env.DATABASE_URL ? pgStore(process.env.DATABASE_URL) : fileStore();

// ====== HTTP ======
const pub = r => ({ initials: r.initials, time: Number(r.time), date: new Date(r.date).toISOString() });

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => {
      data += chunk;
      if (data.length > 1024) { reject(new Error('too large')); req.destroy(); }
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/api/ranking' && req.method === 'GET') {
      const top = await store.top();
      return send(res, 200, { top: top.map(pub) });
    }
    if (url.pathname === '/api/ranking' && req.method === 'POST') {
      let body;
      try { body = JSON.parse(await readBody(req)); } catch (e) { return send(res, 400, { error: 'bad request' }); }
      const initials = String(body && body.initials || '').toUpperCase();
      const time = Number(body && body.time);
      if (!/^[A-Z]{3}$/.test(initials)) return send(res, 400, { error: 'initials must be 3 letters A-Z' });
      if (!Number.isFinite(time) || time <= 0 || time > 86400) return send(res, 400, { error: 'invalid time' });
      const id = await store.add(initials, Math.round(time * 1000) / 1000);
      const top = await store.top();
      return send(res, 200, { top: top.map(pub), rank: top.findIndex(r => r.id === id) + 1 });
    }
    if ((url.pathname === '/' || url.pathname === '/index.html') && req.method === 'GET') {
      return send(res, 200, fs.readFileSync(INDEX), 'text/html; charset=utf-8');
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    console.error(e);
    send(res, 500, { error: 'server error' });
  }
});

server.listen(PORT, () => {
  console.log(`listening on :${PORT} (storage: ${process.env.DATABASE_URL ? 'postgres' : 'file'})`);
});
