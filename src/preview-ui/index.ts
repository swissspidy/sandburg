/**
 * Configuration contract and defaults for the embeddable Sandburg preview UI (`sandburg/preview-ui`).
 */
import {
  DEFAULT_INSPECTOR_CATEGORIES,
  DEFAULT_INSPECTOR_HOST_ID,
  DEFAULT_INSPECTOR_LABEL,
  normalizeInspectorCategories,
  type InspectorCategory,
} from '../inspector/index.ts';

/** Visual inspector settings embedded inside `PreviewConfig`. */
export interface PreviewInspectorConfig {
  /** DOM `id` for the Shadow-DOM overlay host element inside the preview iframe. */
  hostId: string;
  /** Accessible `aria-label` for the floating inspector dock toolbar. */
  label: string;
  /** Ordered finding categories shown in the inspector filter bar and code explorer. */
  categories: InspectorCategory[];
}

/** Optional feature toggles for the preview shell. */
export interface PreviewFeaturesConfig {
  /** Enable visual inspector overlay and `/target/findings` fetching. Default `true`. */
  findings: boolean;
  /** Enable git dependency proxying via `${apiBase}/git`. Default `true`. */
  gitProxy: boolean;
}

/** Fully resolved runtime configuration consumed by `sandburg/preview-ui/app.mjs`. */
export interface PreviewConfig {
  /** Short badge text shown in the top-left brand mark (for example `'Sandburg'`). */
  brand: string;
  /** Document title shown before a target loads (for example `'Sandburg Preview'`). */
  title: string;
  /** Base URL path for preview backend API routes (without trailing slash; `''` for the site root). */
  apiBase: string;
  /**
   * Base URL path where Sandburg's `dist/` subdirectories are served (without trailing slash; `''`
   * for the site root).
   */
  vendorBase: string;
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
   * Base URL path where Sandburg's `dist/` subdirectories are served; `'/'` for the site root.
   * Omitted or blank, the default (and `app.mjs` loads its siblings from where it is served).
   * It may not be under `/app`.
   */
  vendorBase?: string;
  /** Partial visual inspector settings. */
  inspector?: {
    hostId?: string;
    label?: string;
    categories?: readonly InspectorCategory[];
  };
  /** Partial feature flags. */
  features?: {
    findings?: boolean;
    gitProxy?: boolean;
  };
}

/** Default preview UI configuration used when `window.__SANDBURG_PREVIEW_CONFIG__` is absent. */
export const DEFAULT_PREVIEW_CONFIG: PreviewConfig = {
  brand: 'Sandburg',
  title: 'Sandburg Preview',
  apiBase: '/_sandburg_preview/api',
  vendorBase: '/_sandburg_preview/vendor/sandburg',
  inspector: {
    hostId: DEFAULT_INSPECTOR_HOST_ID,
    label: DEFAULT_INSPECTOR_LABEL,
    categories: DEFAULT_INSPECTOR_CATEGORIES.map((c) => ({ id: c.id, label: c.label })),
  },
  features: {
    findings: true,
    gitProxy: true,
  },
};

/** The path the preview shell serves the app at, which the service worker gives to the app. */
export const PREVIEW_APP_PATH = '/app';

/**
 * Normalizes a host-provided base path: `null` when omitted or blank (use the default), `''` for
 * the site root (`'/'`), and otherwise the trimmed path without its trailing slashes.
 */
export function normalizeBasePath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.replace(/\/+$/, '');
}

function basePath(name: string, raw: unknown, fallback: string): string {
  const base = normalizeBasePath(raw) ?? fallback;
  if (base === PREVIEW_APP_PATH || base.startsWith(`${PREVIEW_APP_PATH}/`)) {
    throw new Error(
      `Invalid preview config: ${name} "${base}" is under ${PREVIEW_APP_PATH}, the path the preview app is served at, so its requests would go to the app. Serve it from another path.`,
    );
  }
  return base;
}

// The API routes app.mjs requests, and the dist/ subdirectories it loads.
const API_ROUTES = ['/targets', '/target/', '/git'];
const VENDOR_DIRS = ['/browser-runtime/', '/inspector/', '/code-explorer/', '/preview-ui/'];

/**
 * The path prefixes the service worker must leave to the host rather than give to the app: the
 * API and the vendored files. A base at the site root contributes only the routes and directories
 * the shell uses, since `/` itself would take the app's own absolute URLs (`/assets/...`).
 */
export function previewPassPrefixes(config: Pick<PreviewConfig, 'apiBase' | 'vendorBase'>): string[] {
  const prefixes = new Set<string>();
  for (const [base, paths] of [
    [config.apiBase, API_ROUTES],
    [config.vendorBase, VENDOR_DIRS],
  ] as const) {
    if (base) prefixes.add(`${base}/`);
    else for (const p of paths) prefixes.add(p);
  }
  return Array.from(prefixes);
}

function nonEmptyString(raw: string | undefined, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  return trimmed || fallback;
}

/**
 * Merges a partial host-provided config (such as `window.__SANDBURG_PREVIEW_CONFIG__`)
 * with `DEFAULT_PREVIEW_CONFIG`, normalizing base paths and inspector categories.
 * Throws when `apiBase` or `vendorBase` is under `PREVIEW_APP_PATH`.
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
    vendorBase: basePath('vendorBase', input.vendorBase, DEFAULT_PREVIEW_CONFIG.vendorBase),
    inspector: {
      hostId: nonEmptyString(inspectorInput.hostId, DEFAULT_INSPECTOR_HOST_ID),
      label: nonEmptyString(inspectorInput.label, DEFAULT_INSPECTOR_LABEL),
      categories: normalizeInspectorCategories(inspectorInput.categories),
    },
    features: {
      findings: featuresInput.findings !== false,
      gitProxy: featuresInput.gitProxy !== false,
    },
  };
}
