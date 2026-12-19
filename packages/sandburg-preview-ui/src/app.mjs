// Configurable client controller for the Sandburg browser preview shell (`@swissspidy/sandburg-preview-ui`).
// The build bundles it with the inspector and the code explorer, so the shell needs no import map.

import { createVisualInspectorController, normalizeInspectorFindings } from '@swissspidy/sandburg-inspector';
import { createCodeExplorer } from '@swissspidy/sandburg-code-explorer';
import {
  isUnderAppPath,
  PREVIEW_APP_PATH,
  previewPassPrefixes,
  resolvePreviewConfig,
} from './index.ts';

const rawConfig = globalThis.__SANDBURG_PREVIEW_CONFIG__ ?? null;
// The directory the shell itself is served from (where app.mjs, index.html and standalone.html live).
const SHELL_DIR = new URL('./', import.meta.url).pathname;
// An invalid config (a base under /app) is reported by init(); the defaults keep the page working.
let configError = null;
let config;
try {
  config = resolvePreviewConfig(rawConfig);
} catch (err) {
  configError = err instanceof Error ? err.message : String(err);
  config = resolvePreviewConfig(null);
}
if (!configError && isUnderAppPath(SHELL_DIR)) {
  configError = `The preview shell is served from ${SHELL_DIR}, under ${PREVIEW_APP_PATH}, which the service worker gives to the app.`;
}

const APP_PREFIX = PREVIEW_APP_PATH;
const SANDBURG_BASE = `${config.runtimeBase}/`;
const STANDALONE_PATH = `${SHELL_DIR}standalone.html`;

function buildPassPrefixes() {
  return Array.from(new Set(previewPassPrefixes(config, SHELL_DIR)));
}

const SANDBURG_OPTIONS = {
  base: SANDBURG_BASE,
  scope: '/',
  app: APP_PREFIX,
  pass: buildPassPrefixes(),
};
const MAX_LOGS = 500;
// App output is untrusted: each console entry keeps at most this many characters.
const MAX_LOG_TEXT = 8000;
const WARNING_LINE_RE = /^(?:▲\s*)?(?:\[WARNING\]|WARN(?:ING)?:)/i;
const ERROR_LINE_RE =
  /\b(?:error|Error|ERR_[A-Z0-9_]+|failed|Failed|Cannot find|Could not|Uncaught|SyntaxError|TypeError|ReferenceError)\b/;

const brandMark = document.getElementById('brand-mark');
const targetSelect = document.getElementById('target-select');
const targetLabel = document.getElementById('target-label');
const routeForm = document.getElementById('route-form');
const routeInput = document.getElementById('route-input');
const reloadBtn = document.getElementById('reload-btn');
const restartBtn = document.getElementById('restart-btn');
const openTabBtn = document.getElementById('open-tab-btn');
const credentialsBtn = document.getElementById('credentials-btn');
const credentialsPopover = document.getElementById('credentials-popover');
const credUsername = document.getElementById('cred-username');
const credPassword = document.getElementById('cred-password');
const consoleBtn = document.getElementById('console-btn');
const errorBadge = document.getElementById('error-badge');
const inspectorBtn = document.getElementById('inspector-btn');
const inspectorBadge = document.getElementById('inspector-badge');
const workspaceSplit = document.getElementById('workspace-split');
const codeExplorerEl = document.getElementById('code-explorer');
const codeBadge = document.getElementById('code-badge');
const viewButtons = Array.from(document.querySelectorAll('.view-seg[data-view-mode]'));
const statusPill = document.getElementById('status-pill');
const liveStatus = document.getElementById('live-status');
const frameEl = document.getElementById('app');
const bootOverlay = document.getElementById('boot-overlay');
const bootSpinner = document.getElementById('boot-spinner');
const bootTitle = document.getElementById('boot-title');
const bootDetail = document.getElementById('boot-detail');
const consoleDrawer = document.getElementById('console-drawer');
const consoleLog = document.getElementById('console-log');
const errorsOnlyBtn = document.getElementById('errors-only-btn');
const clearConsoleBtn = document.getElementById('clear-console-btn');
const closeConsoleBtn = document.getElementById('close-console-btn');

if (brandMark) brandMark.textContent = config.brand;
document.title = config.title;
if (!config.features.findings && inspectorBtn) {
  inspectorBtn.hidden = true;
}

let sandburgRuntime = null;
let sandburgHost = null;
let sandburgLoadPromise = null;
let hostOpChain = Promise.resolve();
let activeRunController = null;
let appBasePath = APP_PREFIX;
let frameGuarded = false;
let targets = [];
let activeTargetId = null;
let currentRoute = '/';
let errorsOnly = false;
let errorCount = 0;
let inStderrWarningBlock = false;
let logEntries = [];
let activeFindingsController = null;
let viewMode = 'preview';

function setViewMode(next) {
  if (!['preview', 'split', 'code'].includes(next)) return;
  viewMode = next;
  if (workspaceSplit) workspaceSplit.dataset.view = next;
  if (codeExplorerEl) codeExplorerEl.hidden = next === 'preview';
  for (const btn of viewButtons) {
    btn.setAttribute('aria-pressed', btn.dataset.viewMode === next ? 'true' : 'false');
  }
}

const codeExplorer = createCodeExplorer({
  containerEl: codeExplorerEl,
  categories: config.inspector.categories,
  onCountsChange: ({ sourceFindings, highestSev }) => {
    if (!codeBadge) return;
    codeBadge.textContent = String(sourceFindings);
    codeBadge.hidden = sourceFindings === 0;
    codeBadge.dataset.sev = highestSev;
  },
});

function updateInspectorToolbar(state) {
  if (!inspectorBtn || !inspectorBadge) return;
  inspectorBtn.setAttribute('aria-pressed', state.enabled ? 'true' : 'false');
  const total = state.totalCount ?? 0;
  inspectorBadge.textContent = state.loading && total === 0 ? '...' : String(total);
  inspectorBadge.hidden = !state.loading && total === 0;
  if (state.errorCount > 0) {
    inspectorBadge.dataset.sev = 'error';
  } else if (state.warningCount > 0) {
    inspectorBadge.dataset.sev = 'warning';
  } else {
    inspectorBadge.dataset.sev = 'info';
  }
}

async function fetchTargetFindings(targetId, { refresh = false } = {}) {
  if (!config.features.findings) return;
  activeFindingsController?.abort();
  const controller = new AbortController();
  activeFindingsController = controller;
  inspector.setLoading(true);
  try {
    const params = new URLSearchParams({ id: targetId, run_live: '1' });
    if (refresh) params.set('refresh', '1');
    const resp = await fetch(`${config.apiBase}/target/findings?${params}`, {
      signal: controller.signal,
    });
    if (!resp.ok || controller.signal.aborted) return;
    const payload = await resp.json();
    if (controller.signal.aborted || activeTargetId !== targetId) return;
    // One validated list for both: a malformed record must not reach either of them.
    const { findings, invalidCount } = normalizeInspectorFindings(payload?.findings);
    if (invalidCount > 0) {
      appendLog('info', `Visual inspector skipped ${invalidCount} malformed finding record(s).`);
    }
    inspector.setBackendFindings({ findings });
    codeExplorer.setFindings(findings);
  } catch (err) {
    if (err?.name !== 'AbortError') {
      appendLog('info', `Visual inspector findings fetch skipped: ${err?.message || err}`);
    }
  } finally {
    if (!controller.signal.aborted) {
      inspector.setLoading(false);
    }
  }
}

const inspector = createVisualInspectorController({
  frameEl,
  hostId: config.inspector.hostId,
  label: config.inspector.label,
  categories: config.inspector.categories,
  onStateChange: updateInspectorToolbar,
  onRefreshRequested: () => {
    if (activeTargetId && config.features.findings) {
      void fetchTargetFindings(activeTargetId, { refresh: true });
    }
  },
  onOpenFile: (filePath, line) => {
    // openFile() schedules its line jump for the next frame, so the pane shown here is laid out by then.
    if (!codeExplorer.openFile(filePath, line)) {
      liveStatus.textContent = `Source unavailable: ${filePath}`;
      appendLog('info', `Source unavailable in the code explorer: ${filePath}`);
      return;
    }
    if (viewMode === 'preview') {
      setViewMode('split');
    }
  },
});

function normalizeRoute(raw) {
  if (!raw || typeof raw !== 'string') return '/';
  const trimmed = raw.trim();
  if (!trimmed) return '/';
  if (trimmed.startsWith('//') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    return '/';
  }
  const candidate = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  let parsed;
  try {
    parsed = new URL(candidate, window.location.origin);
  } catch {
    return '/';
  }
  if (parsed.origin !== window.location.origin) return '/';
  // Routes are the app's own addresses (the frame guard and host.start() report them as the app
  // sees itself), so a route under /app, such as /app/settings, is the app's and is kept.
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

function appUrlForRoute(route) {
  const clean = normalizeRoute(route);
  return `${appBasePath}${clean}`;
}

function setStatus(state, text, { announce = false } = {}) {
  statusPill.dataset.state = state;
  statusPill.textContent = text;
  if (announce) {
    liveStatus.textContent = text;
  }
}

function isRuntimeRunning() {
  return statusPill.dataset.state === 'running';
}

function showOverlay(title, detail, { spinning = true } = {}) {
  bootTitle.textContent = title;
  bootDetail.textContent = detail || '';
  bootSpinner.hidden = !spinning;
  bootOverlay.hidden = false;
}

function hideOverlay() {
  bootOverlay.hidden = true;
}

function updateErrorBadge() {
  errorBadge.textContent = String(errorCount);
  errorBadge.hidden = errorCount === 0;
}

function isVisibleInConsole(entry) {
  return !errorsOnly || entry.isError;
}

function renderLogs() {
  consoleLog.textContent = '';
  const frag = document.createDocumentFragment();
  for (const entry of logEntries) {
    if (!isVisibleInConsole(entry)) continue;
    frag.append(createLogRow(entry));
  }
  consoleLog.append(frag);
  consoleLog.scrollTop = consoleLog.scrollHeight;
}

function createLogRow(entry) {
  const row = document.createElement('div');
  row.className = 'log-entry';
  row.dataset.level = entry.level;

  const tag = document.createElement('span');
  tag.className = 'log-tag';
  tag.textContent = `[${entry.level}]`;

  const msg = document.createElement('span');
  msg.className = 'log-msg';
  msg.textContent = entry.text;

  row.append(tag, msg);
  return row;
}

function consumeStderrError(text) {
  let matchedError = false;
  for (const line of text.split('\n')) {
    if (WARNING_LINE_RE.test(line)) {
      inStderrWarningBlock = true;
      continue;
    }
    if (inStderrWarningBlock && (/^\s/.test(line) || line === '')) {
      continue;
    }
    inStderrWarningBlock = false;
    if (ERROR_LINE_RE.test(line)) {
      matchedError = true;
    }
  }
  return matchedError;
}

function appendLog(level, text) {
  // Bound before anything scans or keeps the text: every console path (runtime output, browser
  // errors, rejections) comes through here.
  let raw = String(text ?? '');
  const truncated = raw.length > MAX_LOG_TEXT;
  if (truncated) raw = raw.slice(0, MAX_LOG_TEXT);
  let clean = raw.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trimEnd();
  if (!clean) return;
  if (truncated) clean += ' … [truncated]';
  const isError = level === 'stderr' ? consumeStderrError(clean) : level === 'error';
  const entry = { level, text: clean, isError, truncated };
  logEntries.push(entry);
  let badgeChanged = false;
  if (isError) {
    errorCount += 1;
    badgeChanged = true;
  }
  if (logEntries.length > MAX_LOGS) {
    const removed = logEntries.shift();
    if (removed) {
      if (removed.isError) {
        errorCount = Math.max(0, errorCount - 1);
        badgeChanged = true;
      }
      if (isVisibleInConsole(removed) && consoleLog.firstChild) {
        consoleLog.firstChild.remove();
      }
    }
  }
  if (badgeChanged) {
    updateErrorBadge();
  }
  if (isVisibleInConsole(entry)) {
    consoleLog.append(createLogRow(entry));
    consoleLog.scrollTop = consoleLog.scrollHeight;
  }
}

function clearLogs() {
  logEntries = [];
  errorCount = 0;
  inStderrWarningBlock = false;
  updateErrorBadge();
  consoleLog.textContent = '';
}

function setConsoleOpen(open) {
  consoleDrawer.hidden = !open;
  consoleBtn.setAttribute('aria-pressed', open ? 'true' : 'false');
}

const copyTimers = new WeakMap();
let lastCopyMessage = '';

function reportCopy(button, ok) {
  const tip = button.nextElementSibling;
  if (!tip) return;
  clearTimeout(copyTimers.get(button));
  button.removeAttribute('data-copied');
  button.removeAttribute('data-failed');
  let message = ok ? 'Copied' : 'Copy failed';
  if (message === lastCopyMessage) message += '\u00A0';
  lastCopyMessage = message;
  tip.textContent = '';
  void button.offsetWidth;
  button.setAttribute(ok ? 'data-copied' : 'data-failed', '');
  requestAnimationFrame(() => {
    tip.textContent = message;
  });
  copyTimers.set(
    button,
    setTimeout(() => {
      button.removeAttribute('data-copied');
      button.removeAttribute('data-failed');
      tip.textContent = '';
    }, 2000),
  );
}

async function copyElementText(button, target) {
  // The exact value: a credential may start or end with a space.
  const text = target.textContent ?? '';
  if (!text.trim()) return;
  try {
    await navigator.clipboard.writeText(text);
    reportCopy(button, true);
  } catch {
    reportCopy(button, false);
  }
}

function hideCredentialsPopover() {
  if (credentialsPopover?.matches(':popover-open')) {
    credentialsPopover.hidePopover();
  }
}

function updateCredentialsUi(credentials) {
  hideCredentialsPopover();
  const hasCreds = Boolean(credentials && credentials.username && credentials.password);
  credentialsBtn.hidden = !hasCreds;
  credUsername.textContent = hasCreds ? credentials.username : '';
  credPassword.textContent = hasCreds ? credentials.password : '';
}

function formatConsoleArg(arg, frameWin) {
  if (typeof arg === 'string') return arg;
  if (
    arg instanceof Error ||
    (frameWin?.Error && arg instanceof frameWin.Error) ||
    (typeof Error.isError === 'function' && Error.isError(arg))
  ) {
    return arg.stack ?? arg.message;
  }
  try {
    return String(arg);
  } catch {
    return Object.prototype.toString.call(arg);
  }
}

const hookedFrameDocs = new WeakSet();
let frameProbeTimer = null;

function stopFrameProbe() {
  if (frameProbeTimer !== null) {
    clearInterval(frameProbeTimer);
    frameProbeTimer = null;
  }
}

function attachFrameHooks() {
  let win;
  let doc;
  try {
    win = frameEl.contentWindow;
    doc = frameEl.contentDocument;
    if (!win || !doc || win.location.href === 'about:blank') return false;
  } catch {
    return false;
  }
  if (hookedFrameDocs.has(doc)) return false;
  hookedFrameDocs.add(doc);

  win.addEventListener('pointerdown', hideCredentialsPopover);
  win.addEventListener('pagehide', startFrameProbe, { once: true });

  win.addEventListener('error', (event) => {
    const loc = event.filename
      ? ` (${event.filename.replace(location.origin, '')}:${event.lineno})`
      : '';
    appendLog('error', `[browser] ${event.message}${loc}`);
  });
  win.addEventListener('unhandledrejection', (event) => {
    const reason = formatConsoleArg(event.reason, win);
    appendLog('error', `[browser] Unhandled rejection: ${reason}`);
  });

  const origErr = win.console.error.bind(win.console);
  win.console.error = (...args) => {
    const text = args.map((a) => formatConsoleArg(a, win)).join(' ');
    if (!/^Warning: /.test(text)) {
      appendLog('error', `[browser console] ${text.slice(0, 1500)}`);
    }
    origErr(...args);
  };
  return true;
}

function startFrameProbe() {
  stopFrameProbe();
  if (frameEl.getAttribute('src') === 'about:blank') return;
  if (attachFrameHooks()) return;
  const startedAt = performance.now();
  frameProbeTimer = setInterval(() => {
    if (attachFrameHooks() || performance.now() - startedAt > 15000) {
      stopFrameProbe();
    }
  }, 10);
}

function installRuntimeHooks() {
  for (const level of ['log', 'warn', 'error']) {
    const orig = console[level].bind(console);
    console[level] = (...args) => {
      if (typeof args[0] === 'string') {
        const match = /^\[runtime:(stdout|stderr)\] /.exec(args[0]);
        if (match) {
          appendLog(match[1], args[0].slice(match[0].length, match[0].length + MAX_LOG_TEXT + 1));
        }
      }
      orig(...args);
    };
  }

  // Probe for the new iframe Document as soon as src changes so early script errors
  // thrown before the iframe's load event are captured.
  const frameObserver = new MutationObserver(() => {
    const src = frameEl.getAttribute('src');
    if (!src || src === 'about:blank') {
      stopFrameProbe();
      return;
    }
    startFrameProbe();
  });
  frameObserver.observe(frameEl, { attributes: true, attributeFilter: ['src'] });

  frameEl.addEventListener('load', () => {
    hideCredentialsPopover();
    attachFrameHooks();
    stopFrameProbe();
    if (config.features.findings) {
      inspector.mount();
    }
  });
}

async function ensureSandburgLoaded() {
  if (sandburgHost && sandburgRuntime) return true;
  sandburgLoadPromise ??= (async () => {
    sandburgRuntime ??= await import(`${SANDBURG_BASE}index.js`);

    const isolated = await sandburgRuntime.isolate(SANDBURG_OPTIONS);
    if (!isolated) return false;

    appBasePath = sandburgRuntime.appPath(SANDBURG_OPTIONS);
    if (!frameGuarded) {
      sandburgRuntime.guardAppFrame(frameEl, appBasePath, (address) => {
        const next = normalizeRoute(address);
        currentRoute = next;
        routeInput.value = next;
        if (config.features.findings) {
          setTimeout(() => inspector.mount(), 150);
        }
      });
      frameGuarded = true;
    }

    const host = await sandburgRuntime.loadHost(SANDBURG_OPTIONS);
    if (!host) {
      throw new Error('Sandburg host.js loaded without exposing window.__sandburg.');
    }
    // When the server sends COOP/COEP, isolate() returns true without registering sw.js;
    // ensure sw.js is active before static apps spawn /__sandburg/node-worker.js.
    const sw = globalThis.__sandburgServiceWorker;
    if (!sw?.url) {
      throw new Error('Sandburg loadHost() did not configure __sandburgServiceWorker.');
    }
    await navigator.serviceWorker.register(sw.url, { scope: sw.scope });
    await navigator.serviceWorker.ready;
    sandburgHost = host;
    return true;
  })().finally(() => {
    if (!sandburgHost) sandburgLoadPromise = null;
  });
  return sandburgLoadPromise;
}

async function disposeHost() {
  if (!sandburgHost?.dispose) return;
  // A failed disposal does not stop the next boot, but the console says the old runtime may linger.
  let detail = null;
  try {
    const res = await sandburgHost.dispose();
    if (res && res.ok === false) detail = res.error?.message || 'unknown error';
  } catch (err) {
    detail = err instanceof Error ? err.message : String(err);
  }
  if (detail !== null) {
    appendLog('error', `Sandburg could not stop the previous runtime cleanly: ${detail}`);
  }
}

function raceWithAbort(promise, signal) {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.resolve(null);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(null);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        if (signal.aborted) {
          resolve(null);
        } else {
          reject(err);
        }
      },
    );
  });
}

async function fetchGitDependency(dep, signal) {
  const params = new URLSearchParams({ host: dep.host, path: dep.path });
  if (dep.committish) params.set('committish', dep.committish);
  if (dep.semver) params.set('semver', dep.semver);
  const resp = await fetch(`${config.apiBase}/git?${params}`, { signal });
  if (!resp.ok) {
    let detail = `HTTP ${resp.status}`;
    try {
      const body = await resp.json();
      if (body?.detail) detail = body.detail;
    } catch {
      // Keep status fallback.
    }
    throw new Error(`Failed to fetch git dependency ${dep.name}@${dep.spec}: ${detail}`);
  }
  return resp.json();
}

function updateUrlSelection(target) {
  const url = new URL(window.location.href);
  if (target.job) {
    url.searchParams.set('job', target.job);
    url.searchParams.set('trial', target.trial);
    url.searchParams.delete('target');
  } else {
    url.searchParams.set('target', target.id);
    url.searchParams.delete('job');
    url.searchParams.delete('trial');
  }
  history.replaceState(null, '', url);
}

function populateTargetPicker(list, selectedId) {
  targets = list;
  if (list.length <= 1) {
    targetSelect.hidden = true;
    targetLabel.hidden = false;
    targetLabel.textContent = list[0]?.label ?? 'No targets found';
    return;
  }

  targetSelect.hidden = false;
  targetLabel.hidden = true;
  targetSelect.textContent = '';

  const byJob = new Map();
  for (const item of list) {
    const key = item.job || 'Apps';
    if (!byJob.has(key)) byJob.set(key, []);
    byJob.get(key).push(item);
  }

  for (const [jobName, groupItems] of byJob.entries()) {
    let container = targetSelect;
    if (byJob.size > 1) {
      container = document.createElement('optgroup');
      container.label = jobName;
      targetSelect.append(container);
    }
    for (const item of groupItems) {
      const opt = document.createElement('option');
      opt.value = item.id;
      opt.textContent = item.label;
      container.append(opt);
    }
  }

  if (selectedId) {
    targetSelect.value = selectedId;
  }
}

function parsePackageJson(raw) {
  if (typeof raw !== 'string') {
    throw new TypeError('package.json is not valid UTF-8 text');
  }
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const parsed = JSON.parse(text);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new TypeError('package.json must be a JSON object');
  }
  return parsed;
}

async function runTarget(targetId) {
  activeTargetId = targetId;
  activeRunController?.abort();
  const runController = new AbortController();
  const { signal } = runController;
  activeRunController = runController;
  inspector.unmount();
  inspector.setBackendFindings({ findings: [] });
  codeExplorer.setFiles({});
  codeExplorer.setFindings([]);
  if (config.features.findings) {
    void fetchTargetFindings(targetId);
  }
  frameEl.src = 'about:blank';
  clearLogs();
  currentRoute = '/';
  routeInput.value = '/';

  // Dispose any running runtime through the serialized chain after aborting an in-flight boot.
  hostOpChain = hostOpChain.then(disposeHost, disposeHost);

  const target = targets.find((t) => t.id === targetId);
  updateCredentialsUi(target?.credentials ?? null);
  if (target) {
    const targetName = target.trial || target.label || target.id;
    document.title = `${targetName} · ${config.title}`;
    updateUrlSelection(target);
  }

  setStatus('loading', 'Loading...');
  showOverlay('Loading application files...', target?.label ?? targetId, { spinning: true });

  try {
    const readyToBoot = await ensureSandburgLoaded();
    if (!readyToBoot || signal.aborted) return;

    const resp = await fetch(
      `${config.apiBase}/target/files?id=${encodeURIComponent(targetId)}`,
      { signal },
    );
    if (!resp.ok) {
      throw new Error(`Failed to fetch app files (HTTP ${resp.status})`);
    }
    const payload = await resp.json();
    if (signal.aborted) return;

    const files = { ...(payload.files ?? {}) };
    codeExplorer.setFiles(files);
    if (Array.isArray(payload.skipped) && payload.skipped.length > 0) {
      appendLog(
        'info',
        `Warning: skipped ${payload.skipped.length} app file(s): ${payload.skipped.slice(0, 5).join(', ')}${payload.skipped.length > 5 ? ', ...' : ''}`,
      );
    }
    if (payload.truncated) {
      appendLog('info', 'Warning: app file list was truncated due to preview size or file count limits.');
    }

    let packageJson = null;
    if (Object.hasOwn(files, 'package.json')) {
      try {
        packageJson = parsePackageJson(files['package.json']);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(`Invalid package.json: ${detail}`, { cause: err });
      }
    }

    const framework = sandburgRuntime.detectFramework(files, packageJson);
    const fwLabel = framework === 'unknown' ? 'node' : framework;
    appendLog('info', `Booting ${targetId} (${fwLabel}, ${Object.keys(files).length} files)`);

    const resolvedFiles = config.features.gitProxy
      ? await sandburgRuntime.withGitDependencies(
          files,
          packageJson,
          (dep) => fetchGitDependency(dep, signal),
          {
            log: (line) => {
              if (!signal.aborted) appendLog('info', line);
            },
          },
        )
      : files;
    if (signal.aborted) return;

    const project = {
      name: target?.trial || target?.label || 'app',
      path: '/workspace',
      files: resolvedFiles,
      packageJson,
      framework,
      snapshotId: '',
    };

    const runPhase = async (label, fn) => {
      if (signal.aborted) return null;
      const t0 = performance.now();
      setStatus('loading', `${label}...`);
      showOverlay(`${label[0].toUpperCase()}${label.slice(1)} (${fwLabel})...`, target?.label ?? targetId);
      const res = await raceWithAbort(fn(), signal);
      if (signal.aborted) return null;
      if (!res || !res.ok) {
        throw new Error(`${label} failed: ${res?.error?.message || 'unknown error'}`);
      }
      appendLog('info', `Sandburg ${label} completed in ${Math.round(performance.now() - t0)} ms`);
      return res.value;
    };

    const bootHost = async () => {
      if (signal.aborted) return;

      let bootCompleted = false;
      try {
        await runPhase('mount', () => sandburgHost.mount(resolvedFiles, packageJson, framework));
        if (signal.aborted) return;

        await runPhase('install', () => sandburgHost.install(sandburgRuntime.pageInstall(project)));
        if (signal.aborted) return;

        const started = await runPhase('start', () => sandburgHost.start());
        if (signal.aborted) return;

        const startRoute = normalizeRoute(started?.url || '/');
        currentRoute = startRoute;
        routeInput.value = startRoute;
        const appUrl = appUrlForRoute(startRoute);

        await runPhase('ready', () => sandburgHost.ready(appUrl));
        if (signal.aborted) return;

        bootCompleted = true;
        hideOverlay();
        setStatus('running', `Running · ${fwLabel}`, { announce: true });
      } finally {
        if (!bootCompleted) {
          await disposeHost();
        }
      }
    };

    const queued = hostOpChain.then(bootHost, bootHost);
    hostOpChain = queued.catch(() => {});
    await queued;
  } catch (err) {
    if (signal.aborted) return;
    stopFrameProbe();
    const msg = err instanceof Error ? err.message : String(err);
    appendLog('error', msg);
    setStatus('error', 'Failed', { announce: true });
    showOverlay('Preview failed to start', msg, { spinning: false });
    setConsoleOpen(true);
  }
}

routeForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const nextRoute = normalizeRoute(routeInput.value);
  currentRoute = nextRoute;
  routeInput.value = nextRoute;
  if (isRuntimeRunning()) {
    frameEl.src = appUrlForRoute(nextRoute);
  }
});

reloadBtn.addEventListener('click', () => {
  if (!isRuntimeRunning()) return;
  frameEl.src = appUrlForRoute(currentRoute);
  liveStatus.textContent = 'Preview reloaded';
});

restartBtn.addEventListener('click', () => {
  if (activeTargetId) {
    void runTarget(activeTargetId);
  }
});

openTabBtn.addEventListener('click', () => {
  if (!isRuntimeRunning()) return;
  const url = `${STANDALONE_PATH}?route=${encodeURIComponent(currentRoute)}`;
  // Omit 'noopener' so same-origin standalone.html can relay WebSockets via window.opener.__sandburgWs.
  window.open(url, '_blank');
});

consoleBtn.addEventListener('click', () => {
  setConsoleOpen(consoleDrawer.hidden);
});

inspectorBtn?.addEventListener('click', () => {
  inspector.toggleEnabled();
});

for (const btn of viewButtons) {
  btn.addEventListener('click', () => {
    setViewMode(btn.dataset.viewMode);
  });
}

closeConsoleBtn.addEventListener('click', () => {
  setConsoleOpen(false);
  consoleBtn.focus();
});

errorsOnlyBtn.addEventListener('click', () => {
  errorsOnly = !errorsOnly;
  errorsOnlyBtn.setAttribute('aria-pressed', errorsOnly ? 'true' : 'false');
  renderLogs();
});

clearConsoleBtn.addEventListener('click', () => {
  clearLogs();
  liveStatus.textContent = 'Console cleared';
});

credentialsPopover.addEventListener('click', (event) => {
  const button = event.target?.closest?.('button[data-copy-target]');
  if (!button) return;
  const target = document.getElementById(button.dataset.copyTarget);
  if (target) void copyElementText(button, target);
});

targetSelect.addEventListener('change', () => {
  if (targetSelect.value && targetSelect.value !== activeTargetId) {
    void runTarget(targetSelect.value);
  }
});

// The shell's service worker answers the whole origin from one runtime connection: a second shell
// tab would take the first one's app requests. One shell per origin holds this lock for its life.
const PREVIEW_LOCK = 'sandburg-preview-shell';

/** Whether this tab holds the preview lock (true where the browser has no Web Locks). */
function holdPreviewLock() {
  const locks = navigator.locks;
  if (typeof locks?.request !== 'function') return Promise.resolve(true);
  return new Promise((resolve) => {
    locks
      .request(PREVIEW_LOCK, { ifAvailable: true }, (lock) => {
        resolve(Boolean(lock));
        // Held until the page goes away.
        return lock ? new Promise(() => {}) : undefined;
      })
      .catch(() => resolve(true));
  });
}

async function init() {
  installRuntimeHooks();

  if (configError) {
    appendLog('error', configError);
    showOverlay('Invalid preview configuration', configError, { spinning: false });
    setStatus('error', 'Config error', { announce: true });
    return;
  }

  if (!(await holdPreviewLock())) {
    const msg = 'Another tab of this site is already showing the preview, and both would share one runtime. Close it, then reload this tab.';
    appendLog('error', msg);
    showOverlay('The preview is open in another tab', msg, { spinning: false });
    setStatus('error', 'In use', { announce: true });
    return;
  }

  const params = new URLSearchParams(window.location.search);
  const query = new URLSearchParams();
  if (params.get('job')) query.set('job', params.get('job'));
  if (params.get('trial')) query.set('trial', params.get('trial'));

  let data;
  try {
    const resp = await fetch(`${config.apiBase}/targets${query.size ? `?${query}` : ''}`);
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    data = await resp.json();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    appendLog('error', `Failed to load preview targets: ${msg}`);
    showOverlay('Failed to load preview targets', msg, { spinning: false });
    setStatus('error', 'Error', { announce: true });
    return;
  }

  const requestedTarget = params.get('target');
  const initialId =
    (requestedTarget && data.targets.some((t) => t.id === requestedTarget) ? requestedTarget : null) ||
    data.initialTargetId;

  populateTargetPicker(data.targets ?? [], initialId);
  if (!initialId) {
    showOverlay('No runnable apps found', `Nothing previewable under ${data.root}`, { spinning: false });
    setStatus('error', 'No targets');
    return;
  }

  await runTarget(initialId);
}

void init();
