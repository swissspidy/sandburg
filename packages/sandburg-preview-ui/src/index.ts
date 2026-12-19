/**
 * Configuration contract and defaults for the embeddable Sandburg preview shell
 * (`@swissspidy/sandburg-preview-ui`). It imports nothing: `app.mjs` bundles the inspector and the
 * code explorer, and this module is what a host's TypeScript uses to write the configuration.
 */

/** Display metadata for a finding category, as the inspector and the code explorer take it. */
export interface PreviewCategory {
  /** Machine identifier matching `finding.category` (for example `'lint'`). */
  id: string;
  /** Short human-readable label (for example `'Lint'`). */
  label: string;
}

/** Visual inspector settings embedded inside `PreviewConfig`. */
export interface PreviewInspectorConfig {
  /** DOM `id` for the Shadow-DOM overlay host element inside the preview iframe. */
  hostId: string;
  /** Accessible `aria-label` for the floating inspector dock toolbar. */
  label: string;
  /** Ordered finding categories shown in the inspector filter bar and code explorer. */
  categories: PreviewCategory[];
}

/** Optional feature toggles for the preview shell. */
export interface PreviewFeaturesConfig {
  /** Enable visual inspector overlay and `/target/findings` fetching. Default `true`. */
  findings: boolean;
  /** Enable git dependency proxying via `${apiBase}/git`. Default `true`. */
  gitProxy: boolean;
}

/** Fully resolved runtime configuration consumed by the shell (`app.mjs`). */
export interface PreviewConfig {
  /** Short badge text shown in the top-left brand mark (for example `'Sandburg'`). */
  brand: string;
  /** Document title shown before a target loads (for example `'Sandburg Preview'`). */
  title: string;
  /** Base URL path for preview backend API routes (without trailing slash; `''` for the site root). */
  apiBase: string;
  /**
   * Base URL path where the `sandburg` package's `dist/browser-runtime/` directory is served
   * (without trailing slash; `''` for the site root).
   */
  runtimeBase: string;
  /** Visual inspector overlay configuration. */
  inspector: PreviewInspectorConfig;
  /** Feature flags controlling optional backend integrations. */
  features: PreviewFeaturesConfig;
}

/** Partial host-injected configuration (`window.__SANDBURG_PREVIEW_CONFIG__`). */
export interface PartialPreviewConfig {
  /** Short badge text shown in the top-left brand mark. */
  brand?: string;
  /** Document title shown before a target loads. */
  title?: string;
  /**
   * Base URL path for preview backend API routes; `'/'` serves them from the site root. Omitted or
   * blank, the default. It may not be under `/app`, the path the preview app is served at.
   */
  apiBase?: string;
  /**
   * Base URL path where `sandburg/browser-runtime` (the `sandburg` package's
   * `dist/browser-runtime/`) is served; `'/'` for the site root. Omitted or blank, the default. It
   * may not be under `/app`.
   */
  runtimeBase?: string;
  /** Partial visual inspector settings. */
  inspector?: {
    hostId?: string;
    label?: string;
    categories?: readonly PreviewCategory[];
  };
  /** Partial feature flags. */
  features?: {
    findings?: boolean;
    gitProxy?: boolean;
  };
}

/** Default inspector host ID: the inspector's own default. */
const DEFAULT_HOST_ID = 'sandburg-visual-inspector-root';
/** Default dock label: the inspector's own default. */
const DEFAULT_LABEL = 'Visual inspector controls';

/** Default finding categories: the inspector's and the code explorer's own defaults. */
export const DEFAULT_PREVIEW_CATEGORIES: readonly PreviewCategory[] = [
  { id: 'lint', label: 'Lint' },
  { id: 'accessibility', label: 'A11y' },
  { id: 'performance', label: 'Perf' },
  { id: 'runtime', label: 'Runtime' },
  { id: 'best-practices', label: 'Best practices' },
];

/** Default preview UI configuration used when `window.__SANDBURG_PREVIEW_CONFIG__` is absent. */
export const DEFAULT_PREVIEW_CONFIG: PreviewConfig = {
  brand: 'Sandburg',
  title: 'Sandburg Preview',
  apiBase: '/_sandburg_preview/api',
  runtimeBase: '/_sandburg_preview/browser-runtime',
  inspector: {
    hostId: DEFAULT_HOST_ID,
    label: DEFAULT_LABEL,
    categories: DEFAULT_PREVIEW_CATEGORIES.map((c) => ({ id: c.id, label: c.label })),
  },
  features: {
    findings: true,
    gitProxy: true,
  },
};

/** The path the preview shell serves the app at, which the service worker gives to the app. */
export const PREVIEW_APP_PATH = '/app';

/** Whether `path` (a URL path) is `PREVIEW_APP_PATH` or under it. */
export function isUnderAppPath(path: string): boolean {
  return path === PREVIEW_APP_PATH || path.startsWith(`${PREVIEW_APP_PATH}/`);
}

/**
 * Normalizes a host-provided base path: `null` when omitted or blank (use the default), `''` for
 * the site root (`'/'`), and otherwise the path as the browser requests it (dot segments, also
 * percent-encoded ones such as `%2e%2e`, resolved), with one leading slash (never `//`, a host) and
 * without its trailing slashes. A relative path is
 * taken from the site's root.
 */
export function normalizeBasePath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // The browser resolves /other/../app/api to /app/api before the service worker sees it: check that.
  // Only the path counts: a query, a fragment or an origin is no base path.
  const path = new URL(trimmed.replace(/^\/*/, '/'), 'http://base.invalid').pathname;
  // Resolving can leave a leading // (/a/..//api is //api), which a request URL would read as a
  // host: the base stays a path of this origin.
  return path.replace(/^\/+/, '/').replace(/\/+$/, '');
}

function basePath(name: string, raw: unknown, fallback: string): string {
  const base = normalizeBasePath(raw) ?? fallback;
  if (isUnderAppPath(base)) {
    throw new Error(
      `Invalid preview config: ${name} "${base}" is under ${PREVIEW_APP_PATH}, the path the preview app is served at, so its requests would go to the app. Serve it from another path.`,
    );
  }
  return base;
}

// The API routes the shell requests, and its own files.
const API_ROUTES = ['/targets', '/target/', '/git'];
const SHELL_FILES = ['index.html', 'app.mjs', 'styles.css', 'code-explorer.css', 'standalone.html', 'standalone.js'];

/**
 * The path prefixes the service worker must leave to the host rather than give to the app: the
 * API, and the shell's own directory (`shellDir`, the path `app.mjs` is served from, ending in `/`).
 * The runtime's directory is left to the host by the runtime itself. At the site's root, only the
 * shell's own routes and files are listed, since `/` itself would take the app's absolute URLs
 * (`/assets/...`).
 */
export function previewPassPrefixes(config: Pick<PreviewConfig, 'apiBase'>, shellDir: string): string[] {
  const prefixes = new Set<string>();
  if (config.apiBase) prefixes.add(`${config.apiBase}/`);
  else for (const p of API_ROUTES) prefixes.add(p);
  const dir = shellDir.endsWith('/') ? shellDir : `${shellDir}/`;
  if (dir !== '/') prefixes.add(dir);
  else for (const f of SHELL_FILES) prefixes.add(`/${f}`);
  return Array.from(prefixes);
}

/**
 * Normalizes a category list as the inspector does: trimmed, without `'all'` or duplicate ids, a
 * blank label replaced by its id, and `DEFAULT_PREVIEW_CATEGORIES` when nothing valid is left.
 */
export function normalizePreviewCategories(categories?: readonly PreviewCategory[]): PreviewCategory[] {
  const defaults = () => DEFAULT_PREVIEW_CATEGORIES.map((c) => ({ id: c.id, label: c.label }));
  if (!Array.isArray(categories) || categories.length === 0) return defaults();
  const seen = new Set<string>(['all']);
  const out: PreviewCategory[] = [];
  for (const item of categories) {
    if (!item || typeof item.id !== 'string') continue;
    const id = item.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = typeof item.label === 'string' && item.label.trim() ? item.label.trim() : id;
    out.push({ id, label });
  }
  return out.length ? out : defaults();
}

function nonEmptyString(raw: string | undefined, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  return trimmed || fallback;
}

/**
 * Merges a partial host-provided config (such as `window.__SANDBURG_PREVIEW_CONFIG__`)
 * with `DEFAULT_PREVIEW_CONFIG`, normalizing base paths and inspector categories.
 * Throws when `apiBase` or `runtimeBase` is under `PREVIEW_APP_PATH`.
 */
export function resolvePreviewConfig(raw?: PartialPreviewConfig | null): PreviewConfig {
  const input = raw && typeof raw === 'object' ? raw : {};
  const inspectorInput =
    input.inspector && typeof input.inspector === 'object' ? input.inspector : {};
  const featuresInput =
    input.features && typeof input.features === 'object' ? input.features : {};

  return {
    brand: nonEmptyString(input.brand, DEFAULT_PREVIEW_CONFIG.brand),
    title: nonEmptyString(input.title, DEFAULT_PREVIEW_CONFIG.title),
    apiBase: basePath('apiBase', input.apiBase, DEFAULT_PREVIEW_CONFIG.apiBase),
    runtimeBase: basePath('runtimeBase', input.runtimeBase, DEFAULT_PREVIEW_CONFIG.runtimeBase),
    inspector: {
      hostId: nonEmptyString(inspectorInput.hostId, DEFAULT_HOST_ID),
      label: nonEmptyString(inspectorInput.label, DEFAULT_LABEL),
      categories: normalizePreviewCategories(inspectorInput.categories),
    },
    features: {
      findings: featuresInput.findings !== false,
      gitProxy: featuresInput.gitProxy !== false,
    },
  };
}
