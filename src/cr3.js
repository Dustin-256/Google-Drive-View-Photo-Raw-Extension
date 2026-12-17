// CR3 (Canon RAW v3, ISO BMFF based) parser.
// Pure functions over ArrayBuffer / Uint8Array. No DOM, no Node APIs:
// runs in a Chrome MV3 service worker and in Node tests.
//
// Layout reference: https://github.com/lclevy/canon_cr3
// All integers are big-endian except inside the TIFF (CMT1) blocks, which
// carry their own byte order.

export const HEAD_BYTES = 524288; // 512 KB

const CANON_UUID = '85c0b687820f11e08111f4ce462b6a48';
const PRVW_UUID = 'eaf42b5e1c984b88b9fbb7dc406e4d16';

// How far inside the PRVW uuid box we look for the 'PRVW' child 4cc.
const PRVW_SEARCH = 256;
// Slack (bytes) around a range used by extractJpeg's marker-scan fallback.
const EXTRACT_SLACK = 1024;
// How many bytes past the expected start of a THMB/PRVW JPEG we scan for FF D8.
const SOI_SCAN = 32;

// ---------------------------------------------------------------- helpers

function toU8(buf) {
  if (buf instanceof Uint8Array) return buf;
  if (buf instanceof ArrayBuffer) return new Uint8Array(buf);
  if (ArrayBuffer.isView(buf)) return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  return null;
}

function u16(u8, p) {
  return (u8[p] << 8) | u8[p + 1];
}

function u32(u8, p) {
  return ((u8[p] << 24) >>> 0) + (u8[p + 1] << 16) + (u8[p + 2] << 8) + u8[p + 3];
}

function u64(u8, p) {
  return u32(u8, p) * 4294967296 + u32(u8, p + 4);
}

function fourcc(u8, p) {
  return String.fromCharCode(u8[p], u8[p + 1], u8[p + 2], u8[p + 3]);
}

function hex(u8, p, n) {
  let s = '';
  for (let i = 0; i < n; i++) s += u8[p + i].toString(16).padStart(2, '0');
  return s;
}

function isSoi(u8, p) {
  return p >= 0 && p + 1 < u8.length && u8[p] === 0xff && u8[p + 1] === 0xd8;
}

function isEoi(u8, p) {
  return p >= 0 && p + 1 < u8.length && u8[p] === 0xff && u8[p + 1] === 0xd9;
}

// Read a box header at `pos`. `limit` is used for size==0 ("to end").
// Returns null if the header is not fully inside the buffer,
// { bad: true } if the header is malformed, else a box descriptor.
function readBox(u8, pos, limit) {
  if (pos < 0 || pos + 8 > u8.length) return null;
  let size = u32(u8, pos);
  const type = fourcc(u8, pos + 4);
  let hdr = 8;
  if (size === 1) {
    if (pos + 16 > u8.length) return null;
    size = u64(u8, pos + 8);
    hdr = 16;
  } else if (size === 0) {
    size = Math.max(0, limit - pos);
  }
  let uuid = null;
  if (type === 'uuid') {
    if (pos + hdr + 16 > u8.length) return null;
    uuid = hex(u8, pos + hdr, 16);
    hdr += 16;
  }
  if (size < hdr) return { bad: true };
  return { start: pos, end: pos + size, size, type, hdr, uuid };
}

// Children of a container box, given the byte range of its payload.
// Stops at the first malformed child or the first child extending past `end`
// or past the buffer.
function children(u8, start, end) {
  const out = [];
  const stop = Math.min(end, u8.length);
  let pos = start;
  while (pos + 8 <= stop) {
    const b = readBox(u8, pos, end);
    if (!b || b.bad || b.end > end) break;
    out.push(b);
    if (b.end <= pos) break;
    pos = b.end;
  }
  return out;
}

function child(u8, box, type, extraSkip = 0) {
  if (!box) return null;
  return children(u8, box.start + box.hdr + extraSkip, box.end).find((c) => c.type === type) || null;
}

function path(u8, box, types) {
  let cur = box;
  for (const t of types) {
    cur = child(u8, cur, t);
    if (!cur) return null;
  }
  return cur;
}

// --------------------------------------------------------------- TIFF / EXIF

// Read tag 0x0112 (Orientation) from IFD0 of a TIFF block at [t, end).
function tiffOrientation(u8, t, end) {
  end = Math.min(end, u8.length);
  if (t + 8 > end) return 1;
  let le;
  if (u8[t] === 0x49 && u8[t + 1] === 0x49 && u8[t + 2] === 0x2a && u8[t + 3] === 0x00) le = true;
  else if (u8[t] === 0x4d && u8[t + 1] === 0x4d && u8[t + 2] === 0x00 && u8[t + 3] === 0x2a) le = false;
  else return 1;
  const r16 = (p) => (le ? u8[p] | (u8[p + 1] << 8) : u16(u8, p));
  const r32 = (p) => (le ? (u8[p] | (u8[p + 1] << 8) | (u8[p + 2] << 16)) + u8[p + 3] * 16777216 : u32(u8, p));
  const ifd = t + r32(t + 4);
  if (ifd + 2 > end) return 1;
  const n = r16(ifd);
  for (let i = 0; i < n; i++) {
    const e = ifd + 2 + i * 12;
    if (e + 12 > end) break;
    if (r16(e) === 0x0112) {
      const type = r16(e + 2);
      let v;
      if (type === 3) v = r16(e + 8); // SHORT
      else if (type === 4) v = r32(e + 8); // LONG (non-standard, tolerate)
      else return 1;
      return v >= 1 && v <= 8 ? v : 1;
    }
  }
  return 1;
}

// ---------------------------------------------------------------- JPEG walk

// Walk JPEG segments structurally from an SOI at `s`. Returns the exclusive
// end offset (just past EOI) or -1. Skips APPn payloads by length, so EXIF
// thumbnails embedded in the JPEG do not cut it short.
function jpegEnd(u8, s, limit) {
  limit = Math.min(limit, u8.length);
  if (s + 4 > limit || u8[s] !== 0xff || u8[s + 1] !== 0xd8) return -1;
  let p = s + 2;
  while (p + 2 <= limit) {
    if (u8[p] !== 0xff) return -1;
    const m = u8[p + 1];
    if (m === 0xff) { p++; continue; } // fill byte
    if (m === 0xd9) return p + 2;
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { p += 2; continue; }
    if (m === 0x00 || m === 0xd8) return -1;
    if (p + 4 > limit) return -1;
    const L = u16(u8, p + 2);
    if (L < 2) return -1;
    p += 2 + L;
    if (m === 0xda) {
      // entropy-coded data: run until a real marker
      while (p + 1 < limit) {
        if (u8[p] === 0xff) {
          const n = u8[p + 1];
          if (n === 0x00 || (n >= 0xd0 && n <= 0xd7)) { p += 2; continue; }
          if (n === 0xff) { p++; continue; }
          break;
        }
        p++;
      }
      if (p + 1 >= limit) return -1;
    }
  }
  return -1;
}

/**
 * Basic info from a JPEG's header segments (before SOS).
 * Returns { width, height, hasExif, exifOrientation } or null if not a JPEG.
 * exifOrientation is 0 when there is no EXIF orientation tag.
 */
export function jpegInfo(bytes) {
  try {
    const u8 = toU8(bytes);
    if (!u8 || !isSoi(u8, 0)) return null;
    const info = { width: 0, height: 0, hasExif: false, exifOrientation: 0 };
    let p = 2;
    while (p + 4 <= u8.length) {
      if (u8[p] !== 0xff) break;
      const m = u8[p + 1];
      if (m === 0xff) { p++; continue; }
      if (m === 0xd9 || m === 0xda) break;
      if (m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { p += 2; continue; }
      const L = u16(u8, p + 2);
      if (L < 2) break;
      const d = p + 4;
      if (m === 0xe1 && d + 6 <= u8.length && fourcc(u8, d) === 'Exif' && u8[d + 4] === 0 && u8[d + 5] === 0) {
        info.hasExif = true;
        const t = d + 6;
        const o = tiffOrientationRaw(u8, t, p + 2 + L);
        if (o) info.exifOrientation = o;
      }
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc && d + 5 <= u8.length) {
        info.height = u16(u8, d + 1);
        info.width = u16(u8, d + 3);
      }
      p += 2 + L;
    }
    return info;
  } catch {
    return null;
  }
}

// Like tiffOrientation but returns 0 when the tag is absent.
function tiffOrientationRaw(u8, t, end) {
  return hasOrientationTag(u8, t, end) ? tiffOrientation(u8, t, end) : 0;
}

function hasOrientationTag(u8, t, end) {
  end = Math.min(end, u8.length);
  if (t + 8 > end) return false;
  const le = u8[t] === 0x49;
  if (!(le || u8[t] === 0x4d)) return false;
  const r16 = (p) => (le ? u8[p] | (u8[p + 1] << 8) : u16(u8, p));
  const r32 = (p) => (le ? (u8[p] | (u8[p + 1] << 8) | (u8[p + 2] << 16)) + u8[p + 3] * 16777216 : u32(u8, p));
  const ifd = t + r32(t + 4);
  if (ifd + 2 > end) return false;
  const n = r16(ifd);
  for (let i = 0; i < n; i++) {
    const e = ifd + 2 + i * 12;
    if (e + 12 > end) break;
    if (r16(e) === 0x0112) return true;
  }
  return false;
}

// ------------------------------------------------------------- public API

/**
 * Scan bytes for embedded JPEGs (FF D8 FF ... FF D9).
 * Returns [{offset, length}] (absolute offsets: base + index) sorted by length desc.
 */
export function scanJpegs(bytes, base = 0) {
  const out = [];
  try {
    const u8 = toU8(bytes);
    if (!u8) return out;
    const n = u8.length;
    let i = 0;
    while (i + 3 < n) {
      if (u8[i] === 0xff && u8[i + 1] === 0xd8 && u8[i + 2] === 0xff) {
        let e = jpegEnd(u8, i, n);
        if (e < 0) {
          // structural walk failed: naive search for the first EOI
          for (let j = i + 3; j + 1 < n; j++) {
            if (u8[j] === 0xff && u8[j + 1] === 0xd9) { e = j + 2; break; }
          }
        }
        if (e > i) {
          out.push({ offset: base + i, length: e - i });
          i = e;
          continue;
        }
      }
      i++;
    }
  } catch {
    // never throw
  }
  out.sort((a, b) => b.length - a.length);
  return out;
}

/**
 * Slice a JPEG out of `bytes`, where bytes[0] is at absolute file offset `base`.
 * Returns a Uint8Array copy, or null.
 */
export function extractJpeg(bytes, range, base = 0) {
  try {
    const u8 = toU8(bytes);
    if (!u8 || !range) return null;
    const off = Number(range.offset);
    const len = Number(range.length);
    if (!Number.isFinite(off) || !Number.isFinite(len) || len < 0) return null;
    const rel = off - base;
    const n = u8.length;

    // Fast path: exact range with markers at both ends.
    if (rel >= 0 && len >= 4 && rel + len <= n && isSoi(u8, rel) && isEoi(u8, rel + len - 2)) {
      return u8.slice(rel, rel + len);
    }

    // Fallback: marker scan in the window +- slack.
    const ws = Math.max(0, rel - EXTRACT_SLACK);
    const we = Math.min(n, rel + len + EXTRACT_SLACK);
    if (we - ws < 4) return null;
    let s = -1;
    for (let i = ws; i + 2 < we; i++) {
      if (u8[i] === 0xff && u8[i + 1] === 0xd8 && u8[i + 2] === 0xff) { s = i; break; }
    }
    if (s < 0) return null;

    // Prefer a structural end, then the last EOI inside the nominal range,
    // then the last EOI inside the slack window.
    let e = jpegEnd(u8, s, we);
    if (e < 0) {
      const nominalEnd = Math.min(n, Math.max(s + 2, rel + len));
      for (let j = nominalEnd - 2; j >= s + 2; j--) {
        if (u8[j] === 0xff && u8[j + 1] === 0xd9) { e = j + 2; break; }
      }
      if (e < 0) {
        for (let j = we - 2; j >= nominalEnd - 1 && j >= s + 2; j--) {
          if (u8[j] === 0xff && u8[j + 1] === 0xd9) { e = j + 2; break; }
        }
      }
    }
    if (e < 0) return null;
    return u8.slice(s, e);
  } catch {
    return null;
  }
}

// If bytes at `p` are not SOI (and the bytes are available), scan forward a
// little for it. Returns the adjusted offset (unchanged if nothing better found).
function findSoiNear(u8, p, maxEnd) {
  if (p + 2 > u8.length) return p; // not in buffer: trust the header
  if (isSoi(u8, p)) return p;
  const lim = Math.min(u8.length, maxEnd, p + SOI_SCAN);
  for (let i = p + 1; i + 1 < lim; i++) if (isSoi(u8, i)) return i;
  return p;
}

function parseThmb(u8, b) {
  const s = b.start;
  if (s + 24 > u8.length) return null;
  const version = u8[s + 8];
  const width = u16(u8, s + 12);
  const height = u16(u8, s + 14);
  const length = u32(u8, s + 16);
  if (!length) return null;
  // Both version 0 and version 1 put the JPEG at +24 in practice; if it does
  // not start with FF D8 there, scan forward a few bytes.
  const offset = findSoiNear(u8, s + 24, b.end);
  return { offset, length, width, height, version };
}

function parsePrvw(u8, ub) {
  // Find the 'PRVW' child 4cc inside the PRVW uuid box.
  const from = ub.start + ub.hdr;
  const to = Math.min(ub.end, from + PRVW_SEARCH);
  const lim = Math.min(to, u8.length);
  for (let i = from + 4; i + 4 <= lim; i++) {
    if (u8[i] === 0x50 && u8[i + 1] === 0x52 && u8[i + 2] === 0x56 && u8[i + 3] === 0x57) {
      const p = i - 4;
      if (p + 24 > u8.length) return { need: p + 24 + SOI_SCAN };
      const width = u16(u8, p + 14);
      const height = u16(u8, p + 16);
      const length = u32(u8, p + 20);
      if (!length) continue;
      const offset = findSoiNear(u8, p + 24, ub.end);
      return { preview: { offset, length, width, height } };
    }
  }
  if (lim < to) return { need: to }; // search region cut off by the buffer
  return {};
}

function parseTrak(u8, trak) {
  const stbl = path(u8, trak, ['mdia', 'minf', 'stbl']);
  if (!stbl) return null;
  const kids = children(u8, stbl.start + stbl.hdr, stbl.end);
  const co64 = kids.find((c) => c.type === 'co64');
  const stco = kids.find((c) => c.type === 'stco');
  const stsz = kids.find((c) => c.type === 'stsz');
  const stsd = kids.find((c) => c.type === 'stsd');

  let offset = -1;
  if (co64 && co64.start + 24 <= co64.end && u32(u8, co64.start + 12) > 0) offset = u64(u8, co64.start + 16);
  else if (stco && stco.start + 20 <= stco.end && u32(u8, stco.start + 12) > 0) offset = u32(u8, stco.start + 16);

  let length = -1;
  if (stsz && stsz.start + 20 <= stsz.end) {
    const sampleSize = u32(u8, stsz.start + 12);
    const count = u32(u8, stsz.start + 16);
    if (sampleSize) length = sampleSize;
    else if (count > 0 && stsz.start + 24 <= stsz.end) length = u32(u8, stsz.start + 20);
  }

  let width = 0;
  let height = 0;
  if (stsd) {
    // stsd is a full box: version/flags(4) + entry_count(4) before the entries.
    const entries = children(u8, stsd.start + stsd.hdr + 8, stsd.end);
    const craw = entries.find((c) => c.type === 'CRAW');
    if (craw && craw.start + 36 <= craw.end) {
      width = u16(u8, craw.start + 32);
      height = u16(u8, craw.start + 34);
    }
  }

  if (offset < 0 || length <= 0) return null;
  return { offset, length, width, height };
}

/**
 * Parse the head of a CR3 file. Never throws.
 * Offsets are absolute file offsets and may extend beyond the buffer.
 */
export function parseCr3(buffer) {
  try {
    return parseInner(buffer);
  } catch (err) {
    return { ok: false, error: 'parse error: ' + (err && err.message ? err.message : String(err)) };
  }
}

function parseInner(buffer) {
  const u8 = toU8(buffer);
  if (!u8) return { ok: false, error: 'not an ArrayBuffer/Uint8Array' };
  const n = u8.length;
  if (n < 16) return { ok: false, error: 'buffer too small (' + n + ' bytes)' };

  // ftyp with major brand 'crx '
  const ftyp = readBox(u8, 0, n);
  if (!ftyp || ftyp.bad || ftyp.type !== 'ftyp') return { ok: false, error: 'not a CR3: no ftyp box' };
  if (fourcc(u8, 8) !== 'crx ') return { ok: false, error: 'not a CR3: ftyp major brand is "' + fourcc(u8, 8) + '"' };

  // Top-level walk
  const top = [];
  let pos = 0;
  let sawMdat = false;
  let nextUnread = -1; // start of the first top-level box whose header we could not read
  while (true) {
    if (pos >= n) { nextUnread = pos; break; }
    const b = readBox(u8, pos, n);
    if (!b) { nextUnread = pos; break; }
    if (b.bad) break;
    top.push(b);
    if (b.type === 'mdat') { sawMdat = true; break; }
    if (b.end <= pos) break;
    pos = b.end;
  }

  let orientation = 1;
  let thumb = null;
  let preview = null;
  let full = null;
  let need = 0; // bytes needed to locate the preview header, if not yet locatable

  const moov = top.find((b) => b.type === 'moov');
  if (moov) {
    if (moov.end > n) return { ok: false, error: 'moov truncated, need ' + moov.end + ' bytes' };
    const mkids = children(u8, moov.start + moov.hdr, moov.end);
    const canon = mkids.find((c) => c.type === 'uuid' && c.uuid === CANON_UUID);
    if (canon) {
      for (const c of children(u8, canon.start + canon.hdr, canon.end)) {
        if (c.type === 'CMT1') orientation = tiffOrientation(u8, c.start + c.hdr, c.end);
        else if (c.type === 'THMB' && !thumb) {
          const t = parseThmb(u8, c);
          if (t) thumb = { offset: t.offset, length: t.length, width: t.width, height: t.height };
        }
      }
    }
    const trak = mkids.find((c) => c.type === 'trak');
    if (trak) full = parseTrak(u8, trak);
  }

  const prvwBox = top.find((b) => b.type === 'uuid' && b.uuid === PRVW_UUID);
  if (prvwBox) {
    const r = parsePrvw(u8, prvwBox);
    if (r.preview) preview = r.preview;
    else if (r.need) need = r.need;
  } else if (!sawMdat && nextUnread >= 0) {
    // The walk ran off the buffer before reaching PRVW/mdat: the PRVW box
    // may lie just beyond. Ask for enough to read its header.
    need = nextUnread + 8 + 16 + PRVW_SEARCH;
  }

  // Fallback: raw JPEG scan of the buffer (only when more bytes would not help).
  if ((!preview || !thumb) && !need) {
    const isKnown = (j) =>
      (thumb && j.offset === thumb.offset) ||
      (full && j.offset === full.offset);
    const found = scanJpegs(u8, 0).filter((j) => !isKnown(j) && j.length > 64);
    const withDims = (j) => {
      const info = jpegInfo(u8.subarray(j.offset, j.offset + j.length));
      return { offset: j.offset, length: j.length, width: info ? info.width : 0, height: info ? info.height : 0 };
    };
    if (!preview && found.length) preview = withDims(found.shift());
    if (!thumb && found.length) thumb = withDims(found[found.length - 1]);
  }

  if (!moov && !preview && !thumb) {
    return { ok: false, error: nextUnread >= 0 && !sawMdat ? 'moov not found in first ' + n + ' bytes' : 'moov not found' };
  }

  let needBytes = need;
  if (thumb) needBytes = Math.max(needBytes, thumb.offset + thumb.length);
  if (preview) needBytes = Math.max(needBytes, preview.offset + preview.length);

  return { ok: true, orientation, thumb, preview, full, needBytes };
}
