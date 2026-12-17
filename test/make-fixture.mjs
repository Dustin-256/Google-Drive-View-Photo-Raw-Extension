// Builds a synthetic CR3 file in memory with the real box layout
// (ftyp, moov[uuid Canon{CNCV,CCTP,CTBO,CMT1..CMT4,THMB}, mvhd, trak x2], uuid XMP, uuid PRVW, mdat).
// Embedded JPEGs are tiny, marker-valid (SOI, APP0, SOF0, SOS, filler, EOI) but need not decode.

const enc = new TextEncoder();

export const CANON_UUID = '85c0b687820f11e08111f4ce462b6a48';
export const XMP_UUID = 'be7acfcb97a942e89c71999491e3afac';
export const PRVW_UUID = 'eaf42b5e1c984b88b9fbb7dc406e4d16';

function concat(parts) {
  const bufs = parts.map((p) => (typeof p === 'string' ? enc.encode(p) : p));
  const len = bufs.reduce((a, b) => a + b.length, 0);
  const out = new Uint8Array(len);
  let o = 0;
  for (const b of bufs) { out.set(b, o); o += b.length; }
  return out;
}

const be16 = (v) => new Uint8Array([(v >> 8) & 255, v & 255]);
const be32 = (v) => new Uint8Array([(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]);
const le16 = (v) => new Uint8Array([v & 255, (v >> 8) & 255]);
const le32 = (v) => new Uint8Array([v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255]);
const be64 = (v) => concat([be32(Math.floor(v / 4294967296)), be32(v >>> 0)]);
const zeros = (n) => new Uint8Array(n);
const hexBytes = (h) => new Uint8Array(h.match(/../g).map((x) => parseInt(x, 16)));

function box(type, ...parts) {
  const body = concat(parts);
  return concat([be32(body.length + 8), type, body]);
}
function uuidBox(uuid, ...parts) {
  return box('uuid', hexBytes(uuid), ...parts);
}
function fullBox(type, version, flags, ...parts) {
  return box(type, new Uint8Array([version, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255]), ...parts);
}

/** A marker-valid JPEG of exactly `size` bytes (size >= 64) declaring width x height. */
export function makeJpeg(size, width, height, seed = 1) {
  const head = concat([
    new Uint8Array([0xff, 0xd8]),
    new Uint8Array([0xff, 0xe0]), be16(16), 'JFIF\0', new Uint8Array([1, 1, 0, 0, 1, 0, 1, 0, 0]),
    new Uint8Array([0xff, 0xc0]), be16(17), new Uint8Array([8]), be16(height), be16(width),
    new Uint8Array([3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]),
    new Uint8Array([0xff, 0xda]), be16(12), new Uint8Array([3, 1, 0, 2, 0x11, 3, 0x11, 0, 0x3f, 0]),
  ]);
  if (size < head.length + 8) throw new Error('jpeg size too small');
  const out = new Uint8Array(size);
  out.set(head, 0);
  let x = seed >>> 0 || 1;
  let i = head.length;
  const stop = size - 2;
  while (i < stop) {
    x = (x * 1103515245 + 12345) >>> 0;
    let b = (x >>> 16) & 255;
    if (b === 0xff) {
      // byte-stuffed FF 00, as in real entropy-coded data
      if (i + 1 < stop) { out[i++] = 0xff; out[i++] = 0x00; continue; }
      b = 0xfe;
    }
    out[i++] = b;
  }
  out[size - 2] = 0xff;
  out[size - 1] = 0xd9;
  return out;
}

function tiffIfd0(orientation, byteOrder) {
  const le = byteOrder === 'II';
  const w16 = le ? le16 : be16;
  const w32 = le ? le32 : be32;
  // header (8) + IFD: count(2) + 3 entries(36) + next(4)
  const entry = (tag, type, count, valueBytes) => concat([w16(tag), w16(type), w32(count), valueBytes]);
  const short = (v) => concat([w16(v), zeros(2)]);
  return concat([
    le ? 'II' : 'MM', w16(42), w32(8),
    w16(3),
    entry(0x010f, 2, 4, enc.encode('Can\0')), // Make (fits inline)
    entry(0x0112, 3, 1, short(orientation)),   // Orientation
    entry(0x0128, 3, 1, short(2)),             // ResolutionUnit
    w32(0),
  ]);
}

function thmbBox(jpeg, width, height, version, dataOffset) {
  // size(4) type(4) version(1) flags(3) width(2) height(2) jpegSize(4) unknown(2) unknown(2) = 24
  const pad = dataOffset - 24;
  return box('THMB',
    new Uint8Array([version, 0, 0, 0]), be16(width), be16(height), be32(jpeg.length),
    be16(version === 1 ? 1 : 0), be16(0),
    zeros(pad), jpeg);
}

function crawEntry(width, height) {
  // size,type(8) reserved(6) dataRefIndex(2) predefined/reserved(16) width(2) height(2) ...
  return box('CRAW', zeros(6), be16(1), zeros(16), be16(width), be16(height),
    be32(0x00480000), be32(0x00480000), be32(0), be16(1), zeros(32), be16(24), be16(0xffff));
}

function trak(trackId, w, h, chunkOffset, sampleLength, useStco) {
  const stsd = fullBox('stsd', 0, 0, be32(1), crawEntry(w, h));
  const stts = fullBox('stts', 0, 0, be32(1), be32(1), be32(1));
  const stsc = fullBox('stsc', 0, 0, be32(1), be32(1), be32(1), be32(1));
  const stsz = fullBox('stsz', 0, 0, be32(0), be32(1), be32(sampleLength));
  const co = useStco
    ? fullBox('stco', 0, 0, be32(1), be32(chunkOffset))
    : fullBox('co64', 0, 0, be32(1), be64(chunkOffset));
  const stbl = box('stbl', stsd, stts, stsc, stsz, co);
  const dinf = box('dinf', fullBox('dref', 0, 0, be32(1), fullBox('url ', 0, 1)));
  const minf = box('minf', fullBox('vmhd', 0, 1, zeros(8)), dinf, stbl);
  const mdhd = fullBox('mdhd', 0, 0, zeros(16), zeros(4));
  const hdlr = fullBox('hdlr', 0, 0, be32(0), 'vide', zeros(12), 'CR3\0');
  const tkhd = fullBox('tkhd', 0, 3, zeros(8), be32(trackId), zeros(60), be32(w << 16), be32(h << 16));
  return box('trak', tkhd, box('mdia', mdhd, hdlr, minf));
}

/**
 * Build a synthetic CR3.
 * Options:
 *   orientation (1..8, default 1), byteOrder ('II'|'MM', default 'II')
 *   thmbVersion (0|1, default 0), thmbDataOffset (default 24)
 *   thumbBytes (default 3000), thumbW/thumbH (160x120)
 *   previewBytes (default 20000), previewW/previewH (1620x1080)
 *   fullBytes (default 50000), fullW/fullH (6000x4000)
 *   xmpBytes (default 1000) — padding inside the XMP box (pushes PRVW later)
 *   prvwGap (default 8) — bytes between the PRVW uuid header and the PRVW child
 *   useStco (default false) — 32-bit chunk offsets instead of co64
 * Returns { bytes: Uint8Array, layout: { orientation, thumb, preview, full, mdatStart } }.
 */
export function buildCr3(opts = {}) {
  const o = {
    orientation: 1, byteOrder: 'II', thmbVersion: 0, thmbDataOffset: 24,
    thumbBytes: 3000, thumbW: 160, thumbH: 120,
    previewBytes: 20000, previewW: 1620, previewH: 1080,
    fullBytes: 50000, fullW: 6000, fullH: 4000,
    xmpBytes: 1000, prvwGap: 8, useStco: false,
    ...opts,
  };
  const thumbJpeg = makeJpeg(o.thumbBytes, o.thumbW, o.thumbH, 11);
  const previewJpeg = makeJpeg(o.previewBytes, o.previewW, o.previewH, 22);
  const fullJpeg = makeJpeg(o.fullBytes, o.fullW, o.fullH, 33);
  const raw = makeJpeg(4096, 64, 64, 44); // stand-in for track 2 data

  const ftyp = box('ftyp', 'crx ', be32(1), 'crx ', 'isom');

  const buildMoov = (fullOff, rawOff) => {
    const thmb = thmbBox(thumbJpeg, o.thumbW, o.thumbH, o.thmbVersion, o.thmbDataOffset);
    const canon = uuidBox(CANON_UUID,
      box('CNCV', 'CanonCR3_001/01.09.00/01.00.00'),
      box('CCTP', zeros(4), be32(3), box('CCDT', zeros(16))),
      box('CTBO', be32(1), be32(1), be64(0), be64(0)),
      box('CMT1', tiffIfd0(o.orientation, o.byteOrder)),
      box('CMT2', tiffIfd0(1, o.byteOrder)),
      box('CMT3', tiffIfd0(1, o.byteOrder)),
      box('CMT4', tiffIfd0(1, o.byteOrder)),
      thmb);
    const mvhd = fullBox('mvhd', 0, 0, zeros(96));
    return box('moov', canon, mvhd,
      trak(1, o.fullW, o.fullH, fullOff, fullJpeg.length, o.useStco),
      trak(2, 6000, 4000, rawOff, raw.length, o.useStco));
  };

  const xmp = uuidBox(XMP_UUID, '<x:xmpmeta xmlns:x="adobe:ns:meta/">', zeros(o.xmpBytes), '</x:xmpmeta>');
  const prvwChild = box('PRVW', zeros(4), be16(1), be16(o.previewW), be16(o.previewH), be16(1), be32(previewJpeg.length), previewJpeg);
  const prvw = uuidBox(PRVW_UUID, zeros(4), be32(1), zeros(o.prvwGap - 8), prvwChild);

  // Pass 1 to get sizes (offset values don't affect sizes), pass 2 with real offsets.
  const moovSize = buildMoov(0, 0).length;
  const mdatStart = ftyp.length + moovSize + xmp.length + prvw.length;
  const fullOff = mdatStart + 8;
  const rawOff = fullOff + fullJpeg.length;
  const moov = buildMoov(fullOff, rawOff);
  const mdat = box('mdat', fullJpeg, raw);
  const bytes = concat([ftyp, moov, xmp, prvw, mdat]);

  // Locate the THMB data and PRVW data for the expected layout.
  const moovStart = ftyp.length;
  const thmbStart = indexOf4cc(bytes, 'THMB', moovStart) - 4;
  const prvwStart = indexOf4cc(bytes, 'PRVW', moovStart + moovSize + xmp.length) - 4;
  return {
    bytes,
    layout: {
      orientation: o.orientation,
      mdatStart,
      thumb: { offset: thmbStart + o.thmbDataOffset, length: thumbJpeg.length, width: o.thumbW, height: o.thumbH },
      preview: { offset: prvwStart + 24, length: previewJpeg.length, width: o.previewW, height: o.previewH },
      full: { offset: fullOff, length: fullJpeg.length, width: o.fullW, height: o.fullH },
    },
  };
}

function indexOf4cc(u8, s, from) {
  const c = enc.encode(s);
  for (let i = from; i + 4 <= u8.length; i++) {
    if (u8[i] === c[0] && u8[i + 1] === c[1] && u8[i + 2] === c[2] && u8[i + 3] === c[3]) return i;
  }
  return -1;
}
