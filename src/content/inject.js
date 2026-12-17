// The iframe overlay on Drive's viewer, key forwarding, grid thumbnails.
(() => {
  const sel = CR3V.sel;
  const VIEWER_URL = chrome.runtime.getURL('viewer/viewer.html');
  const READY_TIMEOUT_MS = 4000;

  let ov = null; // { panel, iframe, ro, prevVisibility, readyTimer, onFail }

  function hashOf(p) {
    const h = new URLSearchParams();
    h.set('id', p.id);
    h.set('authuser', String(p.authuser || 0));
    if (p.resourcekey) h.set('resourcekey', p.resourcekey);
    if (p.name) h.set('name', p.name);
    return '#' + h.toString();
  }

  // ---- overlay -------------------------------------------------------------
  function show(panel, params, onFail) {
    if (ov && ov.panel === panel) return update(params);
    hide();

    const iframe = document.createElement('iframe');
    iframe.setAttribute('data-cr3v-ui', '');
    iframe.setAttribute('title', params.name || 'CR3 photo');
    iframe.src = VIEWER_URL + hashOf(params);
    Object.assign(iframe.style, {
      position: 'absolute', top: '0px', left: '0px', width: '0px', height: '0px',
      border: '0', margin: '0', padding: '0', display: 'block',
      visibility: 'visible', background: 'transparent', zIndex: '1', colorScheme: 'normal',
    });

    const prevVisibility = panel.style.visibility;
    panel.style.visibility = 'hidden';   // keep Drive's own state intact
    panel.setAttribute('data-cr3v-hidden', '');
    panel.appendChild(iframe);

    const ro = new ResizeObserver(sync);
    ro.observe(panel);
    const readyTimer = setTimeout(() => {
      console.warn('[cr3v] viewer iframe did not load (CSP?); falling back to Drive panel');
      const cb = ov?.onFail;
      hide();
      cb?.(panel);
    }, READY_TIMEOUT_MS);

    ov = { panel, iframe, ro, prevVisibility, readyTimer, onFail, id: params.id };
    sync();
  }

  function update(params) {
    if (!ov) return;
    ov.iframe.src = VIEWER_URL + hashOf(params); // hash-only change: no reload
    ov.iframe.setAttribute('title', params.name || 'CR3 photo');
    ov.id = params.id;
    sync();
  }

  // Keep the iframe exactly over the panel, whatever its containing block is.
  function sync() {
    if (!ov) return;
    const { panel, iframe } = ov;
    if (!panel.isConnected) return hide();
    const pr = panel.getBoundingClientRect();
    iframe.style.width = pr.width + 'px';
    iframe.style.height = pr.height + 'px';
    const ir = iframe.getBoundingClientRect();
    const dx = pr.left - ir.left, dy = pr.top - ir.top;
    if (Math.abs(dx) > 0.5) iframe.style.left = (parseFloat(iframe.style.left) || 0) + dx + 'px';
    if (Math.abs(dy) > 0.5) iframe.style.top = (parseFloat(iframe.style.top) || 0) + dy + 'px';
    sendInsets(pr);
  }

  // Tell the viewer where Drive's own viewer would place the photo.
  function sendInsets(pr = ov.panel.getBoundingClientRect(), force = false) {
    const box = sel.photoBox();
    const inset = {
      top: Math.max(0, Math.round(box.top - pr.top)),
      left: Math.max(0, Math.round(box.left - pr.left)),
      right: Math.max(0, Math.round(pr.right - box.right)),
      bottom: Math.max(0, Math.round(pr.bottom - box.bottom)),
    };
    const key = JSON.stringify(inset);
    if (!force && key === ov.insetKey) return;
    ov.insetKey = key;
    ov.iframe.contentWindow?.postMessage({ cr3v: true, type: 'insets', ...inset }, new URL(VIEWER_URL).origin);
  }

  function hide() {
    if (!ov) return;
    clearTimeout(ov.readyTimer);
    ov.ro.disconnect();
    ov.iframe.remove();
    ov.panel.style.visibility = ov.prevVisibility;
    ov.panel.removeAttribute('data-cr3v-hidden');
    ov = null;
  }

  // ---- messages from the viewer iframe ---------------------------------------
  window.addEventListener('message', (e) => {
    if (!ov || e.source !== ov.iframe.contentWindow) return;
    const d = e.data;
    if (!d || d.cr3v !== true) return;
    if (d.type === 'ready') { clearTimeout(ov.readyTimer); sendInsets(undefined, true); }
    else if (d.type === 'key') forwardKey(d.key);
  });

  // Keys pressed inside the iframe go back to Drive so arrows and Esc still work.
  function forwardKey(key) {
    const which = key === 'ArrowRight' ? 'next' : key === 'ArrowLeft' ? 'prev' : key === 'Escape' ? 'close' : null;
    if (!which) return;
    const root = ov?.panel.closest('[role="dialog"]') || null;
    const btn = sel.viewerButton(root, which) || sel.viewerButton(null, which);
    // Give focus back to the page so the next key press reaches Drive directly.
    ov?.iframe.blur();
    if (btn) {
      for (const type of ['mousedown', 'mouseup']) {
        btn.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
      }
      btn.click();
      return;
    }
    const keyCode = { ArrowRight: 39, ArrowLeft: 37, Escape: 27 }[key];
    const target = document.activeElement && document.activeElement !== ov?.iframe ? document.activeElement : document.body;
    for (const type of ['keydown', 'keyup']) {
      target.dispatchEvent(new KeyboardEvent(type, { key, code: key, keyCode, which: keyCode, bubbles: true, cancelable: true }));
    }
  }

  // ---- grid thumbnails (v1.1) --------------------------------------------------
  const thumbs = new Map();       // id -> { dataUrl, orientation } | 'pending' | 'none'
  const observed = new WeakMap(); // element -> id it was observed for
  let thumbCtx = { authuser: 0 };

  const io = new IntersectionObserver((entries) => {
    for (const e of entries) if (e.isIntersecting) requestThumb(e.target);
  }, { rootMargin: '200px' });

  function scanTiles(ctx) {
    thumbCtx = ctx;
    for (const el of sel.fileItems()) {
      const id = sel.itemId(el);
      const stale = el.querySelector(':scope [data-cr3v-thumb]');
      if (stale && stale.getAttribute('data-cr3v-thumb') !== id) stale.remove();
      if (observed.get(el) === id) {
        const t = thumbs.get(id);
        if (t && typeof t === 'object' && !el.querySelector('[data-cr3v-thumb]')) place(el, id, t);
        continue;
      }
      const name = sel.itemName(el);
      if (!sel.isCr3Name(name)) continue;
      observed.set(el, id);
      io.observe(el);
    }
  }

  function requestThumb(el) {
    const id = sel.itemId(el);
    const t = thumbs.get(id);
    if (t === 'pending' || t === 'none') return;
    if (t) return place(el, id, t);
    if (!sel.tileIconArea(el)) return; // list view rows: icon too small, skip
    thumbs.set(id, 'pending');
    chrome.runtime.sendMessage({ type: 'thumb', id, ...thumbCtx }).then((r) => {
      if (!r || !r.ok) { thumbs.set(id, 'none'); return; }
      const v = { dataUrl: r.dataUrl, orientation: r.orientation || 1 };
      thumbs.set(id, v);
      if (sel.itemId(el) === id) place(el, id, v);
    }).catch(() => thumbs.set(id, 'none'));
  }

  function place(el, id, t) {
    const area = sel.tileIconArea(el);
    if (!area || !(area instanceof HTMLElement)) return;
    if (area.querySelector(`[data-cr3v-thumb="${CSS.escape(id)}"]`)) return;
    if (getComputedStyle(area).position === 'static') area.style.position = 'relative';
    const img = document.createElement('img');
    img.setAttribute('data-cr3v-ui', '');
    img.setAttribute('data-cr3v-thumb', id);
    img.alt = '';
    img.src = t.dataUrl;
    const r = area.getBoundingClientRect();
    const rot = { 3: 180, 6: 90, 8: 270 }[t.orientation] || 0;
    const swap = rot === 90 || rot === 270;
    Object.assign(img.style, {
      position: 'absolute', left: '50%', top: '50%',
      width: (swap ? r.height : r.width) + 'px', height: (swap ? r.width : r.height) + 'px',
      transform: `translate(-50%, -50%) rotate(${rot}deg)`,
      objectFit: 'cover', imageOrientation: 'none', zIndex: '1', pointerEvents: 'none',
      background: '#f1f3f4',
    });
    area.appendChild(img);
  }

  CR3V.inject = {
    show, update, hide, sync, scanTiles,
    get current() { return ov; },
  };
})();
