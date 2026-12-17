// Range requests against Drive's download endpoint, using the signed-in
// user's cookies. Runs only in the service worker.

export class FetchError extends Error {
  /** @param {'auth'|'network'|'http'|'aborted'} code */
  constructor(code, message, detail) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}

export function downloadUrl(id, authuser = 0, resourcekey = '') {
  const u = new URL('https://drive.usercontent.google.com/download');
  u.searchParams.set('id', id);
  u.searchParams.set('export', 'download');
  u.searchParams.set('authuser', String(authuser || 0));
  if (resourcekey) u.searchParams.set('resourcekey', resourcekey);
  return u.toString();
}

/**
 * Fetch bytes [start, end] (inclusive) of a Drive file.
 * If the server ignores Range (200), the body is streamed and aborted as
 * soon as `end + 1` bytes have arrived.
 * @returns {Promise<Uint8Array>} exactly the requested bytes (shorter only at EOF)
 */
export async function fetchRange(id, { authuser = 0, resourcekey = '', start, end, signal } = {}) {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) throw new FetchError('aborted', 'aborted');
    signal.addEventListener('abort', onAbort, { once: true });
  }

  const url = downloadUrl(id, authuser, resourcekey);
  let res;
  try {
    res = await fetch(url, {
      credentials: 'include',
      headers: { Range: `bytes=${start}-${end}` },
      signal: controller.signal,
      cache: 'no-store',
    });
  } catch (e) {
    signal?.removeEventListener('abort', onAbort);
    if (controller.signal.aborted) throw new FetchError('aborted', 'aborted');
    throw new FetchError('network', `Network error: ${e.message}`);
  }

  try {
    const type = (res.headers.get('content-type') || '').toLowerCase();
    if (res.status === 401 || res.status === 403 || res.status === 404 || type.includes('text/html')) {
      // Sign-in page, "can't download" page, virus-scan interstitial, or no access.
      let snippet = '';
      try { snippet = (await res.text()).slice(0, 500); } catch {}
      console.warn('[cr3v] download refused', { id, status: res.status, type, url: res.url, snippet });
      throw new FetchError('auth', `Drive refused the download (HTTP ${res.status}${type.includes('html') ? ', HTML page' : ''})`,
        { status: res.status, type, snippet });
    }
    if (res.status === 416) {
      throw new FetchError('http', 'Range not satisfiable (file shorter than expected)', { status: 416 });
    }
    if (res.status === 206) {
      const buf = new Uint8Array(await res.arrayBuffer());
      // Some servers return a wider range than asked; honour Content-Range.
      const cr = res.headers.get('content-range');
      const m = cr && /bytes\s+(\d+)-(\d+)/i.exec(cr);
      const gotStart = m ? Number(m[1]) : start;
      const from = start - gotStart;
      return buf.subarray(from, from + (end - start + 1));
    }
    if (res.status === 200) {
      return await readPrefix(res, start, end, controller);
    }
    throw new FetchError('http', `Unexpected HTTP ${res.status}`, { status: res.status });
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

// 200 fallback: stream the whole-file response, keep [start, end], abort after end.
async function readPrefix(res, start, end, controller) {
  console.info('[cr3v] server ignored Range; streaming and aborting at byte', end);
  const want = end - start + 1;
  const out = new Uint8Array(want);
  let filled = 0;
  let pos = 0; // absolute offset of next byte in stream
  const reader = res.body.getReader();
  try {
    while (filled < want) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunkStart = pos;
      const chunkEnd = pos + value.byteLength; // exclusive
      pos = chunkEnd;
      if (chunkEnd <= start) continue;
      const a = Math.max(start, chunkStart) - chunkStart;
      const b = Math.min(end + 1, chunkEnd) - chunkStart;
      out.set(value.subarray(a, b), filled);
      filled += b - a;
    }
  } catch (e) {
    if (controller.signal.aborted) throw new FetchError('aborted', 'aborted');
    throw new FetchError('network', `Stream error: ${e.message}`);
  } finally {
    try { await reader.cancel(); } catch {}
    controller.abort();
  }
  return out.subarray(0, filled);
}
