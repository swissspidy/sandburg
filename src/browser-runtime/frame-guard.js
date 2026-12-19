/**
 * Keeps an app frame under its path. The app sees itself at / (sw.js rewrites its address), so when
 * the app reloads itself (a dev server's full reload), the browser loads / instead: outside the
 * path the service worker answers, and not cross-origin isolated, so it fails. When the frame
 * loads a document no service worker controls, or one it cannot read, this loads the app's last
 * address again under its path.
 *
 * Returns a function that reports the app's address (/path?query) whenever the frame changes it.
 */
export function guardAppFrame(frame, prefix, onAddress = () => {}) {
  const base = prefix.replace(/\/+$/, '');
  let last = '/';
  let restored = -Infinity;
  const hooked = new WeakSet();
  const remember = (win) => {
    const p = win.location.pathname;
    // sw.js's shim has already given an app page its own address: an app route under the prefix
    // (/app/settings, loaded at /app/app/settings) is the app's, not the transport's. A document the
    // shim did not run in (an image, a JSON file) still has the transport's address.
    const own = win[Symbol.for('sandburg.appAddress')] === true;
    const path = !own && base && (p === base || p.startsWith(base + '/')) ? p.slice(base.length) || '/' : p;
    last = path + win.location.search + win.location.hash;
    onAddress(last);
  };
  const attach = (win) => {
    remember(win);
    // A new document has its own History object and listeners.
    if (!win.document || hooked.has(win.document)) return;
    hooked.add(win.document);
    // Client-side navigations change the address without a load.
    for (const method of ['pushState', 'replaceState']) {
      const original = win.history[method].bind(win.history);
      win.history[method] = (...args) => {
        original(...args);
        remember(win);
      };
    }
    win.addEventListener('popstate', () => remember(win));
  };
  const check = (initial) => {
    try {
      const win = frame.contentWindow;
      if (!win || win.location.href === 'about:blank') return;
      if (win.navigator.serviceWorker?.controller) {
        attach(win);
        return;
      }
    } catch {
      // an error page (cross-origin): the load failed
    }
    if (initial) return;
    // Not twice in a row: an app that really cannot load stays as it is.
    if (performance.now() - restored < 2000) return;
    restored = performance.now();
    frame.src = base + last;
  };
  frame.addEventListener('load', () => check(false));
  check(true);
}
