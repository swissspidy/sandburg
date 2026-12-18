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
  /** Base URL path for preview backend API routes (without trailing slash). */
  apiBase: string;
  /** Base URL path where Sandburg's `dist/` subdirectories are served (without trailing slash). */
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
  /** Base URL path for preview backend API routes. */
  apiBase?: string;
  /** Base URL path where Sandburg's `dist/` subdirectories are served. */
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

function trimBasePath(raw: string | undefined, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim().replace(/\/+$/, '');
  return trimmed || fallback;
}

function nonEmptyString(raw: string | undefined, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  return trimmed || fallback;
}

/**
 * Merges a partial host-provided config (such as `window.__SANDBURG_PREVIEW_CONFIG__`)
 * with `DEFAULT_PREVIEW_CONFIG`, normalizing base paths and inspector categories.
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
    apiBase: trimBasePath(input.apiBase, DEFAULT_PREVIEW_CONFIG.apiBase),
    vendorBase: trimBasePath(input.vendorBase, DEFAULT_PREVIEW_CONFIG.vendorBase),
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
