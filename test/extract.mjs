// CLI: node test/extract.mjs <file.cr3> [outdir]
// Writes thumb.jpg, preview.jpg, full.jpg and prints the parse result plus
// whether each embedded JPEG carries an EXIF APP1 segment / orientation tag.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { HEAD_BYTES, parseCr3, extractJpeg, scanJpegs, jpegInfo } from '../src/cr3.js';

const [file, outArg] = process.argv.slice(2);
if (!file) {
  console.error('usage: node test/extract.mjs <file.cr3> [outdir]');
  process.exit(2);
}
const outdir = resolve(outArg || '.');
mkdirSync(outdir, { recursive: true });

const bytes = new Uint8Array(readFileSync(file));
console.log(`file: ${resolve(file)} (${bytes.length} bytes)`);

const head = bytes.subarray(0, Math.min(HEAD_BYTES, bytes.length));
const headResult = parseCr3(head);
console.log(`\nparseCr3(first ${head.length} bytes):`);
console.log(JSON.stringify(headResult, null, 2));

const r = parseCr3(bytes);
console.log('\nparseCr3(whole file):');
console.log(JSON.stringify(r, null, 2));

if (!r.ok) {
  console.log('\nbox parse failed; scanJpegs (top 5):');
  console.log(scanJpegs(bytes).slice(0, 5));
  process.exit(1);
}

console.log(`\norientation (CMT1 IFD0 0x0112): ${r.orientation}`);
for (const k of ['thumb', 'preview', 'full']) {
  const range = r[k];
  if (!range) { console.log(`${k}: not found`); continue; }
  const jpg = extractJpeg(bytes, range);
  if (!jpg) { console.log(`${k}: extract failed for ${JSON.stringify(range)}`); continue; }
  const out = join(outdir, `${k}.jpg`);
  writeFileSync(out, jpg);
  const info = jpegInfo(jpg);
  const ok = jpg[0] === 0xff && jpg[1] === 0xd8 && jpg[jpg.length - 2] === 0xff && jpg[jpg.length - 1] === 0xd9;
  console.log(
    `${k.padEnd(7)} offset=${range.offset} length=${range.length} header=${range.width}x${range.height}` +
    ` sof=${info ? `${info.width}x${info.height}` : '?'} markers=${ok ? 'OK' : 'BAD'}` +
    ` exifAPP1=${info && info.hasExif ? 'yes' : 'no'}` +
    ` exifOrientation=${info && info.exifOrientation ? info.exifOrientation : 'none'}` +
    ` -> ${out}`,
  );
}
