import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { HEAD_BYTES, parseCr3, extractJpeg, scanJpegs, jpegInfo } from '../src/cr3.js';
import { buildCr3, makeJpeg } from './make-fixture.mjs';

const here = dirname(fileURLToPath(import.meta.url));

function assertJpeg(u8, label) {
  assert.ok(u8 instanceof Uint8Array, `${label}: extractJpeg returned null`);
  assert.ok(u8.length >= 4, `${label}: too short`);
  assert.equal(u8[0], 0xff, `${label}: byte0`);
  assert.equal(u8[1], 0xd8, `${label}: byte1`);
  assert.equal(u8[u8.length - 2], 0xff, `${label}: end-2`);
  assert.equal(u8[u8.length - 1], 0xd9, `${label}: end-1`);
}

function assertRange(actual, expected, label) {
  assert.ok(actual, `${label} missing`);
  assert.equal(actual.offset, expected.offset, `${label}.offset`);
  assert.equal(actual.length, expected.length, `${label}.length`);
  assert.equal(actual.width, expected.width, `${label}.width`);
  assert.equal(actual.height, expected.height, `${label}.height`);
}

describe('synthetic CR3', () => {
  test('HEAD_BYTES is 512 KB', () => {
    assert.equal(HEAD_BYTES, 524288);
  });

  test('full file: thumb, preview, full ranges and dimensions', () => {
    const { bytes, layout } = buildCr3({ orientation: 6 });
    const r = parseCr3(bytes);
    assert.equal(r.ok, true, r.error);
    assert.equal(r.orientation, 6);
    assertRange(r.thumb, layout.thumb, 'thumb');
    assertRange(r.preview, layout.preview, 'preview');
    assertRange(r.full, layout.full, 'full');
    assert.equal(r.preview.width, 1620);
    assert.equal(r.preview.height, 1080);
    assert.equal(r.needBytes, layout.preview.offset + layout.preview.length);
    for (const k of ['thumb', 'preview', 'full']) assertJpeg(extractJpeg(bytes, r[k]), k);
  });

  test('accepts ArrayBuffer and offset Uint8Array views', () => {
    const { bytes, layout } = buildCr3();
    const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    assertRange(parseCr3(ab).preview, layout.preview, 'preview(ab)');
    const big = new Uint8Array(bytes.length + 100);
    big.set(bytes, 100);
    const view = big.subarray(100);
    assertRange(parseCr3(view).preview, layout.preview, 'preview(view)');
    assertJpeg(extractJpeg(view, layout.preview), 'preview(view)');
  });

  test('stco (32-bit chunk offsets) also works', () => {
    const { bytes, layout } = buildCr3({ useStco: true });
    assertRange(parseCr3(bytes).full, layout.full, 'full');
  });

  test('head-only buffer (512 KB) with full JPEG beyond the buffer', () => {
    const { bytes, layout } = buildCr3({ fullBytes: 900000 });
    assert.ok(bytes.length > HEAD_BYTES);
    assert.ok(layout.full.offset + layout.full.length > HEAD_BYTES);
    const head = bytes.slice(0, HEAD_BYTES);
    const r = parseCr3(head);
    assert.equal(r.ok, true, r.error);
    assertRange(r.thumb, layout.thumb, 'thumb');
    assertRange(r.preview, layout.preview, 'preview');
    assertRange(r.full, layout.full, 'full');
    assert.ok(r.needBytes <= HEAD_BYTES);
    assertJpeg(extractJpeg(head, r.thumb), 'thumb');
    assertJpeg(extractJpeg(head, r.preview), 'preview');
    // full JPEG fetched as a separate range: bytes[0] is at absolute offset full.offset
    const fullRange = bytes.slice(r.full.offset, r.full.offset + r.full.length);
    assertJpeg(extractJpeg(fullRange, r.full, r.full.offset), 'full(ranged)');
  });

  test('preview extending past the buffer: correct range and needBytes > buffer length', () => {
    const { bytes, layout } = buildCr3({ previewBytes: 300000 });
    const cut = layout.preview.offset + 100;
    const head = bytes.slice(0, cut);
    const r = parseCr3(head);
    assert.equal(r.ok, true, r.error);
    assertRange(r.preview, layout.preview, 'preview');
    assertRange(r.thumb, layout.thumb, 'thumb');
    assertRange(r.full, layout.full, 'full');
    assert.ok(r.needBytes > head.length);
    assert.equal(r.needBytes, layout.preview.offset + layout.preview.length);
    // caller fetches the rest and extracts
    const more = bytes.slice(0, r.needBytes);
    assertJpeg(extractJpeg(more, r.preview), 'preview');
    // extracting from the short buffer must not throw (may return null)
    extractJpeg(head, r.preview);
  });

  test('preview PRVW box lies beyond the buffer: needBytes asks for more', () => {
    const { bytes, layout } = buildCr3({ xmpBytes: 600000 });
    const head = bytes.slice(0, HEAD_BYTES);
    const r = parseCr3(head);
    assert.equal(r.ok, true, r.error);
    assertRange(r.thumb, layout.thumb, 'thumb');
    assert.equal(r.preview, null);
    assert.ok(r.needBytes > HEAD_BYTES);
    const r2 = parseCr3(bytes.slice(0, r.needBytes));
    assertRange(r2.preview, layout.preview, 'preview(after refetch)');
  });

  test('orientation: II and MM byte orders', () => {
    for (const byteOrder of ['II', 'MM']) {
      for (const orientation of [1, 3, 6, 8]) {
        const { bytes } = buildCr3({ orientation, byteOrder });
        const r = parseCr3(bytes);
        assert.equal(r.ok, true);
        assert.equal(r.orientation, orientation, `${byteOrder} ${orientation}`);
      }
    }
  });

  test('THMB version 0 and version 1 (data at +24)', () => {
    for (const thmbVersion of [0, 1]) {
      const { bytes, layout } = buildCr3({ thmbVersion });
      const r = parseCr3(bytes);
      assertRange(r.thumb, layout.thumb, `thumb v${thmbVersion}`);
      assertJpeg(extractJpeg(bytes, r.thumb), `thumb v${thmbVersion}`);
    }
  });

  test('THMB version 1 with JPEG data a few bytes after +24 (forward scan)', () => {
    const { bytes, layout } = buildCr3({ thmbVersion: 1, thmbDataOffset: 28 });
    const r = parseCr3(bytes);
    assertRange(r.thumb, layout.thumb, 'thumb');
    assertJpeg(extractJpeg(bytes, r.thumb), 'thumb');
  });

  test('PRVW child found regardless of the gap after the uuid', () => {
    const { bytes, layout } = buildCr3({ prvwGap: 20 });
    assertRange(parseCr3(bytes).preview, layout.preview, 'preview');
  });

  test('extractJpeg: marker-scan fallback when the range is off by a few bytes', () => {
    const { bytes, layout } = buildCr3();
    const p = layout.preview;
    const exact = extractJpeg(bytes, p);
    assertJpeg(exact, 'exact');
    for (const [dOff, dLen] of [[-5, 0], [5, 0], [0, 7], [0, -7], [-3, 10], [4, -9], [-16, 32]]) {
      const got = extractJpeg(bytes, { offset: p.offset + dOff, length: p.length + dLen });
      assertJpeg(got, `off ${dOff} len ${dLen}`);
      assert.equal(got.length, p.length, `off ${dOff} len ${dLen}: length`);
      assert.deepEqual(got, exact);
    }
    // with base
    const base = p.offset - 50;
    const slice = bytes.slice(base, p.offset + p.length + 50);
    assert.deepEqual(extractJpeg(slice, { offset: p.offset + 3, length: p.length - 3 }, base), exact);
    // returns a copy
    exact[0] = 0;
    assert.equal(bytes[p.offset], 0xff);
  });

  test('extractJpeg: garbage / out of range → null, never throws', () => {
    const { bytes } = buildCr3();
    assert.equal(extractJpeg(new Uint8Array(1000), { offset: 10, length: 100 }), null);
    assert.equal(extractJpeg(bytes, { offset: bytes.length + 10000, length: 100 }), null);
    assert.equal(extractJpeg(bytes, null), null);
    assert.equal(extractJpeg(null, { offset: 0, length: 10 }), null);
    assert.equal(extractJpeg(bytes, { offset: NaN, length: 10 }), null);
  });

  test('scanJpegs finds embedded JPEGs sorted by length desc', () => {
    const { bytes, layout } = buildCr3();
    const found = scanJpegs(bytes);
    const want = [layout.full, layout.preview, layout.thumb];
    for (const w of want) {
      assert.ok(found.some((f) => f.offset === w.offset && f.length === w.length), `missing ${w.offset}`);
    }
    for (let i = 1; i < found.length; i++) assert.ok(found[i - 1].length >= found[i].length);
    const base = 1000;
    const j = makeJpeg(500, 10, 10);
    const buf = new Uint8Array(2000);
    buf.set(j, 300);
    assert.deepEqual(scanJpegs(buf, base), [{ offset: base + 300, length: 500 }]);
  });

  test('fallback to scanJpegs when the PRVW box is missing', () => {
    const { bytes, layout } = buildCr3();
    // Corrupt the PRVW uuid so it is no longer recognised.
    const r0 = parseCr3(bytes);
    const prvwUuidPos = r0.preview.offset - 24 - 8 - 16; // child start - gap - uuid
    assert.equal(bytes[prvwUuidPos], 0xea);
    const bad = bytes.slice();
    bad[prvwUuidPos] = 0x00;
    const r = parseCr3(bad);
    assert.equal(r.ok, true, r.error);
    assert.equal(r.preview.offset, layout.preview.offset);
    assert.equal(r.preview.length, layout.preview.length);
    assert.equal(r.preview.width, 1620);
    assert.equal(r.preview.height, 1080);
  });

  test('truncated / non-CR3 / empty / random → ok:false, never throws', () => {
    const { bytes } = buildCr3();
    const cases = {
      empty: new Uint8Array(0),
      emptyAB: new ArrayBuffer(0),
      tiny: bytes.slice(0, 10),
      ftypOnly: bytes.slice(0, 24),
      moovCut: bytes.slice(0, 300),
      zeros: new Uint8Array(4096),
      notCrx: (() => { const b = bytes.slice(); b.set(new TextEncoder().encode('isom'), 8); return b; })(),
      mp4ish: new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
      notBuffer: 'hello',
      undef: undefined,
    };
    for (const [name, buf] of Object.entries(cases)) {
      let r;
      assert.doesNotThrow(() => { r = parseCr3(buf); }, name);
      assert.equal(r.ok, false, name);
      assert.equal(typeof r.error, 'string', name);
    }
    const cut = parseCr3(bytes.slice(0, 300));
    assert.match(cut.error, /moov truncated, need \d+ bytes/);

    // random bytes, and random bytes behind a valid ftyp: never throw
    let seed = 12345;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) >>> 16) & 255;
    for (let k = 0; k < 200; k++) {
      const n = 1 + (rnd() * 37 + k * 13) % 5000;
      const b = new Uint8Array(n);
      for (let i = 0; i < n; i++) b[i] = rnd();
      if (k % 2) b.set(bytes.subarray(0, Math.min(n, 24)), 0);
      let r;
      assert.doesNotThrow(() => { r = parseCr3(b); });
      assert.equal(typeof r.ok, 'boolean');
      if (k % 2 === 0) assert.equal(r.ok, false, 'random bytes without ftyp');
      assert.doesNotThrow(() => scanJpegs(b));
      assert.doesNotThrow(() => extractJpeg(b, { offset: rnd(), length: rnd() * 10 }));
    }
    // truncated at every prefix length of the header region: never throws
    for (let n = 0; n < 2000; n += 7) assert.doesNotThrow(() => parseCr3(bytes.subarray(0, n)));
  });

  test('corrupted boxes inside moov do not throw', () => {
    const { bytes } = buildCr3();
    let seed = 99;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) >>> 16);
    for (let k = 0; k < 300; k++) {
      const b = bytes.slice();
      for (let m = 0; m < 4; m++) b[24 + (rnd() % 1500)] = rnd() & 255;
      assert.doesNotThrow(() => parseCr3(b));
    }
  });
});

// ---------------------------------------------------------- real fixtures

const fixDir = join(here, 'fixtures');
const realFiles = existsSync(fixDir)
  ? readdirSync(fixDir).filter((f) => /\.cr3$/i.test(f)).map((f) => join(fixDir, f))
  : [];

describe('real CR3 fixtures', () => {
  if (realFiles.length === 0) {
    test('no real fixtures in test/fixtures (skipped)', { skip: 'drop *.cr3 files into test/fixtures to enable' }, () => {});
    return;
  }
  for (const file of realFiles) {
    test(file, () => {
      const bytes = new Uint8Array(readFileSync(file));
      const r = parseCr3(bytes);
      assert.equal(r.ok, true, r.error);
      assert.ok(r.orientation >= 1 && r.orientation <= 8);
      assert.ok(r.thumb, 'thumb');
      assert.ok(r.preview, 'preview');
      assert.ok(r.full, 'full');
      for (const k of ['thumb', 'preview', 'full']) {
        const j = extractJpeg(bytes, r[k]);
        assertJpeg(j, k);
        assert.equal(j.length, r[k].length, `${k}: extracted length equals header length`);
      }
      // preview header dims match the JPEG's own SOF dims
      const info = jpegInfo(extractJpeg(bytes, r.preview));
      assert.equal(r.preview.width, info.width, 'preview width');
      assert.equal(r.preview.height, info.height, 'preview height');
      const tinfo = jpegInfo(extractJpeg(bytes, r.thumb));
      assert.equal(r.thumb.width, tinfo.width, 'thumb width');
      assert.equal(r.thumb.height, tinfo.height, 'thumb height');

      // head-only parse gives the same answer
      const head = bytes.slice(0, Math.min(HEAD_BYTES, bytes.length));
      const h = parseCr3(head);
      if (h.ok) {
        assert.deepEqual(h.thumb, r.thumb);
        assert.deepEqual(h.full, r.full);
        assert.equal(h.orientation, r.orientation);
        if (h.preview) assert.deepEqual(h.preview, r.preview);
        else assert.ok(h.needBytes > head.length);
        if (h.needBytes > head.length) {
          const h2 = parseCr3(bytes.slice(0, h.needBytes));
          assert.deepEqual(h2.preview, r.preview);
        }
        assertJpeg(extractJpeg(head, h.thumb), 'thumb(head)');
      } else {
        assert.match(h.error, /moov truncated/);
      }
    });
  }
});
