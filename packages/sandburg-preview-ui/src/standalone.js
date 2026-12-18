// Full-viewport standalone tab host for an active Sandburg preview.

(() => {
  function readPreviewTitle() {
    try {
      const cfg =
        window.__SANDBURG_PREVIEW_CONFIG__ ||
        (window.opener && !window.opener.closed
          ? window.opener.__SANDBURG_PREVIEW_CONFIG__
          : null);
      if (cfg && typeof cfg.title === 'string' && cfg.title.trim()) {
        return cfg.title.trim();
      }
      if (cfg && typeof cfg.brand === 'string' && cfg.brand.trim()) {
        return `${cfg.brand.trim()} Preview`;
      }
    } catch {
      // Ignore cross-origin opener access errors.
    }
    return 'Sandburg Preview';
  }

  function resolveRoute(raw) {
    if (!raw || typeof raw !== 'string') return '/';
    const trimmed = raw.trim();
    if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return '/';
    let parsed;
    try {
      parsed = new URL(trimmed, window.location.origin);
    } catch {
      return '/';
    }
    if (parsed.origin !== window.location.origin) return '/';
    // The route is the app's own (app.mjs sends the address the app sees), so an app route that
    // starts with /app, such as /app/settings, is kept: the frame loads it under the /app prefix.
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  }

  // Forward Sandburg's ws-shim.js connections back to the host tab's active runtime.
  window.__sandburgWs = (url, protocols, channel) => {
    try {
      const openerConnect =
        window.opener && !window.opener.closed ? window.opener.__sandburgWs : null;
      return typeof openerConnect === 'function' ? openerConnect(url, protocols, channel) : false;
    } catch {
      return false;
    }
  };

  const iframe = document.getElementById('app');
  if (!iframe) return;

  const previewTitle = readPreviewTitle();
  document.title = previewTitle;

  const params = new URLSearchParams(window.location.search);
  const route = resolveRoute(params.get('route'));
  iframe.src = `/app${route}`;

  iframe.addEventListener('load', () => {
    try {
      const innerTitle = iframe.contentDocument?.title?.trim();
      document.title = innerTitle ? `${innerTitle} · ${previewTitle}` : previewTitle;
    } catch {
      document.title = previewTitle;
    }
  });
})();
