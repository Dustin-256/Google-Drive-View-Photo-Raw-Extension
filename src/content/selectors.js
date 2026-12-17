// Every hook into Drive's page lives here. Drive's class names are minified
// and change without notice, so this file uses ONLY: the URL, role and
// aria-* attributes, data-id, and visible text. When Drive changes its page,
// this is the one file to fix.
(() => {
  const CR3 = /\.cr3$/i;

  // Text Drive shows for files it can't preview. Add translations as needed.
  const NO_PREVIEW_TEXTS = [
    'No preview available',
    "Couldn't preview file",
    'Vista previa no disponible',
    'Aperçu non disponible',
    'Keine Vorschau verfügbar',
  ];

  // Accessible names of Drive's viewer controls (used for key forwarding).
  const NEXT_LABEL = /^(next|next file|siguiente|suivant|weiter)\b/i;
  const PREV_LABEL = /^(previous|previous file|prev|anterior|précédent|zurück)\b/i;
  const CLOSE_LABEL = /^(close|back|cerrar|fermer|schließen)\b/i;

  // Drive file IDs: long base64url-ish strings.
  const FILE_ID = /^[\w-]{20,}$/;

  const isVisible = (el) => {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 &&
      r.top < innerHeight && r.left < innerWidth;
  };

  function xpathTextNodes(expr, root = document.body) {
    const out = [];
    const res = document.evaluate(expr, root, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
    for (let i = 0; i < res.snapshotLength; i++) out.push(res.snapshotItem(i));
    return out;
  }

  // Drive's preview lives in a same-origin iframe (/viewer/main). The file
  // list, URL and account live in the top page.
  function topWin() {
    try { void window.top.document; return window.top; } catch { return window; }
  }

  const xpathLiteral = (s) => (s.includes("'") ? `"${s}"` : `'${s}'`);

  const sel = {
    CR3,
    isCr3Name: (name) => !!name && CR3.test(name.trim()),

    // ---- URL ---------------------------------------------------------------
    isTop: () => window === window.top,
    topDoc: () => topWin().document,

    fileIdFromUrl() {
      for (const loc of [location, topWin().location]) {
        const m = /\/file\/d\/([\w-]{10,})/.exec(loc.pathname);
        if (m) return m[1];
        const q = new URLSearchParams(loc.search).get('id');
        if (q && FILE_ID.test(q)) return q;
      }
      return null;
    },
    /** A link to the file inside the viewer (e.g. "Open in new window"). */
    fileIdFromViewer(root) {
      for (const a of root.querySelectorAll('a[href*="/file/d/"], a[href*="id="]')) {
        const m = /\/file\/d\/([\w-]{20,})|[?&]id=([\w-]{20,})/.exec(a.getAttribute('href'));
        if (m) return m[1] || m[2];
      }
      return null;
    },
    authuser(loc = topWin().location) {
      const m = /\/u\/(\d+)\//.exec(loc.pathname);
      if (m) return Number(m[1]);
      const q = new URLSearchParams(loc.search).get('authuser');
      return q && /^\d+$/.test(q) ? Number(q) : 0;
    },
    resourceKey(loc = topWin().location) {
      return new URLSearchParams(loc.search).get('resourcekey') || '';
    },

    // ---- viewer ------------------------------------------------------------
    /** Visible "No preview available" message elements (incl. ones we hid). */
    noPreviewMessages() {
      const conds = NO_PREVIEW_TEXTS.map(t => `contains(., ${xpathLiteral(t)})`).join(' or ');
      return xpathTextNodes(`.//text()[${conds}]`)
        .map(t => t.parentElement)
        .filter(el => el && !el.closest('[data-cr3v-ui]') && isVisible(el));
    },

    /**
     * The viewer's title within `root`: a visible filename-like text node in
     * the top bar, outside the file list. Returns { el, name } or null.
     */
    titleIn(root) {
      const nodes = xpathTextNodes(".//text()[contains(., '.')]", root);
      for (const t of nodes) {
        const text = t.nodeValue.trim();
        if (!/^[^\n]{1,250}\.[a-z0-9]{2,5}$/i.test(text)) continue;
        const el = t.parentElement;
        if (!el || el.closest('[data-id], [data-cr3v-ui]') || !isVisible(el)) continue;
        if (el.getBoundingClientRect().top > 140) continue; // titles sit in the top bar
        return { el, name: text };
      }
      return null;
    },

    /**
     * The box (viewport px) Drive's own image viewer fits photos into: below
     * the toolbar, between the arrows, with a bottom margin. Measured from
     * the viewer's visible controls; falls back to Drive's usual spacing.
     */
    photoBox() {
      const GAP = 18, SIDE = 112, BOTTOM = 72;
      let top = 141, left = SIDE, right = innerWidth - SIDE;
      let barBottom = 0;
      for (const b of document.querySelectorAll('[role="button"], button, [aria-label]')) {
        if (b.closest('[data-cr3v-ui], [data-cr3v-hidden]')) continue;
        const r = b.getBoundingClientRect();
        if (!r.width || !r.height || r.height > 80) continue;
        if (r.top < 150 && r.bottom < 150) barBottom = Math.max(barBottom, r.bottom);
        const midY = (r.top + r.bottom) / 2;
        if (Math.abs(midY - innerHeight / 2) < 60) {           // the side arrows
          if (r.right < innerWidth * 0.2) left = Math.max(left, r.right + 37);
          if (r.left > innerWidth * 0.8) right = Math.min(right, r.left - 37);
        }
      }
      if (barBottom) top = Math.max(barBottom + GAP, 0);
      return { top, left, right, bottom: innerHeight - BOTTOM };
    },

    /** Viewer buttons, matched by accessible name only. */
    viewerButton(root, which) {
      const re = which === 'next' ? NEXT_LABEL : which === 'prev' ? PREV_LABEL : CLOSE_LABEL;
      const scope = root || document;
      for (const b of scope.querySelectorAll('[role="button"][aria-label], button[aria-label], [role="button"][data-tooltip]')) {
        const label = b.getAttribute('aria-label') || b.getAttribute('data-tooltip') || '';
        if (re.test(label.trim()) && isVisible(b) && !b.closest('[data-id]')) return b;
      }
      return null;
    },
    isNavControl(el) {
      const label = (el.getAttribute('aria-label') || '').trim();
      return NEXT_LABEL.test(label) || PREV_LABEL.test(label);
    },

    // ---- file list -----------------------------------------------------------
    /** All file items (rows/tiles) in document order. */
    fileItems() {
      return [...topWin().document.querySelectorAll('[data-id]')].filter(el => FILE_ID.test(el.getAttribute('data-id')));
    },
    itemId: (el) => el.getAttribute('data-id'),
    closestItem: (node) => (node instanceof Element ? node.closest('[data-id]') : null),

    /** The visible filename of a file item, or null. */
    itemName(el) {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let t = walker.nextNode(); t; t = walker.nextNode()) {
        const s = t.nodeValue.trim();
        if (s && /\.[a-z0-9]{2,5}$/i.test(s) && s.length < 260) return s;
      }
      for (const a of ['aria-label', 'data-tooltip', 'title']) {
        const v = el.getAttribute(a);
        const m = v && /([^\n]{1,250}?\.cr3)(?![\w])/i.exec(v);
        if (m) return m[1].trim();
      }
      return null;
    },

    /** Large icon area inside a grid tile, where a thumbnail can sit. */
    tileIconArea(el) {
      let best = null, bestArea = 0;
      for (const c of el.querySelectorAll('img, svg, [role="img"]')) {
        const r = c.getBoundingClientRect();
        const area = r.width * r.height;
        if (area > bestArea) { best = c; bestArea = area; }
      }
      if (!best) return null;
      // Climb to the box that frames the icon (the tile's preview area).
      let box = best;
      while (box.parentElement && box.parentElement !== el) {
        const pr = box.parentElement.getBoundingClientRect();
        const er = el.getBoundingClientRect();
        if (pr.height > er.height * 0.85) break;
        box = box.parentElement;
      }
      const r = box.getBoundingClientRect();
      return r.width >= 80 && r.height >= 60 ? box : null;
    },

    isVisible,
  };

  (globalThis.CR3V ||= {}).sel = sel;
})();
