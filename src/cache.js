// Cache Storage wrapper with an LRU index in chrome.storage.local.
// Shared between the service worker (writes) and the viewer page (reads).

export const CACHE_NAME = 'cr3v-v1';
export const CAP_BYTES = 1024 * 1024 * 1024; // 1 GB
const INDEX_KEY = 'cr3vIndex';
const PARTS = ['thumb.jpg', 'preview.jpg', 'full.jpg', 'meta.json'];

export function cacheKey(id, part) {
  const file = part.includes('.') ? part : `${part}.jpg`;
  return `https://cr3v.invalid/${encodeURIComponent(id)}/${file}`;
}

let cachePromise;
function openCache() {
  return (cachePromise ??= caches.open(CACHE_NAME));
}

export async function putJpeg(id, part, bytes) {
  const cache = await openCache();
  await cache.put(cacheKey(id, part), new Response(bytes, {
    headers: { 'content-type': 'image/jpeg', 'content-length': String(bytes.byteLength) },
  }));
  await touch(id, part, bytes.byteLength);
  return cacheKey(id, part);
}

export async function getBytes(id, part) {
  const cache = await openCache();
  const res = await cache.match(cacheKey(id, part));
  if (!res) return null;
  touch(id, null, 0);
  return new Uint8Array(await res.arrayBuffer());
}

export async function has(id, part) {
  const cache = await openCache();
  return !!(await cache.match(cacheKey(id, part)));
}

export async function putMeta(id, meta) {
  const cache = await openCache();
  const body = JSON.stringify(meta);
  await cache.put(cacheKey(id, 'meta.json'), new Response(body, { headers: { 'content-type': 'application/json' } }));
  await touch(id, 'meta.json', body.length);
}

export async function getMeta(id) {
  const cache = await openCache();
  const res = await cache.match(cacheKey(id, 'meta.json'));
  if (!res) return null;
  try { return await res.json(); } catch { return null; }
}

// ---- LRU index ----------------------------------------------------------
// { [id]: { t: lastUsedMs, sizes: { part: bytes } } }
// Updates are serialized through one promise chain so concurrent writes
// don't clobber each other.

let chain = Promise.resolve();
let pendingTouches = new Map();
let flushScheduled = false;

function touch(id, part, size) {
  const p = pendingTouches.get(id) || { sizes: {} };
  if (part) p.sizes[part] = size;
  pendingTouches.set(id, p);
  if (!flushScheduled) {
    flushScheduled = true;
    chain = chain.then(() => new Promise(r => setTimeout(r, 200))).then(flush).catch(e => console.warn('[cr3v] index', e));
  }
  return chain;
}

async function flush() {
  flushScheduled = false;
  const batch = pendingTouches;
  pendingTouches = new Map();
  if (!batch.size) return;
  const { [INDEX_KEY]: index = {} } = await chrome.storage.local.get(INDEX_KEY);
  const now = Date.now();
  for (const [id, { sizes }] of batch) {
    const e = (index[id] ||= { t: now, sizes: {} });
    e.t = now;
    Object.assign(e.sizes, sizes);
  }
  await evict(index);
  await chrome.storage.local.set({ [INDEX_KEY]: index });
}

function entrySize(e) {
  return Object.values(e.sizes || {}).reduce((a, b) => a + b, 0);
}

async function evict(index) {
  let total = 0;
  for (const e of Object.values(index)) total += entrySize(e);
  if (total <= CAP_BYTES) return;
  const cache = await openCache();
  const oldest = Object.entries(index).sort((a, b) => a[1].t - b[1].t);
  for (const [id, e] of oldest) {
    if (total <= CAP_BYTES * 0.9) break;
    await Promise.all(PARTS.map(p => cache.delete(cacheKey(id, p))));
    total -= entrySize(e);
    delete index[id];
  }
}

export async function stats() {
  const { [INDEX_KEY]: index = {} } = await chrome.storage.local.get(INDEX_KEY);
  let total = 0;
  for (const e of Object.values(index)) total += entrySize(e);
  return { files: Object.keys(index).length, bytes: total };
}

export async function clearAll() {
  await caches.delete(CACHE_NAME);
  cachePromise = undefined;
  await chrome.storage.local.remove(INDEX_KEY);
}
