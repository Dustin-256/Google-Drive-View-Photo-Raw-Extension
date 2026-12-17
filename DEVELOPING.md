# Developing

Plain JavaScript, no build step. The folder you load in Chrome is the repo.

| File | Role |
|---|---|
| `src/background.js` | Service worker: message router, 2-request priority queue, prefetch, thumbs |
| `src/fetcher.js` | Range requests to `drive.usercontent.google.com` with cookies; 200 → stream-and-abort; HTML/403 → `auth` error |
| `src/cr3.js` | CR3 parser, pure functions (also run by Node tests) |
| `src/cache.js` | Cache Storage (`https://cr3v.invalid/<id>/…`) + LRU index in `chrome.storage.local`, 1 GB cap |
| `src/content/selectors.js` | **Every Drive DOM hook.** URL, role/aria, `data-id`, visible text only — never classes |
| `src/content/detect.js` | Viewer detection, file-ID lookup (URL → click → name map), neighbours |
| `src/content/inject.js` | Iframe overlay, key forwarding, grid thumbnails |
| `src/content/content.js` | Wiring: MutationObserver → check → show/update/hide |
| `viewer/` | Iframe page: preview then full, zoom/pan, Download JPEG |

## Tests

```
npm test            # node --test test/*.test.mjs
```

- `test/cr3.test.mjs` — parser against synthetic CR3s (`test/make-fixture.mjs`) and any real `*.cr3` in `test/fixtures/` (gitignored).
- `test/sw-smoke.test.mjs` — the service worker end to end with mocked `chrome`, `caches` and a Range-aware `fetch`.
- `node test/extract.mjs <file.cr3> [outdir]` — writes thumb/preview/full JPEGs and prints whether each carries EXIF (the open orientation question from M1).

## M0 spike — confirm against live Drive

1. **Range + cookies.** `chrome://extensions` → this extension → *Inspect views: service worker*, then:
   ```js
   const b = await cr3v.fetchRange('<FILE_ID>', { authuser: 0, start: 0, end: 524287 }); b.length
   await cr3v.getPreview('<FILE_ID>', { authuser: 0 })
   ```
   The service worker console logs `server ignored Range` if Drive answers 200 instead of 206.
2. **Viewer hooks.** Open a CR3 in Drive, then in the page console (context: *CR3 Viewer for Drive*):
   ```js
   CR3V.sel.noPreviewMessages()      // the "No preview available" element
   CR3V.detect.findViewer()          // { root, panel, msg, name }
   CR3V.detect.cr3List()             // [{ id, name }] from [data-id] items
   ```
   If any of these come back empty, fix `selectors.js` only.
3. **CSP.** If the iframe never loads, the console says `viewer iframe did not load (CSP?)` and Drive's own panel comes back.

Debug helpers in the service worker console: `cr3v.stats()`, `cr3v.clear()`.

## Hand-off

Zip the folder without `test/fixtures`, or share the repo. Updates: bump `version` in `manifest.json`, replace the folder, click reload on the extension card, refresh Drive. Leave downloads allowed for viewers on the shared folder.
