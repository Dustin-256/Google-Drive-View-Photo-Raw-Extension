// Service worker: message router, fetch queue, prefetch.
import { parseCr3, extractJpeg, scanJpegs, HEAD_BYTES } from './cr3.js';
import { fetchRange, FetchError } from './fetcher.js';
import * as store from './cache.js';

const MAX_CONCURRENT = 2;
const PRIO = { view: 0, thumb: 1, prefetch: 2 };
const THUMB_HEAD = 64 * 1024;
const MAX_MOOV = 4 * 1024 * 1024;

// ---- fetch queue (max 2 in flight, priority then FIFO) ------------------

const queue = [];
let active = 0;
let seq = 0;

function enqueue(priority, fn, signal) {
  const task = { priority, fn, seq: seq++, signal };
  task.promise = new Promise((resolve, reject) => {
    task.resolve = resolve;
    task.reject = reject;
  });
  if (signal) {
    signal.addEventListener('abort', () => {
      const i = queue.indexOf(task);
      if (i >= 0) {
        queue.splice(i, 1);
        task.reject(new FetchError('aborted', 'aborted'));
      }
    }, { once: true });
  }
  queue.push(task);
  pump();
  return task;
}

function pump() {
  while (active < MAX_CONCURRENT && queue.length) {
    queue.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
    const task = queue.shift();
    active++;
    Promise.resolve()
      .then(task.fn)
      .then(task.resolve, task.reject)
      .finally(() => { active--; pump(); });
  }
}

// Deduplicate identical work; a higher-priority caller bumps a queued task.
const inflight = new Map(); // key -> { promise, tasks: Set<task> }

function once(key, priority, work) {
  let entry = inflight.get(key);
  if (entry) {
    if (entry.priority > priority) entry.priority = priority;
    for (const t of entry.tasks) if (t.priority > priority) t.priority = priority;
    return entry.promise;
  }
  entry = { tasks: new Set() };
  // `work` receives a helper that enqueues network calls tied to this entry.
  const net = (fn, signal) => {
    const t = enqueue(entry.priority, fn, signal);
    entry.tasks.add(t);
    return t.promise.finally(() => entry.tasks.delete(t));
  };
  entry.priority = priority;
  entry.promise = work(net).finally(() => inflight.delete(key));
  inflight.set(key, entry);
  return entry.promise;
}

// ---- helpers -------------------------------------------------------------

function concat(a, b) {
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

function u32(b, o) { return ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3]; }

// End offset of the top-level moov box, or 0 if it can't be determined.
function moovEnd(bytes) {
  let off = 0;
  while (off + 16 <= bytes.byteLength) {
    let size = u32(bytes, off);
    const type = String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
    if (size === 1) size = u32(bytes, off + 8) * 2 ** 32 + u32(bytes, off + 12);
    if (size < 8) return 0;
    if (type === 'moov') return off + size;
    off += size;
  }
  return 0;
}

function isCr3Head(bytes) {
  return bytes.byteLength >= 12 &&
    String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]) === 'ftyp' &&
    String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]) === 'crx ';
}

function toBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

function dims(r) { return r ? { offset: r.offset, length: r.length, width: r.width || 0, height: r.height || 0 } : null; }

// ---- head: metadata + thumb + preview -------------------------------------

/** Fetch first 512 KB (plus any spill), parse, cache thumb/preview/meta. */
function loadHead(id, ctx, priority) {
  return once(`head:${id}`, priority, async (net) => {
    const cached = await store.getMeta(id);
    if (cached && (await store.has(id, 'preview'))) return cached;

    const range = (start, end) => net(() => fetchRange(id, { ...ctx, start, end }));
    let bytes = await range(0, HEAD_BYTES - 1);
    if (!isCr3Head(bytes)) throw new FetchError('notcr3', 'Not a CR3 file (no crx ftyp)');

    // moov bigger than the head (unusual): read the rest of it.
    const mEnd = moovEnd(bytes);
    if (mEnd > bytes.byteLength && mEnd <= MAX_MOOV) {
      bytes = concat(bytes, await range(bytes.byteLength, mEnd - 1));
    }

    let r = parseCr3(bytes);
    // Preview runs past the head, or its box header wasn't reached yet.
    for (let i = 0; i < 3 && r.ok && r.needBytes > bytes.byteLength; i++) {
      bytes = concat(bytes, await range(bytes.byteLength, r.needBytes - 1));
      r = parseCr3(bytes);
    }

    let meta;
    if (r.ok) {
      meta = { v: 1, orientation: r.orientation || 1, thumb: dims(r.thumb), preview: dims(r.preview), full: dims(r.full) };
    } else {
      // Box parsing failed: scan for embedded JPEGs; the largest is the preview.
      console.warn('[cr3v] parse failed, scanning for JPEG markers', id, r.error);
      const found = scanJpegs(bytes);
      if (!found.length) throw new FetchError('parse', `CR3 parse failed: ${r.error}`);
      meta = { v: 1, orientation: 1, thumb: null, preview: { ...found[0], width: 0, height: 0 }, full: null };
    }

    if (meta.thumb) {
      const j = extractJpeg(bytes, meta.thumb);
      if (j) await store.putJpeg(id, 'thumb', j);
    }
    if (meta.preview) {
      const j = extractJpeg(bytes, meta.preview);
      if (j) await store.putJpeg(id, 'preview', j);
      else meta.preview = null;
    }
    await store.putMeta(id, meta);
    return meta;
  });
}

async function getPreview(id, ctx, priority = PRIO.view) {
  let meta = await store.getMeta(id);
  if (!(meta && (await store.has(id, 'preview')))) {
    // Meta from a thumb-only read knows the offset: fetch just that range.
    if (meta?.preview) {
      await once(`preview:${id}`, priority, async (net) => {
        const { offset, length } = meta.preview;
        const bytes = await net(() => fetchRange(id, { ...ctx, start: offset, end: offset + length - 1 }));
        const j = extractJpeg(bytes, meta.preview, offset);
        if (!j) throw new FetchError('parse', 'Preview JPEG not found at expected offset');
        await store.putJpeg(id, 'preview', j);
      });
    } else {
      meta = await loadHead(id, ctx, priority);
    }
  }
  if (!meta.preview) throw new FetchError('parse', 'No preview JPEG in file');
  return { key: store.cacheKey(id, 'preview'), width: meta.preview.width, height: meta.preview.height, orientation: meta.orientation };
}

// ---- full-size JPEG --------------------------------------------------------

const fullControllers = new Map(); // id -> AbortController

async function getFull(id, ctx) {
  const meta = (await store.getMeta(id)) || (await loadHead(id, ctx, PRIO.view));
  if (!meta.full) throw new FetchError('parse', 'No full-size JPEG location in file');
  const out = { key: store.cacheKey(id, 'full'), width: meta.full.width, height: meta.full.height, orientation: meta.orientation };
  if (await store.has(id, 'full')) return out;

  let ctrl = fullControllers.get(id);
  if (!ctrl || ctrl.signal.aborted) {
    ctrl = new AbortController();
    fullControllers.set(id, ctrl);
  }
  const signal = ctrl.signal;
  await once(`full:${id}`, PRIO.view, async (net) => {
    const { offset, length } = meta.full;
    const bytes = await net(() => fetchRange(id, { ...ctx, start: offset, end: offset + length - 1, signal }), signal);
    let j = extractJpeg(bytes, meta.full, offset);
    if (!j) {
      const found = scanJpegs(bytes, offset);
      if (found.length) j = extractJpeg(bytes, found[0], offset);
    }
    if (!j) throw new FetchError('parse', 'Full-size JPEG not found at expected offset');
    await store.putJpeg(id, 'full', j);
  }).catch((e) => {
    // A cancelled earlier request for this id can still be settling; retry once for us.
    if (e?.code === 'aborted' && !signal.aborted) return getFull(id, ctx);
    throw e;
  }).finally(() => {
    if (fullControllers.get(id) === ctrl) fullControllers.delete(id);
  });
  return out;
}

function cancel(id) {
  const c = fullControllers.get(id);
  if (c) {
    c.abort();
    fullControllers.delete(id);
  }
}

// ---- grid thumbnails -------------------------------------------------------

async function getThumb(id, ctx) {
  let bytes = await store.getBytes(id, 'thumb');
  if (!bytes) {
    const meta = await store.getMeta(id);
    if (meta) return null; // parsed before and there was no thumbnail
    bytes = await once(`thumb:${id}`, PRIO.thumb, async (net) => {
      let head = await net(() => fetchRange(id, { ...ctx, start: 0, end: THUMB_HEAD - 1 }));
      if (!isCr3Head(head)) throw new FetchError('notcr3', 'Not a CR3 file');
      const mEnd = moovEnd(head);
      if (mEnd > head.byteLength && mEnd <= MAX_MOOV) {
        head = concat(head, await net(() => fetchRange(id, { ...ctx, start: head.byteLength, end: mEnd - 1 })));
      }
      const r = parseCr3(head);
      if (!r.ok || !r.thumb) throw new FetchError('parse', r.error || 'No thumbnail');
      const j = extractJpeg(head, r.thumb);
      if (!j) throw new FetchError('parse', 'Thumbnail JPEG invalid');
      await store.putJpeg(id, 'thumb', j);
      // Only remember offsets if the preview box was visible in this read.
      if (r.preview) await store.putMeta(id, { v: 1, orientation: r.orientation || 1, thumb: dims(r.thumb), preview: dims(r.preview), full: dims(r.full) });
      return j;
    });
  }
  const meta = await store.getMeta(id);
  return { dataUrl: `data:image/jpeg;base64,${toBase64(bytes)}`, orientation: meta?.orientation || 1 };
}

// ---- messages --------------------------------------------------------------

function ctxOf(msg) {
  return { authuser: Number(msg.authuser) || 0, resourcekey: msg.resourcekey || '' };
}

function errorReply(e) {
  if (!(e instanceof FetchError)) console.error('[cr3v]', e);
  return { ok: false, error: e?.code || 'error', message: e?.message || String(e) };
}

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (!msg || typeof msg.type !== 'string') return false;
  switch (msg.type) {
    case 'get': {
      const ctx = ctxOf(msg);
      const p = msg.part === 'full' ? getFull(msg.id, ctx) : getPreview(msg.id, ctx);
      p.then(r => reply({ ok: true, ...r }), e => reply(errorReply(e)));
      return true;
    }
    case 'prefetch': {
      const ctx = ctxOf(msg);
      for (const id of (msg.ids || []).slice(0, 6)) {
        getPreview(id, ctx, PRIO.prefetch).catch(e => console.debug('[cr3v] prefetch', id, e.message));
      }
      reply?.({ ok: true });
      return false;
    }
    case 'thumb': {
      getThumb(msg.id, ctxOf(msg)).then(
        r => reply(r ? { ok: true, ...r } : { ok: false, error: 'nothumb' }),
        e => reply(errorReply(e)));
      return true;
    }
    case 'cancel': {
      cancel(msg.id);
      reply?.({ ok: true });
      return false;
    }
    case 'stats': {
      store.stats().then(s => reply({ ok: true, ...s }));
      return true;
    }
    case 'clear': {
      store.clearAll().then(() => reply({ ok: true }));
      return true;
    }
  }
  return false;
});

// Handles for driving things by hand from the service worker console (M2):
//   await cr3v.getPreview('<fileId>', { authuser: 0 })
globalThis.cr3v = { getPreview, getFull, getThumb, cancel, stats: store.stats, clear: store.clearAll, fetchRange, parseCr3 };
