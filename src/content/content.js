// Wires selectors + detect + inject together. Never touches image bytes.
(() => {
  const { sel, detect, inject } = CR3V;
  const MIN_INTERVAL_MS = 100;
  const TILE_INTERVAL_MS = 600;

  let current = null;          // { panel, id }
  const failedPanels = new WeakSet();
  let scheduled = false;
  let lastRun = 0;
  let lastTiles = 0;

  function ctx() {
    return { authuser: sel.authuser(), resourcekey: sel.resourceKey() };
  }

  function tick() {
    scheduled = false;
    lastRun = performance.now();
    try {
      check();
      if (sel.isTop() && !current && lastRun - lastTiles > TILE_INTERVAL_MS) {
        lastTiles = lastRun;
        inject.scanTiles({ authuser: sel.authuser() });
      }
    } catch (e) {
      console.warn('[cr3v] content check failed', e);
      teardown();
    }
  }

  function check() {
    const v = detect.findViewer();
    if (!v || failedPanels.has(v.panel)) return teardown();

    const id = detect.resolveId(v.name, v.root);
    if (!id) {
      console.info('[cr3v] no file ID for', v.name);
      return teardown();
    }
    const params = { id, name: v.name, ...ctx() };

    if (!current || current.panel !== v.panel || !inject.current) {
      teardown();
      inject.show(v.panel, params, (panel) => { failedPanels.add(panel); current = null; });
      current = { panel: v.panel, id };
      changed(id, params);
    } else if (current.id !== id) {
      inject.update(params);
      current.id = id;
      changed(id, params);
    } else {
      inject.sync();
    }
  }

  function changed(id, params) {
    detect.setCurrent(id);
    const ids = detect.neighbours(id);
    if (ids.length) {
      chrome.runtime.sendMessage({ type: 'prefetch', ids, authuser: params.authuser }).catch(() => {});
    }
  }

  function teardown() {
    if (current || inject.current) inject.hide();
    current = null;
  }

  function schedule() {
    if (scheduled) return;
    scheduled = true;
    const wait = Math.max(0, MIN_INTERVAL_MS - (performance.now() - lastRun));
    setTimeout(() => requestAnimationFrame(tick), wait);
  }

  // Lets a page-console check see us (top page, and Drive's viewer iframe).
  document.documentElement.setAttribute('data-cr3v', sel.isTop() ? 'loaded' : 'loaded-frame');

  new MutationObserver(schedule).observe(document.body, {
    childList: true, subtree: true, characterData: true,
  });
  window.addEventListener('resize', schedule);
  window.addEventListener('popstate', schedule);
  schedule();
})();
