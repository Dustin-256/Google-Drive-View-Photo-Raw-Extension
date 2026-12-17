// Drives src/background.js end to end with mocked chrome.*, caches and fetch.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCr3 } from './make-fixture.mjs';

const files = new Map();
const log = [];
let mode = 'range'; // 'range' | 'ignore-range' | 'html'

globalThis.fetch = async (url, init) => {
  const u = new URL(url);
  const id = u.searchParams.get('id');
  const m = /bytes=(\d+)-(\d+)/.exec(init.headers.Range);
  const [s, e] = [Number(m[1]), Number(m[2])];
  log.push({ id, s, e, authuser: u.searchParams.get('authuser'), creds: init.credentials });
  if (mode === 'html') return new Response('<html>sign in</html>', { status: 200, headers: { 'content-type': 'text/html' } });
  const bytes = files.get(id);
  if (mode === 'ignore-range') return new Response(bytes, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
  const slice = bytes.subarray(s, Math.min(e + 1, bytes.length));
  return new Response(slice, { status: 206, headers: { 'content-type': 'application/octet-stream', 'content-range': `bytes ${s}-${s + slice.length - 1}/${bytes.length}` } });
};

const store = new Map();
globalThis.caches = {
  async open() {
    return {
      async put(k, res) { store.set(k, new Uint8Array(await res.arrayBuffer())); },
      async match(k) { return store.has(k) ? new Response(store.get(k)) : undefined; },
      async delete(k) { return store.delete(k); },
    };
  },
  async delete() { store.clear(); return true; },
};
let listener;
const local = {};
globalThis.chrome = {
  runtime: { onMessage: { addListener: (f) => (listener = f) } },
  storage: { local: {
    async get(k) { return { [k]: local[k] }; },
    async set(o) { Object.assign(local, o); },
    async remove(k) { delete local[k]; },
  } },
};
await import('../src/background.js');
const send = (msg) => new Promise((r) => { if (!listener(msg, {}, r)) r(undefined); });

const isJpeg = (b) => b[0] === 0xff && b[1] === 0xd8 && b.at(-2) === 0xff && b.at(-1) === 0xd9;

test('preview then full, cached second time, range only', async () => {
  const { bytes, layout } = buildCr3({ orientation: 6, fullBytes: 900000, xmpBytes: 600000 });
  files.set('FILE_A_0123456789abcdef', bytes);
  const p = await send({ type: 'get', id: 'FILE_A_0123456789abcdef', authuser: 1, part: 'preview' });
  assert.equal(p.ok, true, JSON.stringify(p));
  assert.equal(p.orientation, 6);
  assert.equal(p.width, 1620);
  assert.ok(isJpeg(store.get(p.key)));
  assert.equal(store.get(p.key).length, layout.preview.length);
  const f = await send({ type: 'get', id: 'FILE_A_0123456789abcdef', authuser: 1, part: 'full' });
  assert.equal(f.ok, true, JSON.stringify(f));
  assert.equal(store.get(f.key).length, layout.full.length);
  assert.ok(isJpeg(store.get(f.key)));
  assert.ok(log.every((l) => l.authuser === '1' && l.creds === 'include'));
  const n = log.length;
  await send({ type: 'get', id: 'FILE_A_0123456789abcdef', authuser: 1, part: 'full' });
  await send({ type: 'get', id: 'FILE_A_0123456789abcdef', authuser: 1, part: 'preview' });
  assert.equal(log.length, n, 'second view served from cache');
  const t = await send({ type: 'thumb', id: 'FILE_A_0123456789abcdef' });
  assert.ok(t.ok && t.dataUrl.startsWith('data:image/jpeg;base64,/9j/'));
});

test('server ignores Range: stream and abort', async () => {
  mode = 'ignore-range';
  const { bytes, layout } = buildCr3({ fullBytes: 300000 });
  files.set('FILE_B_0123456789abcdef', bytes);
  const p = await send({ type: 'get', id: 'FILE_B_0123456789abcdef', part: 'preview' });
  const f = await send({ type: 'get', id: 'FILE_B_0123456789abcdef', part: 'full' });
  assert.ok(p.ok && f.ok, JSON.stringify([p, f]));
  assert.equal(store.get(f.key).length, layout.full.length);
  mode = 'range';
});

test('sign-in page -> auth error', async () => {
  mode = 'html';
  files.set('FILE_C_0123456789abcdef', buildCr3().bytes);
  const p = await send({ type: 'get', id: 'FILE_C_0123456789abcdef', part: 'preview' });
  assert.deepEqual([p.ok, p.error], [false, 'auth']);
  mode = 'range';
});

test('not a CR3', async () => {
  files.set('FILE_D_0123456789abcdef', new Uint8Array(4096).fill(7));
  const p = await send({ type: 'get', id: 'FILE_D_0123456789abcdef', part: 'preview' });
  assert.deepEqual([p.ok, p.error], [false, 'notcr3']);
});

test('grid thumb on cold file uses a small read', async () => {
  const { bytes } = buildCr3();
  files.set('FILE_E_0123456789abcdef', bytes);
  log.length = 0;
  const t = await send({ type: 'thumb', id: 'FILE_E_0123456789abcdef' });
  assert.ok(t.ok, JSON.stringify(t));
  assert.ok(log.every((l) => l.e < 65536 || l.s > 0));
});

test('prefetch + cancel do not throw', async () => {
  files.set('FILE_F_0123456789abcdef', buildCr3().bytes);
  await send({ type: 'prefetch', ids: ['FILE_F_0123456789abcdef'] });
  await send({ type: 'cancel', id: 'FILE_F_0123456789abcdef' });
  await new Promise((r) => setTimeout(r, 300));
});
