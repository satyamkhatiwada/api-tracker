// Tiny demo API + page for trying API Tracker. No dependencies.
// Run: npm run demo   then open http://localhost:4321
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const PORT = Number(process.env.PORT) || 4321;
const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'demo');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (a, b) => a + Math.floor(Math.random() * (b - a));

const PRODUCTS = Array.from({ length: 24 }, (_, i) => ({
  id: i + 1,
  name: ['Notebook', 'Board game', 'Novel', 'Puzzle', 'Cookbook', 'Card game'][i % 6] + ' #' + (i + 1),
  category: i % 2 ? 'games' : 'books',
  price: (5 + ((i * 7) % 40)).toFixed(2),
}));

function send(res, status, body, headers = {}) {
  const json = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Server-Timing': `db;dur=${rand(5, 60)};desc="Database", app;dur=${rand(2, 20)}`,
    ...headers,
  });
  res.end(json);
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks);
}

createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const path = url.pathname;
  try {
    if (path === '/' || path === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(await readFile(join(root, 'index.html')));
    }
    if (path === '/api/products') {
      await sleep(rand(120, 600));
      const page = Number(url.searchParams.get('page')) || 1;
      const cat = url.searchParams.get('category');
      const list = PRODUCTS.filter((p) => !cat || p.category === cat);
      return send(res, 200, { page, total: list.length, items: list.slice((page - 1) * 6, page * 6) });
    }
    const one = /^\/api\/products\/(\d+)$/.exec(path);
    if (one) {
      await sleep(rand(80, 400));
      const p = PRODUCTS.find((x) => x.id === Number(one[1]));
      return p ? send(res, 200, p) : send(res, 404, { error: 'No such product' });
    }
    if (path === '/api/login' && req.method === 'POST') {
      await sleep(rand(200, 500));
      const body = JSON.parse((await readBody(req)).toString() || '{}');
      if (body.password !== 'secret') return send(res, 401, { error: 'Invalid email or password' });
      return send(res, 200, { token: 'demo-token-' + Date.now(), user: { email: body.email, name: 'Demo User' } });
    }
    if (path === '/api/cart' && req.method === 'POST') {
      await sleep(rand(100, 300));
      const body = JSON.parse((await readBody(req)).toString() || '{}');
      const authed = !!req.headers.authorization;
      return send(res, 201, { ok: true, cartId: 'c_' + rand(1000, 9999), item: body, authenticated: authed });
    }
    if (path === '/api/upload' && req.method === 'POST') {
      const body = await readBody(req);
      await sleep(rand(150, 400));
      return send(res, 200, { ok: true, bytes: body.length });
    }
    if (path === '/api/slow') {
      await sleep(2500);
      return send(res, 200, { ok: true, waited: 2500 });
    }
    if (path === '/api/boom') {
      await sleep(rand(50, 200));
      return send(res, 500, { error: 'Something exploded on the server', traceId: 'tr_' + rand(1e5, 1e6) });
    }
    if (path === '/api/health') return send(res, 200, { status: 'ok', uptime: process.uptime() });
    return send(res, 404, { error: 'Not found', path });
  } catch (e) {
    return send(res, 500, { error: String(e) });
  }
}).listen(PORT, () => console.log(`Demo shop running at http://localhost:${PORT}`));
