// Progressive load (preview, then full), zoom/pan, key forwarding.
// Images are read from the extension's Cache Storage, never sent as messages.

const DRIVE_ORIGIN = 'https://drive.google.com';
const $ = (id) => document.getElementById(id);
const stage = $('stage'), img = $('img'), spinner = $('spinner'), notice = $('notice');
const badge = $('badge'), download = $('download');

// orientation -> rotation (deg, clockwise) and horizontal mirror (applied first)
const ORIENT = {
  1: [0, 1], 2: [0, -1], 3: [180, 1], 4: [180, -1],
  5: [270, -1], 6: [90, 1], 7: [90, -1], 8: [270, 1],
};

const state = {
  gen: 0,
  params: null,     // { id, authuser, resourcekey, name }
  url: null,        // current object URL
  part: null,       // 'preview' | 'full'
  natW: 0, natH: 0, orient: 1,
  mode: 'fit',      // 'fit' | 'actual' | 'zoom'
  s: 1, tx: 0, ty: 0,
  // Insets (px) that keep the fitted photo clear of Drive's toolbar and
  // arrows, like Drive's own image viewer. Sent by the content script.
  inset: { top: 0, right: 0, bottom: 0, left: 0 },
};

// ---- messaging -------------------------------------------------------------

function toParent(msg) {
  if (parent !== window) parent.postMessage({ cr3v: true, ...msg }, DRIVE_ORIGIN);
}

async function ask(msg) {
  try {
    return (await chrome.runtime.sendMessage(msg)) || { ok: false, error: 'noreply' };
  } catch (e) {
    return { ok: false, error: 'runtime', message: e.message };
  }
}

function readHash() {
  const h = new URLSearchParams(location.hash.slice(1));
  return {
    id: h.get('id') || '',
    authuser: Number(h.get('authuser')) || 0,
    resourcekey: h.get('resourcekey') || '',
    name: h.get('name') || '',
  };
}

// ---- loading -----------------------------------------------------------------

async function load(force = false) {
  const p = readHash();
  if (!p.id) return;
  if (!force && state.params && p.id === state.params.id) return;
  if (state.params && state.params.id !== p.id) ask({ type: 'cancel', id: state.params.id });

  const gen = ++state.gen;
  state.params = p;
  clearImage();
  setSpinner('big');
  notice.hidden = true;

  const base = { id: p.id, authuser: p.authuser, resourcekey: p.resourcekey };
  const t0 = performance.now();
  const pr = await ask({ type: 'get', part: 'preview', ...base });
  if (gen !== state.gen) return;
  if (pr.ok) {
    await showFromCache(pr, 'preview', gen);
    if (gen !== state.gen) return;
    console.info(`[cr3v] preview ${pr.width}×${pr.height} in ${Math.round(performance.now() - t0)} ms`);
    setSpinner('small');
  } else if (pr.error === 'auth' || pr.error === 'notcr3') {
    return showError(pr);
  }

  const fr = await ask({ type: 'get', part: 'full', ...base });
  if (gen !== state.gen) return;
  setSpinner(null);
  if (fr.ok) {
    await showFromCache(fr, 'full', gen);
    console.info(`[cr3v] full in ${Math.round(performance.now() - t0)} ms`);
  } else if (!pr.ok) {
    showError(fr.error === 'parse' ? pr : fr);
  } else if (fr.error !== 'aborted') {
    console.warn('[cr3v] full-size failed; keeping preview', fr);
  }
}

async function showFromCache(r, part, gen) {
  let blob;
  try {
    const res = await caches.match(r.key);
    if (!res) throw new Error('not in cache');
    blob = await res.blob();
  } catch (e) {
    console.warn('[cr3v] cache read failed', r.key, e);
    return;
  }
  const url = URL.createObjectURL(blob);
  const probe = new Image();
  probe.src = url;
  try { await probe.decode(); } catch { URL.revokeObjectURL(url); return; }
  if (gen !== state.gen) { URL.revokeObjectURL(url); return; }

  const oldW = state.natW;
  const oldUrl = state.url;
  img.src = url;             // already decoded: swaps without a flash
  state.url = url;
  state.part = part;
  state.natW = probe.naturalWidth;
  state.natH = probe.naturalHeight;
  state.orient = r.orientation || 1;
  if (oldUrl) URL.revokeObjectURL(oldUrl);

  if (state.mode === 'zoom' && oldW) state.s *= oldW / state.natW;  // keep apparent size
  else if (state.mode === 'actual') state.s = 1;
  img.hidden = false;
  layout();

  badge.textContent = `${state.natW}×${state.natH}${part === 'preview' ? ' · preview' : ''}`;
  const base = (state.params.name || state.params.id).replace(/\.cr3$/i, '');
  download.href = url;
  download.download = `${base}.jpg`;
  download.hidden = false;
}

function clearImage() {
  if (state.url) URL.revokeObjectURL(state.url);
  state.url = null;
  state.part = null;
  state.natW = state.natH = 0;
  state.mode = 'fit';
  state.tx = state.ty = 0;
  img.hidden = true;
  img.removeAttribute('src');
  badge.textContent = '';
  download.hidden = true;
  download.removeAttribute('href');
}

function setSpinner(kind) {
  spinner.hidden = !kind;
  spinner.classList.toggle('small', kind === 'small');
}

function showError(r) {
  setSpinner(null);
  if (state.url) return; // a picture is already on screen; keep it
  const titles = {
    auth: 'Couldn’t load — open in Drive first',
    notcr3: 'This file isn’t a CR3 photo',
    parse: 'Couldn’t read this CR3 file',
    network: 'Network error',
  };
  $('notice-title').textContent = titles[r.error] || 'Couldn’t load this photo';
  $('notice-detail').textContent = r.error === 'auth'
    ? 'Drive refused the download. Make sure you’re signed in and that downloads are allowed for this file.'
    : (r.message || r.error || '');
  notice.hidden = false;
  console.warn('[cr3v] load failed', r);
}

// ---- layout, zoom, pan -------------------------------------------------------

function rotated() {
  const [rot] = ORIENT[state.orient] || ORIENT[1];
  const swap = rot === 90 || rot === 270;
  return swap ? [state.natH, state.natW] : [state.natW, state.natH];
}

function fitBox() {
  const i = state.inset;
  const w = Math.max(50, stage.clientWidth - i.left - i.right);
  const h = Math.max(50, stage.clientHeight - i.top - i.bottom);
  // Offset of the box centre from the stage centre.
  return { w, h, dx: (i.left - i.right) / 2, dy: (i.top - i.bottom) / 2 };
}

function fitScale() {
  const [w, h] = rotated();
  if (!w || !h) return 1;
  const b = fitBox();
  return Math.min(b.w / w, b.h / h);
}

function layout() {
  if (!state.natW) return;
  if (state.mode === 'fit') {
    const b = fitBox();
    state.s = fitScale();
    state.tx = b.dx;
    state.ty = b.dy;
  } else {
    clampPan();
  }
  const [rot, fx] = ORIENT[state.orient] || ORIENT[1];
  Object.assign(img.style, {
    width: state.natW + 'px',
    height: state.natH + 'px',
    marginLeft: -state.natW / 2 + 'px',
    marginTop: -state.natH / 2 + 'px',
    transform: `translate(${state.tx}px, ${state.ty}px) rotate(${rot}deg) scale(${state.s * fx}, ${state.s})`,
  });
  stage.classList.toggle('zoomed', state.mode !== 'fit');
}

function clampPan() {
  const [w, h] = rotated();
  const maxX = Math.max(0, (w * state.s - stage.clientWidth) / 2);
  const maxY = Math.max(0, (h * state.s - stage.clientHeight) / 2);
  state.tx = Math.min(maxX, Math.max(-maxX, state.tx));
  state.ty = Math.min(maxY, Math.max(-maxY, state.ty));
}

// Zoom so the image point under (px, py) stays under the cursor.
function zoomAt(px, py, newS, mode) {
  const cx = stage.clientWidth / 2, cy = stage.clientHeight / 2;
  const dx = px - cx - state.tx, dy = py - cy - state.ty;
  const k = newS / state.s;
  state.tx = px - cx - dx * k;
  state.ty = py - cy - dy * k;
  state.s = newS;
  state.mode = mode;
  if (newS <= fitScale() * 1.001) state.mode = 'fit';
  layout();
}

function toggleZoom(px, py) {
  // Fit -> 100% (or 2x fit when the photo is already shown at more than 100%).
  if (state.mode === 'fit') zoomAt(px, py, fitScale() < 1 ? 1 : fitScale() * 2, fitScale() < 1 ? 'actual' : 'zoom');
  else { state.mode = 'fit'; layout(); }
}

stage.addEventListener('wheel', (e) => {
  if (!state.natW) return;
  e.preventDefault();
  const fit = fitScale();
  const s = Math.min(8, Math.max(fit, state.s * Math.exp(-e.deltaY * 0.0015)));
  zoomAt(e.offsetX, e.offsetY, s, 'zoom');
}, { passive: false });

let drag = null;
stage.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || !state.natW) return;
  drag = { x: e.clientX, y: e.clientY, tx: state.tx, ty: state.ty, moved: false };
  stage.setPointerCapture(e.pointerId);
});
stage.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
  if (!drag.moved && Math.hypot(dx, dy) < 4) return;
  drag.moved = true;
  if (state.mode === 'fit') return;
  stage.classList.add('dragging');
  state.tx = drag.tx + dx;
  state.ty = drag.ty + dy;
  layout();
});
stage.addEventListener('pointerup', (e) => {
  if (!drag) return;
  const wasClick = !drag.moved;
  drag = null;
  stage.classList.remove('dragging');
  if (wasClick && state.natW) toggleZoom(e.offsetX, e.offsetY);
});
stage.addEventListener('pointercancel', () => { drag = null; stage.classList.remove('dragging'); });

$('zoom-fit').addEventListener('click', () => { state.mode = 'fit'; layout(); });
$('zoom-100').addEventListener('click', () => zoomAt(stage.clientWidth / 2, stage.clientHeight / 2, 1, 'actual'));
$('retry').addEventListener('click', () => load(true));

new ResizeObserver(() => layout()).observe(stage);

// ---- keys ----------------------------------------------------------------------

window.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Escape') {
    e.preventDefault();
    toParent({ type: 'key', key: e.key });
  } else if (e.key === '0') {
    state.mode = 'fit'; layout();
  } else if (e.key === '1') {
    zoomAt(stage.clientWidth / 2, stage.clientHeight / 2, 1, 'actual');
  } else if (e.key === '+' || e.key === '=' || e.key === '-') {
    const f = e.key === '-' ? 1 / 1.25 : 1.25;
    zoomAt(stage.clientWidth / 2, stage.clientHeight / 2, Math.min(8, Math.max(fitScale(), state.s * f)), 'zoom');
  }
});

// ---- start ---------------------------------------------------------------------

window.addEventListener('message', (e) => {
  const d = e.data;
  if (e.source !== parent || !d || d.cr3v !== true || d.type !== 'insets') return;
  state.inset = { top: +d.top || 0, right: +d.right || 0, bottom: +d.bottom || 0, left: +d.left || 0 };
  const rootStyle = document.documentElement.style;
  rootStyle.setProperty('--inset-bottom', state.inset.bottom + 'px');
  rootStyle.setProperty('--box-dy', (state.inset.top - state.inset.bottom) / 2 + 'px');
  layout();
});

window.addEventListener('hashchange', () => load());
window.addEventListener('pagehide', () => { if (state.params) ask({ type: 'cancel', id: state.params.id }); });
toParent({ type: 'ready' });
load();
