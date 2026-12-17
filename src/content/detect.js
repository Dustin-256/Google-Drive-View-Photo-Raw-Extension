// Viewer detection and file-ID lookup. Uses only CR3V.sel for DOM access.
(() => {
  const sel = CR3V.sel;

  // The last clicked item is shared through an attribute on the top page,
  // because clicks happen there but the viewer runs in Drive's iframe.
  const CLICK_ATTR = 'data-cr3v-last-click';
  function lastClick() {
    try { return JSON.parse(sel.topDoc().documentElement.getAttribute(CLICK_ATTR) || 'null'); } catch { return null; }
  }
  let prevId = null;      // last ID we showed (for duplicate-name tie-break)
  const nameToIds = new Map(); // cumulative: name -> [ids] (Drive's list is virtualized)

  // ---- click tracking ------------------------------------------------------
  function record(e) {
    const item = sel.closestItem(e.target);
    if (!item) return;
    const id = sel.itemId(item);
    const name = sel.itemName(item);
    document.documentElement.setAttribute(CLICK_ATTR, JSON.stringify({ id, name, t: Date.now() }));
    if (name) remember(name, id);
  }
  if (sel.isTop()) {
    document.addEventListener('click', record, true);
    document.addEventListener('dblclick', record, true);
    document.addEventListener('keydown', (e) => { if (e.key === 'Enter') record(e); }, true);
  }

  function remember(name, id) {
    const key = name.trim().toLowerCase();
    const ids = nameToIds.get(key) || [];
    if (!ids.includes(id)) ids.push(id);
    nameToIds.set(key, ids);
  }

  // ---- list scanning -------------------------------------------------------
  /** CR3 items currently in the DOM, in list order: [{ id, name }]. */
  function cr3List() {
    const seen = new Set();
    const out = [];
    for (const el of sel.fileItems()) {
      const id = sel.itemId(el);
      if (seen.has(id)) continue;
      const name = sel.itemName(el);
      if (!name) continue;
      seen.add(id);
      remember(name, id);
      if (sel.isCr3Name(name)) out.push({ id, name });
    }
    return out;
  }

  // ---- viewer detection ----------------------------------------------------
  /**
   * Returns { root, panel, msg, name } when Drive's viewer is showing a CR3
   * with "No preview available", else null.
   */
  function findViewer() {
    for (const msg of sel.noPreviewMessages()) {
      let child = msg;
      let node = msg.parentElement;
      while (node && node !== document.documentElement) {
        const title = sel.titleIn(node);
        if (title) {
          if (!sel.isCr3Name(title.name)) break;
          return { root: node, panel: narrowPanel(child, msg), msg, name: title.name };
        }
        child = node;
        node = node.parentElement;
      }
    }
    return null;
  }

  // The panel must not contain Drive's prev/next arrows, or hiding it would hide them.
  function narrowPanel(panel, msg) {
    const hasNav = (el) => [...el.querySelectorAll('[aria-label]')].some(b => sel.isNavControl(b));
    while (panel !== msg && hasNav(panel)) {
      const next = [...panel.children].find(c => c.contains(msg));
      if (!next) break;
      panel = next;
    }
    return panel;
  }

  // ---- file ID ---------------------------------------------------------------
  function resolveId(name, root) {
    // 1. URL, or a link to the file inside the viewer
    const fromUrl = sel.fileIdFromUrl() || (root && sel.fileIdFromViewer(root));
    if (fromUrl) return fromUrl;

    const key = name.trim().toLowerCase();

    // 2. The item the user just opened.
    const click = lastClick();
    if (click && click.name && click.name.trim().toLowerCase() === key) {
      return click.id;
    }

    // 3. Name lookup in the list (Drive's arrows change the file without a click).
    const list = cr3List();
    const matches = list.filter(x => x.name.trim().toLowerCase() === key);
    if (matches.length === 1) return matches[0].id;
    if (matches.length > 1) {
      const i = list.findIndex(x => x.id === prevId);
      if (i >= 0) {
        for (const j of [i + 1, i - 1]) {
          if (list[j] && list[j].name.trim().toLowerCase() === key) return list[j].id;
        }
      }
      return matches[0].id;
    }
    const known = nameToIds.get(key);
    return known && known.length ? known[0] : null;
  }

  /** IDs to prefetch: next two and previous one, in list order. */
  function neighbours(id) {
    const list = cr3List();
    const i = list.findIndex(x => x.id === id);
    if (i < 0) return [];
    return [list[i + 1], list[i + 2], list[i - 1]].filter(Boolean).map(x => x.id);
  }

  CR3V.detect = {
    findViewer,
    resolveId,
    neighbours,
    cr3List,
    setCurrent(id) { prevId = id; },
  };
})();
