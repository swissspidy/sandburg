/**
 * Self-contained Shadow-DOM visual inspector overlay (`@swissspidy/sandburg-inspector`) mounted
 * inside a same-origin Sandburg preview iframe.
 */

/** Severity level of an inspector finding. */
export type FindingSeverity = 'error' | 'warning' | 'info';

/** Display metadata for a finding category in the inspector filter bar and badges. */
export interface InspectorCategory {
  /** Machine identifier matching `finding.category` (for example `'lint'`). */
  id: string;
  /** Short human-readable label rendered on filter pills and pin tags (for example `'Lint'`). */
  label: string;
}

/** Normalized static or runtime finding rendered by the visual inspector overlay. */
export interface InspectorFinding {
  /** Stable identifier for deduplicating findings on the same element. */
  id: string;
  /** Category identifier matching an entry in `categories` (or `'runtime'` for live DOM checks). */
  category: string;
  /** Severity level driving pin color, icon, and sort order. */
  severity: FindingSeverity;
  /** Rule identifier shown beside the category in finding rows. */
  rule_id: string;
  /** Short headline describing the issue. */
  title: string;
  /** Detailed explanation shown below the headline when it differs from `title`. */
  message: string;
  /** Optional project-relative source file path for click-to-open navigation. */
  file_path?: string | null;
  /** Optional 1-based line number in `file_path`. */
  line?: number | null;
  /** Optional 1-based column number in `file_path`. */
  column?: number | null;
  /** Optional code or HTML snippet displayed in the popover and drawer. */
  snippet?: string | null;
  /** Optional CSS selectors (supporting `>>>` for shadow DOM piercing) to locate elements. */
  selectors?: string[];
  /** Optional HTML hint used by DOM heuristics when exact selectors are unavailable. */
  html_hint?: string | null;
  /** Optional route filter; findings with a route only display on matching pathnames. */
  route?: string | null;
  /** Optional producer label (for example `'runtime'`). */
  source?: string;
}

/** Payload accepted by `controller.setBackendFindings()`. */
export interface InspectorFindingsPayload {
  /** Backend findings to merge with live runtime DOM checks. */
  findings?: InspectorFinding[];
}

/** Snapshot of the visual inspector overlay's current state. */
export interface VisualInspectorState {
  /** Whether on-screen pins are currently visible. */
  enabled: boolean;
  /** Whether element-picker inspection mode is active. */
  inspectMode: boolean;
  /** Whether the findings drawer is currently open. */
  drawerOpen: boolean;
  /** Active category filter (`'all'` or a category `id`). */
  activeCategory: string;
  /** Whether backend findings are currently being fetched. */
  loading: boolean;
  /** Total active findings (route-matched backend findings plus live runtime DOM findings). */
  totalCount: number;
  /** Number of pins currently rendered on screen (`0` while pins are off). */
  mappedCount: number;
  /** Number of visible page elements that findings were mapped to, rendered on screen or not. */
  totalMappedCount: number;
  /** Number of findings that could not be mapped to a visible DOM element. */
  unmappedCount: number;
  /** Number of active findings with `severity === 'error'`. */
  errorCount: number;
  /** Number of active findings with `severity === 'warning'`. */
  warningCount: number;
}

/** Configuration options for `createVisualInspectorController()`. */
export interface VisualInspectorOptions {
  /** Same-origin preview iframe into which the Shadow-DOM overlay is mounted. */
  frameEl: HTMLIFrameElement;
  /** DOM `id` assigned to the Shadow-DOM host element inside the iframe document. */
  hostId?: string;
  /** Accessible `aria-label` for the floating dock toolbar. */
  label?: string;
  /** Ordered category definitions for filter pills and labels (`'all'` is always prepended). */
  categories?: readonly InspectorCategory[];
  /** Called whenever overlay state or finding counts change. */
  onStateChange?: (state: VisualInspectorState) => void;
  /** Called when the user clicks the refresh button in the findings drawer. */
  onRefreshRequested?: () => void;
  /** Called when the user clicks a `file:line` pill on a finding. */
  onOpenFile?: ((filePath: string, line: number) => void) | null;
}

/** Controller handle returned by `createVisualInspectorController()`. */
export interface VisualInspectorController {
  /** Mounts (or refreshes) the overlay inside `frameEl.contentDocument`. Returns true on success. */
  mount(): boolean;
  /** Tears down listeners, observers, and the Shadow-DOM host element. */
  unmount(): void;
  /** Replaces backend findings (keeping only the records `normalizeInspectorFindings()` accepts) and recomputes pins and counts. */
  setBackendFindings(payload: InspectorFindingsPayload | null | undefined): void;
  /** Updates the loading indicator shown in the dock and drawer. */
  setLoading(next: boolean): void;
  /** Shows or hides on-screen finding pins. */
  setEnabled(next: boolean): void;
  /** Toggles on-screen finding pins. */
  toggleEnabled(): void;
  /** Enables or disables interactive element-picker mode. */
  setInspectMode(next: boolean): void;
  /** Toggles interactive element-picker mode. */
  toggleInspectMode(): void;
  /** Opens or closes the findings drawer. */
  setDrawerOpen(next: boolean): void;
  /** Toggles the findings drawer. */
  toggleDrawer(): void;
  /** Returns the current inspector state snapshot. */
  getState(): VisualInspectorState;
}

/** Default DOM `id` for the Shadow-DOM overlay host element. */
export const DEFAULT_INSPECTOR_HOST_ID = 'sandburg-visual-inspector-root';

/** Default accessible label for the floating dock toolbar. */
export const DEFAULT_INSPECTOR_LABEL = 'Visual inspector controls';

/** Default ordered categories shown in the inspector filter bar and labels. */
export const DEFAULT_INSPECTOR_CATEGORIES: readonly InspectorCategory[] = [
  { id: 'lint', label: 'Lint' },
  { id: 'accessibility', label: 'A11y' },
  { id: 'performance', label: 'Perf' },
  { id: 'runtime', label: 'Runtime' },
  { id: 'best-practices', label: 'Best practices' },
];

/**
 * Normalizes a caller-provided category list by trimming strings, removing `'all'` and duplicate
 * ids, and falling back to `DEFAULT_INSPECTOR_CATEGORIES` when no valid entries are provided.
 */
export function normalizeInspectorCategories(
  categories?: readonly InspectorCategory[],
): InspectorCategory[] {
  if (!Array.isArray(categories) || categories.length === 0) {
    return DEFAULT_INSPECTOR_CATEGORIES.map((c) => ({ id: c.id, label: c.label }));
  }
  const seen = new Set<string>(['all']);
  const out: InspectorCategory[] = [];
  for (const item of categories) {
    if (!item || typeof item.id !== 'string') continue;
    const id = item.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = typeof item.label === 'string' && item.label.trim() ? item.label.trim() : id;
    out.push({ id, label });
  }
  if (out.length === 0) {
    return DEFAULT_INSPECTOR_CATEGORIES.map((c) => ({ id: c.id, label: c.label }));
  }
  return out;
}

/** Findings that `normalizeInspectorFindings()` kept, and how many records it dropped. */
export interface NormalizedInspectorFindings {
  /** The valid records, with their text bounded and optional fields coerced. */
  findings: InspectorFinding[];
  /** Number of records dropped: not an object, a missing required field, or past the record cap. */
  invalidCount: number;
}

const MAX_FINDINGS = 5000;
const MAX_FINDING_TEXT = 4000;
const MAX_FINDING_SHORT_TEXT = 500;
const MAX_FINDING_SELECTORS = 20;
const SEVERITIES = new Set<string>(['error', 'warning', 'info']);

function boundedText(raw: unknown, max: number): string | null {
  if (typeof raw !== 'string') return null;
  return raw.length > max ? `${raw.slice(0, max)}…` : raw;
}

function positiveInteger(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? raw : null;
}

/**
 * Validates finding records from a backend response before they reach the inspector or the code
 * explorer. A record needs a string `id`, `category`, `rule_id` and `title` and a known `severity`;
 * the others are dropped and counted. Text is bounded, `message` defaults to `''`, and optional
 * fields of the wrong type become `null` (or are left out).
 */
export function normalizeInspectorFindings(raw: unknown): NormalizedInspectorFindings {
  if (!Array.isArray(raw)) return { findings: [], invalidCount: 0 };
  const findings: InspectorFinding[] = [];
  let invalidCount = Math.max(0, raw.length - MAX_FINDINGS);
  for (const item of raw.slice(0, MAX_FINDINGS)) {
    const record = item && typeof item === 'object' ? (item as Record<string, unknown>) : null;
    const id = boundedText(record?.id, MAX_FINDING_SHORT_TEXT);
    const category = boundedText(record?.category, MAX_FINDING_SHORT_TEXT)?.trim();
    const ruleId = boundedText(record?.rule_id, MAX_FINDING_SHORT_TEXT);
    const title = boundedText(record?.title, MAX_FINDING_SHORT_TEXT);
    const severity = record?.severity;
    if (!record || !id || !category || ruleId === null || title === null || typeof severity !== 'string' || !SEVERITIES.has(severity)) {
      invalidCount += 1;
      continue;
    }
    const finding: InspectorFinding = {
      id,
      category,
      severity: severity as FindingSeverity,
      rule_id: ruleId,
      title,
      message: boundedText(record.message, MAX_FINDING_TEXT) ?? '',
      file_path: boundedText(record.file_path, MAX_FINDING_SHORT_TEXT),
      line: positiveInteger(record.line),
      column: positiveInteger(record.column),
      snippet: boundedText(record.snippet, MAX_FINDING_TEXT),
      html_hint: boundedText(record.html_hint, MAX_FINDING_TEXT),
      route: boundedText(record.route, MAX_FINDING_SHORT_TEXT),
    };
    if (Array.isArray(record.selectors)) {
      finding.selectors = record.selectors
        .filter((sel): sel is string => typeof sel === 'string' && sel.length <= MAX_FINDING_SHORT_TEXT)
        .slice(0, MAX_FINDING_SELECTORS);
    }
    const source = boundedText(record.source, MAX_FINDING_SHORT_TEXT);
    if (source !== null) finding.source = source;
    findings.push(finding);
  }
  return { findings, invalidCount };
}

const DEFAULT_PIN_LIMIT = 10;
const MAX_VISIBLE_PINS = 40;
const MAX_ELEMENTS_PER_FINDING = 6;
const MAX_CLASS_MATCHES = 12;
const MAX_DRAWER_UNMAPPED = 60;
const MAX_RUNTIME_FINDINGS_PER_RULE = 12;
// Attributes the live DOM checks and the element mapping read: a change to one recomputes findings.
const LIVE_CHECK_ATTRIBUTES = [
  'alt',
  'aria-hidden',
  'aria-label',
  'aria-labelledby',
  'class',
  'data-testid',
  'for',
  'hidden',
  'id',
  'name',
  'onclick',
  'placeholder',
  'role',
  'src',
  'style',
  'tabindex',
  'title',
  'type',
];
// The most attribute names the backend findings' selectors add to LIVE_CHECK_ATTRIBUTES; past it,
// the observer watches every attribute.
const MAX_SELECTOR_ATTRIBUTES = 64;
// A burst of mutations recomputes once, MUTATION_DEBOUNCE_MS after the last; a stream that never
// stops (an animation's inline style) still recomputes every MUTATION_MAX_WAIT_MS.
const MUTATION_DEBOUNCE_MS = 400;
const MUTATION_MAX_WAIT_MS = 1200;

/**
 * The attribute names `selectors` match on (`[data-state="open"]`), lowercased; `null` when there
 * are more than `max`, for an observer that then watches every attribute.
 */
function selectorAttributeNames(selectors: readonly string[], max = MAX_SELECTOR_ATTRIBUTES): string[] | null {
  const names = new Set<string>();
  for (const selector of selectors) {
    for (const m of selector.matchAll(/\[\s*(?:[\w-]*\|)?([A-Za-z_][\w.:-]*)/g)) {
      names.add(m[1].toLowerCase());
      if (names.size > max) return null;
    }
  }
  return [...names];
}

const PIN_SIZE = 12;
const DECLUSTER_STEP = 18;
const DECLUSTER_THRESHOLD = 16;
const DOCK_EXCLUSION_PAD = 8;
const VIEWPORT_MARGIN = 8;

const SEVERITY_RANK: Record<string, number> = { error: 0, warning: 1, info: 2 };

const GENERIC_CLASSES = new Set([
  'flex',
  'grid',
  'block',
  'inline',
  'inline-flex',
  'inline-block',
  'hidden',
  'relative',
  'absolute',
  'fixed',
  'sticky',
  'container',
  'row',
  'col',
  'wrapper',
  'content',
  'active',
  'disabled',
  'open',
  'closed',
  'selected',
  'w-full',
  'h-full',
  'items-center',
  'justify-between',
  'justify-center',
]);

const SVG_NS = 'http://www.w3.org/2000/svg';

const OVERLAY_STYLES = `
:host {
  all: initial;
  color-scheme: light;
  --sheet-bg: oklch(0.995 0.002 255);
  --row-hover: oklch(0.97 0.004 255);
  --snippet-bg: oklch(0.968 0.004 255);
  --pill-bg: oklch(0.955 0.005 255);
  --hairline: oklch(0 0 0 / 0.06);
  --hairline-strong: oklch(0 0 0 / 0.09);
  --ink: oklch(0.18 0.015 255);
  --muted: oklch(0.45 0.012 255);
  --subtle: oklch(0.56 0.012 255);
  --cobalt: oklch(0.57 0.17 258);
  --cobalt-soft: oklch(0.94 0.04 258);
  --cobalt-fg: oklch(0.41 0.16 258);
  --coral: oklch(0.60 0.19 25);
  --coral-soft: oklch(0.94 0.04 25);
  --coral-fg: oklch(0.43 0.16 25);
  --amber: oklch(0.71 0.16 68);
  --amber-soft: oklch(0.95 0.05 78);
  --amber-fg: oklch(0.42 0.13 65);
  --emerald: oklch(0.64 0.16 155);
  --dock-bg: oklch(0.20 0.018 255);
  --dock-fg: oklch(0.96 0.004 255);
  --dock-muted: oklch(0.72 0.010 255);
  --dock-border: oklch(1 0 0 / 0.12);
  --dock-hover: oklch(1 0 0 / 0.09);
  --dock-sep: oklch(1 0 0 / 0.14);
  --sheet-shadow: 0 18px 44px oklch(0 0 0 / 0.14), 0 2px 8px oklch(0 0 0 / 0.06), 0 0 0 1px oklch(0 0 0 / 0.07);
  --dock-shadow: 0 10px 28px oklch(0 0 0 / 0.24), 0 2px 6px oklch(0 0 0 / 0.14);
  font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  font-size: 13px;
  line-height: 1.4;
  color: var(--ink);
  -webkit-font-smoothing: antialiased;
}

*, *::before, *::after {
  box-sizing: border-box;
}

.layer-root {
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: 2147483640;
}

.hl-box {
  position: fixed;
  pointer-events: none;
  z-index: 2147483640;
  border: 2px solid var(--cobalt);
  background: oklch(0.57 0.17 258 / 0.06);
  border-radius: 6px;
  display: none;
}

.hl-box.is-selected {
  box-shadow: 0 0 0 3px oklch(0.57 0.17 258 / 0.20);
}

.pins-layer {
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: 2147483642;
}

.pin {
  position: fixed;
  width: 12px;
  height: 12px;
  margin: 0;
  padding: 0;
  border-radius: 999px;
  border: 2.5px solid var(--sheet-bg);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  font-family: inherit;
  font-size: 11px;
  font-weight: 650;
  font-variant-numeric: tabular-nums;
  line-height: 1;
  cursor: pointer;
  pointer-events: auto;
  white-space: nowrap;
  box-shadow: 0 2px 6px oklch(0 0 0 / 0.22);
  transition: transform 130ms ease, background-color 130ms ease, box-shadow 130ms ease, padding 130ms ease;
}

.pin[data-sev="error"] {
  background: var(--coral);
}

.pin[data-sev="warning"] {
  background: oklch(0.72 0.15 70);
}

.pin[data-sev="info"] {
  background: var(--cobalt);
}

.pin .pin-dot {
  display: none;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex-shrink: 0;
}

.pin .pin-dot[data-sev="error"] {
  background: var(--coral);
}

.pin .pin-dot[data-sev="warning"] {
  background: oklch(0.72 0.15 70);
}

.pin .pin-dot[data-sev="info"] {
  background: var(--cobalt);
}

.pin .pin-text {
  display: none;
}

.pin.is-pill,
.pin:hover,
.pin.is-active {
  width: auto;
  height: 22px;
  padding: 0 8px;
  border: 1px solid oklch(1 0 0 / 0.14);
  background: var(--dock-bg);
  color: var(--dock-fg);
  box-shadow: 0 3px 10px oklch(0 0 0 / 0.26);
  z-index: 3;
}

.pin.is-pill .pin-dot,
.pin:hover .pin-dot,
.pin.is-active .pin-dot {
  display: inline-block;
}

.pin.is-pill .pin-text,
.pin:hover .pin-text,
.pin.is-active .pin-text {
  display: inline;
}

.pin:hover {
  transform: translateY(-1px);
}

.pin.is-active {
  box-shadow: 0 0 0 2.5px var(--cobalt), 0 4px 12px oklch(0 0 0 / 0.28);
  z-index: 4;
}

.pin:focus-visible {
  outline: 2px solid var(--cobalt);
  outline-offset: 2px;
}

.hover-label {
  position: fixed;
  z-index: 2147483643;
  pointer-events: none;
  display: none;
  max-width: min(300px, calc(100vw - 16px));
  padding: 4px 9px;
  border-radius: 8px;
  background: var(--dock-bg);
  color: var(--dock-fg);
  border: 1px solid var(--dock-border);
  box-shadow: 0 4px 14px oklch(0 0 0 / 0.24);
  font-size: 11.5px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.popover {
  position: fixed;
  z-index: 2147483644;
  pointer-events: auto;
  display: none;
  flex-direction: column;
  width: min(392px, calc(100vw - 24px));
  max-height: min(480px, calc(100vh - 88px));
  background: var(--sheet-bg);
  color: var(--ink);
  border: 0;
  border-radius: 16px;
  box-shadow: var(--sheet-shadow);
  overflow: hidden;
}

.popover.is-open {
  display: flex;
}

.drawer {
  position: fixed;
  right: 14px;
  bottom: 62px;
  z-index: 2147483645;
  pointer-events: auto;
  display: none;
  flex-direction: column;
  width: min(420px, calc(100vw - 24px));
  max-height: min(540px, calc(100vh - 88px));
  background: var(--sheet-bg);
  color: var(--ink);
  border: 0;
  border-radius: 16px;
  box-shadow: var(--sheet-shadow);
  overflow: hidden;
}

.drawer.is-open {
  display: flex;
}

.sheet-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  padding: 14px 16px 12px;
  border-bottom: 1px solid var(--hairline);
}

.sheet-title-wrap {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.sheet-title {
  font-size: 13.5px;
  font-weight: 650;
  letter-spacing: -0.01em;
  color: var(--ink);
  word-break: break-word;
}

.sheet-title.is-mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12.5px;
}

.sheet-meta {
  font-size: 12px;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}

.sheet-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.icon-btn {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--muted);
  width: 28px;
  height: 28px;
  padding: 0;
  border-radius: 8px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  transition: background-color 120ms ease, color 120ms ease;
}

.icon-btn:hover {
  background: var(--row-hover);
  color: var(--ink);
}

.icon-btn:disabled {
  opacity: 0.45;
  cursor: default;
}

.icon-btn:focus-visible {
  outline: 2px solid var(--cobalt);
  outline-offset: 2px;
}

.filter-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
  padding: 8px 14px;
  border-bottom: 1px solid var(--hairline);
  background: oklch(0.985 0.002 255);
}

.filter-pill {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--muted);
  border-radius: 999px;
  height: 26px;
  padding: 0 9px;
  font-family: inherit;
  font-size: 11.5px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  transition: background-color 120ms ease, color 120ms ease;
}

.filter-pill:hover {
  background: oklch(0 0 0 / 0.045);
  color: var(--ink);
}

.filter-pill[aria-pressed="true"] {
  background: var(--cobalt-soft);
  color: var(--cobalt-fg);
}

.filter-pill:focus-visible {
  outline: 2px solid var(--cobalt);
  outline-offset: 2px;
}

.filter-count {
  font-size: 10.5px;
  opacity: 0.78;
}

.sheet-body {
  overflow-y: auto;
  display: flex;
  flex-direction: column;
}

.section-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 16px 6px;
  background: oklch(0.99 0.002 255);
  border-bottom: 1px solid var(--hairline);
}

.section-label {
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--subtle);
  font-variant-numeric: tabular-nums;
}

.link-btn {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--cobalt-fg);
  font-family: inherit;
  font-size: 11.5px;
  font-weight: 600;
  padding: 2px 6px;
  border-radius: 6px;
  cursor: pointer;
}

.link-btn:hover {
  background: var(--cobalt-soft);
}

.finding-row {
  display: grid;
  grid-template-columns: 28px minmax(0, 1fr);
  gap: 11px;
  align-items: start;
  padding: 12px 16px;
  border-bottom: 1px solid var(--hairline);
  background: transparent;
  transition: background-color 110ms ease;
}

.finding-row:last-child {
  border-bottom: 0;
}

.finding-row:hover {
  background: var(--row-hover);
}

.finding-row-btn {
  appearance: none;
  width: 100%;
  border: 0;
  border-bottom: 1px solid var(--hairline);
  text-align: left;
  font-family: inherit;
  cursor: pointer;
}

.finding-row-btn:last-child {
  border-bottom: 0;
}

.sev-tile {
  width: 28px;
  height: 28px;
  border-radius: 8px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  font-size: 11.5px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

.sev-tile[data-sev="error"] {
  background: var(--coral-soft);
  color: var(--coral-fg);
}

.sev-tile[data-sev="warning"] {
  background: var(--amber-soft);
  color: var(--amber-fg);
}

.sev-tile[data-sev="info"] {
  background: var(--cobalt-soft);
  color: var(--cobalt-fg);
}

.finding-main {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.finding-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
  font-size: 11px;
  color: var(--subtle);
}

.meta-cat {
  font-weight: 600;
  color: var(--muted);
}

.meta-rule {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 10.5px;
  color: var(--subtle);
  word-break: break-all;
}

.finding-headline {
  font-size: 13px;
  font-weight: 600;
  line-height: 1.35;
  color: var(--ink);
  word-break: break-word;
}

.finding-msg {
  font-size: 12.5px;
  line-height: 1.45;
  color: var(--muted);
  word-break: break-word;
}

.group-note {
  margin-top: 2px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--cobalt-fg);
}

.loc-pill {
  appearance: none;
  border: 0;
  margin-top: 4px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11px;
  color: var(--muted);
  background: var(--pill-bg);
  border-radius: 6px;
  padding: 2px 7px;
  width: fit-content;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.loc-pill.is-clickable {
  cursor: pointer;
  color: var(--cobalt-fg);
  background: var(--cobalt-soft);
  transition: background-color 110ms ease, color 110ms ease;
}

.loc-pill.is-clickable:hover {
  background: oklch(0.90 0.06 258);
}

.loc-pill.is-clickable:focus-visible {
  outline: 2px solid var(--cobalt);
  outline-offset: 1px;
}

.snippet {
  margin: 5px 0 0;
  padding: 8px 10px;
  border-radius: 8px;
  border: 0;
  background: var(--snippet-bg);
  color: var(--ink);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11px;
  line-height: 1.45;
  overflow-x: auto;
  white-space: pre;
}

.empty-state {
  padding: 22px 16px;
  text-align: center;
  color: var(--muted);
  font-size: 12.5px;
}

.drawer-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 16px;
  border-top: 1px solid var(--hairline);
  background: oklch(0.988 0.002 255);
  font-size: 11.5px;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}

.dock {
  position: fixed;
  right: 14px;
  bottom: 14px;
  z-index: 2147483646;
  pointer-events: auto;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 5px 6px;
  border-radius: 999px;
  background: var(--dock-bg);
  color: var(--dock-fg);
  border: 1px solid var(--dock-border);
  box-shadow: var(--dock-shadow);
}

.dock-btn {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--dock-fg);
  border-radius: 999px;
  height: 28px;
  padding: 0 10px;
  font-family: inherit;
  font-size: 12px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  white-space: nowrap;
  transition: background-color 120ms ease, color 120ms ease;
}

.dock-btn:hover {
  background: var(--dock-hover);
}

.dock-btn[data-muted="true"] {
  color: var(--dock-muted);
}

.dock-btn[data-active-accent="true"] {
  background: var(--cobalt);
  color: oklch(0.995 0.002 255);
}

.dock-btn[data-active-soft="true"] {
  background: oklch(1 0 0 / 0.14);
  color: var(--dock-fg);
}

.dock-btn:focus-visible {
  outline: 2px solid oklch(0.75 0.14 258);
  outline-offset: 2px;
}

.dock-sep {
  width: 1px;
  height: 14px;
  background: var(--dock-sep);
  margin: 0 1px;
}

.dock-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--dock-muted);
  flex-shrink: 0;
}

.dock-dot[data-sev="error"] {
  background: var(--coral);
}

.dock-dot[data-sev="warning"] {
  background: var(--amber);
}

.dock-dot[data-sev="info"] {
  background: var(--cobalt);
}

.dock-dot[data-sev="ok"] {
  background: var(--emerald);
}

.dock-dot[data-sev="off"] {
  background: oklch(0.52 0.01 255);
}
`;

interface SvgShapeSpec {
  tag?: string;
  [attr: string]: string | undefined;
}

interface MappedPin {
  element: Element;
  findings: InspectorFinding[];
  severity: FindingSeverity;
  index: number;
}

interface CombinedEntry {
  finding: InspectorFinding;
  element: Element | null;
}

function createSvgIcon(
  doc: Document,
  paths: SvgShapeSpec[],
  { size = 15, strokeWidth = 1.8 } = {},
): SVGSVGElement {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('viewBox', '0 0 20 20');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', String(strokeWidth));
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  for (const spec of paths) {
    const el = doc.createElementNS(SVG_NS, spec.tag || 'path');
    for (const [k, v] of Object.entries(spec)) {
      if (k !== 'tag' && v !== undefined) el.setAttribute(k, v);
    }
    svg.append(el);
  }
  return svg;
}

function createSeverityIcon(doc: Document, severity: FindingSeverity): SVGSVGElement {
  if (severity === 'error') {
    return createSvgIcon(doc, [
      { tag: 'circle', cx: '10', cy: '10', r: '7.5' },
      { d: 'M10 6.5v4.2' },
      { tag: 'circle', cx: '10', cy: '13.6', r: '0.7', fill: 'currentColor', stroke: 'none' },
    ]);
  }
  if (severity === 'warning') {
    return createSvgIcon(doc, [
      { d: 'M10 3.2L17.4 16H2.6L10 3.2z' },
      { d: 'M10 8v3.6' },
      { tag: 'circle', cx: '10', cy: '14', r: '0.7', fill: 'currentColor', stroke: 'none' },
    ]);
  }
  return createSvgIcon(doc, [
    { tag: 'circle', cx: '10', cy: '10', r: '7.5' },
    { d: 'M10 9.2v4.3' },
    { tag: 'circle', cx: '10', cy: '6.6', r: '0.7', fill: 'currentColor', stroke: 'none' },
  ]);
}

function createInspectIcon(doc: Document): SVGSVGElement {
  return createSvgIcon(
    doc,
    [
      { tag: 'circle', cx: '10', cy: '10', r: '5.5' },
      { d: 'M10 2.5v2.5M10 15v2.5M2.5 10h2.5M15 10h2.5' },
    ],
    { size: 14, strokeWidth: 1.9 },
  );
}

function createRefreshIcon(doc: Document): SVGSVGElement {
  return createSvgIcon(
    doc,
    [
      { d: 'M16.2 10a6.2 6.2 0 1 1-1.5-4.1' },
      { d: 'M16.2 3.8v3h-3' },
    ],
    { size: 15, strokeWidth: 1.8 },
  );
}

function createCloseIcon(doc: Document): SVGSVGElement {
  return createSvgIcon(doc, [{ d: 'M5.5 5.5l9 9M14.5 5.5l-9 9' }], {
    size: 14,
    strokeWidth: 1.9,
  });
}

function isElement(node: unknown): node is Element {
  return Boolean(node && typeof node === 'object' && (node as Node).nodeType === 1);
}

function isShadowRoot(node: unknown): node is ShadowRoot {
  return Boolean(node && typeof node === 'object' && (node as Node).nodeType === 11);
}

function isInspectorNode(node: EventTarget | Node | null, host: Element | null): boolean {
  if (!host) return false;
  let cur: Node | null = node && typeof node === 'object' && 'nodeType' in node ? node : null;
  while (cur) {
    if (cur === host) return true;
    cur = cur.parentNode || (isShadowRoot(cur) ? cur.host : null);
  }
  return false;
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function isRectInViewport(rect: DOMRect | null | undefined, vw: number, vh: number): boolean {
  if (!rect || (rect.width <= 0 && rect.height <= 0)) return false;
  return rect.bottom > 0 && rect.right > 0 && rect.top < vh && rect.left < vw;
}

function isElementVisible(el: Element | null, win: Window | null, host: Element | null): el is Element {
  if (!isElement(el) || !el.isConnected || isInspectorNode(el, host) || !win) return false;
  let rect: DOMRect;
  let style: CSSStyleDeclaration;
  try {
    rect = el.getBoundingClientRect();
    style = win.getComputedStyle(el);
  } catch {
    return false;
  }
  if (!rect || rect.width <= 0 || rect.height <= 0) return false;
  if (style.display === 'none' || style.visibility === 'hidden') return false;
  if (Number.parseFloat(style.opacity || '1') === 0) return false;
  return true;
}

function normalizePathname(rawPath: string | null | undefined): string {
  if (!rawPath || typeof rawPath !== 'string') return '/';
  let p = rawPath.trim();
  if (p === '/app' || p === '/app/') {
    p = '/';
  } else if (p.startsWith('/app/')) {
    p = p.slice(4) || '/';
  }
  if (!p.startsWith('/')) p = `/${p}`;
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  return p.toLowerCase();
}

function findingMatchesCurrentRoute(
  findingRoute: string | null | undefined,
  win: Window | null,
): boolean {
  if (!findingRoute || typeof findingRoute !== 'string' || !findingRoute.trim()) return true;
  const currentPath = normalizePathname(win?.location?.pathname || '/');
  const trimmed = findingRoute.trim();
  const parenMatch = /^([^\s(]+)(?:\s*\(([^)]+)\))?/.exec(trimmed);
  if (!parenMatch) return true;
  const basePath = normalizePathname(parenMatch[1]);
  if (basePath === currentPath) return true;
  const label = (parenMatch[2] || '').trim().toLowerCase();
  if (label && /^[a-z0-9/_-]+$/.test(label)) {
    const labelPath = normalizePathname(label);
    if (currentPath === labelPath || currentPath.endsWith(`/${label}`)) return true;
  }
  return false;
}

function formatElementLabel(el: Element | null): string {
  if (!isElement(el)) return 'element';
  const tag = String(el.tagName || 'el').toLowerCase();
  const id = el.id ? `#${el.id}` : '';
  let cls = '';
  if (typeof el.className === 'string' && el.className.trim()) {
    const tokens = el.className.trim().split(/\s+/).slice(0, 2);
    if (tokens.length) cls = `.${tokens.join('.')}`;
  }
  return `${tag}${id}${cls}`;
}

function generalizeSelector(el: Element | null): string {
  if (!isElement(el)) return 'unknown';
  const tag = String(el.tagName || 'el').toLowerCase();
  if (typeof el.className === 'string' && el.className.trim()) {
    const tokens = el.className
      .trim()
      .split(/\s+/)
      .filter((t) => t && !/^\d+$/.test(t))
      .slice(0, 2);
    if (tokens.length) return `${tag}.${tokens.join('.')}`;
  }
  const role = el.getAttribute('role');
  if (role) return `${tag}[role="${role}"]`;
  return tag;
}

function querySelectorDeep(rootDoc: Document, selector: string, host: Element | null): Element[] {
  if (!rootDoc || !selector || typeof selector !== 'string') return [];
  const parts = selector
    .split(/\s*>>>\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!parts.length) return [];

  let roots: (Document | ShadowRoot | Element)[] = [rootDoc];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    const next: (ShadowRoot | Element)[] = [];
    for (const r of roots) {
      let matches: Element[] = [];
      try {
        matches = Array.from(r.querySelectorAll(part));
      } catch {
        continue;
      }
      for (const el of matches) {
        if (!isElement(el) || isInspectorNode(el, host)) continue;
        if (i < parts.length - 1) {
          if (isShadowRoot(el.shadowRoot)) {
            next.push(el.shadowRoot);
          }
        } else {
          next.push(el);
        }
      }
    }
    roots = next;
    if (!roots.length) break;
  }
  return roots.filter(isElement);
}

function extractHeuristicElements(
  doc: Document,
  win: Window,
  finding: InspectorFinding,
  host: Element | null,
): Element[] {
  const candidates: Element[] = [];
  const seen = new Set<Element>();
  const add = (el: Element | null) => {
    if (!isElementVisible(el, win, host) || seen.has(el)) return;
    if (candidates.length >= MAX_ELEMENTS_PER_FINDING) return;
    seen.add(el);
    candidates.push(el);
  };

  // 1. Exact selectors (from axe or CSS parser)
  if (Array.isArray(finding.selectors)) {
    for (const sel of finding.selectors) {
      for (const el of querySelectorDeep(doc, sel, host)) {
        add(el);
      }
    }
    if (candidates.length) return candidates;
  }

  const text = `${finding.html_hint || ''}\n${finding.snippet || ''}`;
  if (!text.trim()) return [];

  // 2. Explicit id="..."
  const idMatch = /\bid\s*=\s*["']([A-Za-z_][\w:-]{1,60})["']/.exec(text);
  if (idMatch) {
    const el = doc.getElementById(idMatch[1]);
    if (el) add(el);
    if (candidates.length) return candidates;
  }

  // 3. data-testid / aria-label / name
  for (const attr of ['data-testid', 'aria-label', 'name']) {
    const re = new RegExp(`\\b${attr}\\s*=\\s*["']([^"']{2,80})["']`);
    const m = re.exec(text);
    if (m) {
      const escaped = m[1].replace(/["\\]/g, '\\$&');
      for (const el of querySelectorDeep(doc, `[${attr}="${escaped}"]`, host)) {
        add(el);
      }
      if (candidates.length) return candidates;
    }
  }

  // 4. class / className tokens (tag-qualified when snippet includes tag, skip ubiquitous classes)
  const taggedClsMatch =
    /<([a-z][a-z0-9-]*)\b[^>]*\bclass(?:Name)?\s*=\s*["']([^"']+)["']/i.exec(text);
  const clsMatch = taggedClsMatch || /\bclass(?:Name)?\s*=\s*["']([^"']+)["']/.exec(text);
  if (clsMatch) {
    const requiredTag = taggedClsMatch ? taggedClsMatch[1].toLowerCase() : '';
    const rawClasses = taggedClsMatch ? taggedClsMatch[2] : clsMatch[1];
    const tokens = rawClasses
      .trim()
      .split(/\s+/)
      .filter((t) => t.length >= 3 && /^[A-Za-z_-][\w-]*$/.test(t) && !GENERIC_CLASSES.has(t));
    if (tokens.length) {
      const prefix = requiredTag || '';
      const selector = `${prefix}${tokens
        .slice(0, 3)
        .map((t) => `.${t}`)
        .join('')}`;
      let visibleMatches = querySelectorDeep(doc, selector, host).filter((el) =>
        isElementVisible(el, win, host),
      );
      if (!visibleMatches.length && tokens.length > 1) {
        visibleMatches = querySelectorDeep(doc, `${prefix}.${tokens[0]}`, host).filter((el) =>
          isElementVisible(el, win, host),
        );
      }
      if (visibleMatches.length > 0 && visibleMatches.length <= MAX_CLASS_MATCHES) {
        visibleMatches.forEach(add);
        if (candidates.length) return candidates;
      }
    }
  }

  // 5. Tag + text content from HTML/JSX snippet
  const tagTextMatch = /<([a-z][a-z0-9-]*)\b[^>]*>([^<{]{2,60})<\/\1>/i.exec(text);
  if (tagTextMatch) {
    const tag = tagTextMatch[1].toLowerCase();
    const expectedText = tagTextMatch[2].trim().toLowerCase();
    for (const el of querySelectorDeep(doc, tag, host)) {
      const actual = (el.textContent || '').trim().toLowerCase();
      if (actual && (actual === expectedText || actual.includes(expectedText))) {
        add(el);
      }
    }
    if (candidates.length) return candidates;
  }

  // 6. Specific <img src="..."> match
  const imgSrc = /<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/i.exec(text);
  if (imgSrc) {
    const needle = imgSrc[1].split('/').pop() || imgSrc[1];
    for (const el of querySelectorDeep(doc, 'img', host)) {
      const src = el.getAttribute('src') || '';
      if (src.includes(needle)) add(el);
    }
    if (candidates.length) return candidates;
  }

  return candidates;
}

function hasAccessibleName(doc: Document, el: Element): boolean {
  const ariaLabel = (el.getAttribute('aria-label') || '').trim();
  if (ariaLabel) return true;
  const labelledBy = (el.getAttribute('aria-labelledby') || '').trim();
  if (labelledBy) {
    const parts = labelledBy.split(/\s+/);
    if (parts.some((id) => doc.getElementById(id)?.textContent?.trim())) return true;
  }
  if ((el.getAttribute('title') || '').trim()) return true;
  const tag = String(el.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'select' || tag === 'textarea') {
    if ((el.getAttribute('placeholder') || '').trim()) return true;
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (type === 'hidden' || type === 'submit' || type === 'button' || type === 'reset') {
      return true;
    }
    if (el.id) {
      const escaped = el.id.replace(/["\\]/g, '\\$&');
      if (doc.querySelector(`label[for="${escaped}"]`)) return true;
    }
    if (el.closest('label')) return true;
    return false;
  }
  if ((el.textContent || '').trim()) return true;
  const img = el.querySelector('img[alt]');
  if (img && (img.getAttribute('alt') || '').trim()) return true;
  const svgTitle = el.querySelector('svg title');
  if (svgTitle && (svgTitle.textContent || '').trim()) return true;
  return false;
}

function runLiveDomChecks(doc: Document, win: Window, host: Element | null): CombinedEntry[] {
  const results: CombinedEntry[] = [];
  if (!doc || !win || !doc.body) return results;

  // Counts emitted findings per rule, so the cap skips a rule only after it has reported
  // MAX_RUNTIME_FINDINGS_PER_RULE findings, not after that many candidates were checked.
  const counts: Record<string, number> = {};
  const canAdd = (rule: string): boolean => (counts[rule] || 0) < MAX_RUNTIME_FINDINGS_PER_RULE;

  const pushRuntime = (
    ruleId: string,
    severity: FindingSeverity,
    title: string,
    message: string,
    el: Element | null,
  ) => {
    counts[ruleId] = (counts[ruleId] || 0) + 1;
    const idx = results.length;
    results.push({
      finding: {
        id: `run-${ruleId}-${idx}`,
        category: 'runtime',
        severity,
        rule_id: `runtime/${ruleId}`,
        title,
        message,
        file_path: null,
        line: null,
        column: null,
        snippet: el ? String(el.outerHTML || '').slice(0, 180) : null,
        selectors: el ? [formatElementLabel(el)] : [],
        html_hint: el ? String(el.outerHTML || '').slice(0, 180) : null,
        route: win.location?.pathname || '/',
        source: 'runtime',
      },
      element: el || null,
    });
  };

  const docEl = doc.documentElement;
  const vw = docEl.clientWidth || win.innerWidth || 0;
  const hasDocOverflow = docEl.scrollWidth > vw + 2;

  // 1. Check stylesheets for hardcoded root pixel font-size
  try {
    let foundRootPx = false;
    for (const sheet of Array.from(doc.styleSheets || [])) {
      let rules: CSSRuleList;
      try {
        rules = sheet.cssRules;
      } catch {
        continue;
      }
      if (!rules) continue;
      for (const rule of Array.from(rules)) {
        const styleRule = rule as CSSStyleRule;
        if (!styleRule.selectorText || !styleRule.style) continue;
        const sels = styleRule.selectorText.split(',').map((s) => s.trim().toLowerCase());
        if (sels.includes('html') || sels.includes(':root')) {
          const fs = styleRule.style.getPropertyValue('font-size').trim();
          if (/^\d+(?:\.\d+)?px$/i.test(fs)) {
            foundRootPx = true;
            pushRuntime(
              'hardcoded-root-font-size',
              'info',
              'Hardcoded root pixel font size',
              `Root stylesheet sets font-size: ${fs}, which overrides the user's browser default font size. Prefer rem or percentage units.`,
              doc.body,
            );
            break;
          }
        }
      }
      if (foundRootPx) break;
    }
  } catch {
    // Ignore stylesheet inspection errors.
  }

  // Walk visible elements once
  const allElements = Array.from(doc.body.querySelectorAll('*'));
  for (const el of allElements) {
    if (!isElement(el) || isInspectorNode(el, host)) continue;
    const tag = String(el.tagName || '').toLowerCase();
    if (tag === 'script' || tag === 'style' || tag === 'link' || tag === 'meta') continue;

    let rect: DOMRect;
    let style: CSSStyleDeclaration;
    try {
      rect = el.getBoundingClientRect();
      style = win.getComputedStyle(el);
    } catch {
      continue;
    }
    if (style.display === 'none' || style.visibility === 'hidden') continue;
    const isVisible = rect.width > 0 && rect.height > 0;

    // 2. Sticky element with overflow ancestor
    if (style.position === 'sticky' && isVisible && canAdd('sticky-overflow-ancestor')) {
      let parent = el.parentElement;
      while (parent && parent !== doc.body && parent !== docEl) {
        const pStyle = win.getComputedStyle(parent);
        const ov = `${pStyle.overflow} ${pStyle.overflowX} ${pStyle.overflowY}`;
        if (/\b(hidden|scroll|auto)\b/.test(ov)) {
          pushRuntime(
            'sticky-overflow-ancestor',
            'warning',
            'Sticky element clipped by overflow ancestor',
            `This sticky element sits inside ${formatElementLabel(parent)} with overflow clipping, which prevents position: sticky from sticking. Use overflow: clip or move the sticky container.`,
            el,
          );
          break;
        }
        parent = parent.parentElement;
      }
    }

    // 3. Horizontal overflow
    if (
      hasDocOverflow &&
      isVisible &&
      rect.right > vw + 2 &&
      rect.width > 24 &&
      canAdd('horizontal-overflow')
    ) {
      pushRuntime(
        'horizontal-overflow',
        'error',
        'Element overflows viewport horizontally',
        `Extends ${Math.round(rect.right - vw)}px past the right edge of the ${vw}px viewport, causing horizontal page scroll.`,
        el,
      );
    }

    // 4. Responsive table
    if (tag === 'table' && isVisible && canAdd('responsive-table')) {
      const parent = el.parentElement;
      if (parent) {
        const pRect = parent.getBoundingClientRect();
        const pStyle = win.getComputedStyle(parent);
        if (rect.width > pRect.width + 4 && !['auto', 'scroll'].includes(pStyle.overflowX)) {
          pushRuntime(
            'responsive-table',
            'warning',
            'Wide table lacks horizontal scroll container',
            `Table is ${Math.round(rect.width)}px wide inside a ${Math.round(pRect.width)}px container without overflow-x: auto.`,
            el,
          );
        }
      }
    }

    // 5. Image missing alt
    if (
      tag === 'img' &&
      isVisible &&
      !el.hasAttribute('alt') &&
      el.getAttribute('role') !== 'presentation' &&
      el.getAttribute('aria-hidden') !== 'true' &&
      canAdd('img-missing-alt')
    ) {
      pushRuntime(
        'img-missing-alt',
        'error',
        'Image missing alt attribute',
        'Add descriptive alt text for meaningful images, or alt="" for purely decorative images.',
        el,
      );
    }

    // 6. Unlabeled interactive control
    if (
      isVisible &&
      (tag === 'button' ||
        tag === 'a' ||
        tag === 'input' ||
        tag === 'select' ||
        tag === 'textarea') &&
      el.getAttribute('aria-hidden') !== 'true' &&
      !hasAccessibleName(doc, el) &&
      canAdd('unlabeled-control')
    ) {
      pushRuntime(
        'unlabeled-control',
        'warning',
        `Unlabeled ${tag} control`,
        `This <${tag}> has no visible label, text, or aria-label for screen readers and keyboard users.`,
        el,
      );
    }

    // 7. Clickable non-semantic div/span
    if (
      isVisible &&
      (tag === 'div' || tag === 'span') &&
      !el.getAttribute('role') &&
      !el.closest('button, a, label') &&
      (el.hasAttribute('onclick') ||
        (style.cursor === 'pointer' && el.children.length <= 2) ||
        el.hasAttribute('tabindex')) &&
      canAdd('clickable-non-semantic')
    ) {
      pushRuntime(
        'clickable-non-semantic',
        'warning',
        `Clickable non-semantic <${tag}>`,
        `Uses a <${tag}> as an interactive control without a semantic <button>/<a> element or ARIA role.`,
        el,
      );
    }
  }

  return results;
}

/**
 * Creates a controller that mounts and manages a Shadow-DOM visual inspector overlay
 * inside a same-origin preview iframe.
 */
export function createVisualInspectorController({
  frameEl,
  hostId = DEFAULT_INSPECTOR_HOST_ID,
  label = DEFAULT_INSPECTOR_LABEL,
  categories,
  onStateChange = () => {},
  onRefreshRequested = () => {},
  onOpenFile = null,
}: VisualInspectorOptions): VisualInspectorController {
  const resolvedHostId = typeof hostId === 'string' && hostId.trim() ? hostId.trim() : DEFAULT_INSPECTOR_HOST_ID;
  const resolvedLabel = typeof label === 'string' && label.trim() ? label.trim() : DEFAULT_INSPECTOR_LABEL;
  const normalizedCategories = normalizeInspectorCategories(categories);
  const categoryOrder = ['all', ...normalizedCategories.map((c) => c.id)];
  const categoryLabels: Record<string, string> = { all: 'All' };
  for (const cat of normalizedCategories) {
    categoryLabels[cat.id] = cat.label;
  }

  let doc: Document | null = null;
  let win: Window | null = null;
  let hostEl: HTMLDivElement | null = null;
  let shadow: ShadowRoot | null = null;
  let mutationObserver: MutationObserver | null = null;
  let mutationTimer: ReturnType<typeof setTimeout> | null = null;
  // When the pending recomputation's first mutation came (Date.now()).
  let mutationFirstAt = 0;
  let rafId: number | null = null;

  let enabled = true;
  let inspectMode = false;
  let drawerOpen = false;
  let showAllPins = false;
  let showAllUnmapped = false;
  let loading = false;
  let activeCategory = 'all';

  let backendFindings: InspectorFinding[] = [];
  // Every element findings map to; the drawer lists these.
  let allMappedPins: MappedPin[] = [];
  // The pins the pin layer may draw (capped), and how many it drew on its last render.
  let mappedPins: MappedPin[] = [];
  let renderedPinCount = 0;
  let unmappedFindings: InspectorFinding[] = [];
  let allActiveFindings: InspectorFinding[] = [];
  let categoryCounts: Record<string, number> = {};
  let groupCounts = new Map<string, number>();

  let selectedElement: Element | null = null;
  let hoveredElement: Element | null = null;
  let popoverEl: HTMLElement | null = null;
  let drawerEl: HTMLElement | null = null;
  let dockEl: HTMLDivElement | null = null;
  let pinsLayerEl: HTMLDivElement | null = null;
  let hlBoxEl: HTMLDivElement | null = null;
  let hoverLabelEl: HTMLDivElement | null = null;
  let drawerMetaEl: HTMLElement | null = null;
  let savedCursor: { value: string; priority: string } | null = null;

  function buildState(): VisualInspectorState {
    let errorCount = 0;
    let warningCount = 0;
    for (const f of allActiveFindings) {
      if (f.severity === 'error') errorCount += 1;
      else if (f.severity === 'warning') warningCount += 1;
    }
    return {
      enabled,
      inspectMode,
      drawerOpen,
      activeCategory,
      loading,
      totalCount: allActiveFindings.length,
      mappedCount: renderedPinCount,
      totalMappedCount: allMappedPins.length,
      unmappedCount: unmappedFindings.length,
      errorCount,
      warningCount,
    };
  }

  function emitState(): void {
    onStateChange(buildState());
  }

  function categoryMatches(finding: InspectorFinding): boolean {
    return activeCategory === 'all' || finding.category === activeCategory;
  }

  function computeFindingsAndPins(): void {
    if (!doc || !win) return;

    const runtimeEntries = runLiveDomChecks(doc, win, hostEl);
    const routeFilteredBackend = backendFindings.filter((f) =>
      findingMatchesCurrentRoute(f.route, win),
    );
    const combined: CombinedEntry[] = [
      ...routeFilteredBackend.map((f) => ({ finding: f, element: null })),
      ...runtimeEntries,
    ];

    allActiveFindings = combined.map((c) => c.finding);
    categoryCounts = { all: allActiveFindings.length };
    for (const f of allActiveFindings) {
      categoryCounts[f.category] = (categoryCounts[f.category] || 0) + 1;
    }

    const byElement = new Map<Element, InspectorFinding[]>();
    const unmapped: InspectorFinding[] = [];
    const seenUnmapped = new Set<string>();
    const groupMap = new Map<string, Set<Element>>();

    for (const entry of combined) {
      const f = entry.finding;
      if (!categoryMatches(f)) continue;

      let matchedEls: Element[] = [];
      if (entry.element) {
        if (isElementVisible(entry.element, win, hostEl)) {
          matchedEls = [entry.element];
        }
      } else {
        matchedEls = extractHeuristicElements(doc, win, f, hostEl);
      }

      if (!matchedEls.length) {
        const uKey = `${f.category}::${f.rule_id}::${f.file_path || ''}::${f.line || ''}::${f.message}`;
        if (!seenUnmapped.has(uKey)) {
          seenUnmapped.add(uKey);
          unmapped.push(f);
        }
        continue;
      }

      for (const el of matchedEls) {
        if (!isElementVisible(el, win, hostEl)) continue;
        let list = byElement.get(el);
        if (!list) {
          list = [];
          byElement.set(el, list);
        }
        const dupKey = `${f.category}::${f.rule_id}::${f.message}`;
        if (
          !list.some(
            (existing) =>
              existing.id === f.id ||
              `${existing.category}::${existing.rule_id}::${existing.message}` === dupKey,
          )
        ) {
          list.push(f);
        }
        const gKey = `${f.rule_id}::${generalizeSelector(el)}`;
        let elSet = groupMap.get(gKey);
        if (!elSet) {
          elSet = new Set();
          groupMap.set(gKey, elSet);
        }
        elSet.add(el);
      }
    }

    groupCounts = new Map();
    for (const [k, elSet] of groupMap.entries()) {
      groupCounts.set(k, elSet.size);
    }

    const pins: Omit<MappedPin, 'index'>[] = [];
    for (const [el, findings] of byElement.entries()) {
      findings.sort((a, b) => (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9));
      pins.push({
        element: el,
        findings,
        severity: findings[0]?.severity || 'info',
      });
    }

    pins.sort((a, b) => {
      const sevDiff = (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9);
      if (sevDiff !== 0) return sevDiff;
      return b.findings.length - a.findings.length;
    });

    allMappedPins = pins.map((pin, idx) => ({
      ...pin,
      index: idx + 1,
    }));
    updatePinSelection();
    unmappedFindings = unmapped;

    renderDock();
    renderPins();
    if (drawerOpen) renderDrawer();
    if (selectedElement && popoverEl?.classList.contains('is-open')) {
      renderPopoverForElement(selectedElement);
    }
    emitState();
  }

  // MAX_VISIBLE_PINS bounds the pin layer only; the drawer still lists every mapped element.
  function updatePinSelection(): void {
    mappedPins = allMappedPins.slice(0, showAllPins ? MAX_VISIBLE_PINS : DEFAULT_PIN_LIMIT);
  }

  function pinnedSummaryText(): string {
    const onPage = allMappedPins.length;
    return `${renderedPinCount} pinned · ${onPage} on page · ${unmappedFindings.length} file & page`;
  }

  function setRenderedPinCount(next: number): void {
    if (next === renderedPinCount) return;
    renderedPinCount = next;
    if (drawerMetaEl) drawerMetaEl.textContent = pinnedSummaryText();
    emitState();
  }

  function positionHighlight(
    el: Element | null,
    { selected = false, labelText = '' } = {},
  ): void {
    if (!hlBoxEl || !hoverLabelEl || !win) return;
    if (!el || !el.isConnected) {
      hlBoxEl.style.display = 'none';
      hoverLabelEl.style.display = 'none';
      return;
    }
    const rect = el.getBoundingClientRect();
    const vw = win.innerWidth || 0;
    const vh = win.innerHeight || 0;
    if (!isRectInViewport(rect, vw, vh)) {
      hlBoxEl.style.display = 'none';
      hoverLabelEl.style.display = 'none';
      return;
    }

    hlBoxEl.style.display = 'block';
    hlBoxEl.classList.toggle('is-selected', selected);
    hlBoxEl.style.left = `${rect.left}px`;
    hlBoxEl.style.top = `${rect.top}px`;
    hlBoxEl.style.width = `${rect.width}px`;
    hlBoxEl.style.height = `${rect.height}px`;

    if (labelText) {
      hoverLabelEl.style.display = 'block';
      hoverLabelEl.textContent = labelText;
      const lblW = hoverLabelEl.offsetWidth || 160;
      const lblH = hoverLabelEl.offsetHeight || 24;
      const left = clamp(
        rect.left,
        VIEWPORT_MARGIN,
        Math.max(VIEWPORT_MARGIN, vw - lblW - VIEWPORT_MARGIN),
      );
      const top =
        rect.top - lblH - 6 >= VIEWPORT_MARGIN
          ? rect.top - lblH - 6
          : clamp(
              rect.bottom + 6,
              VIEWPORT_MARGIN,
              Math.max(VIEWPORT_MARGIN, vh - lblH - VIEWPORT_MARGIN),
            );
      hoverLabelEl.style.left = `${left}px`;
      hoverLabelEl.style.top = `${top}px`;
    } else {
      hoverLabelEl.style.display = 'none';
    }
  }

  function renderPins(): void {
    if (!pinsLayerEl || !win || !doc) {
      setRenderedPinCount(0);
      return;
    }
    pinsLayerEl.textContent = '';
    if (!enabled) {
      setRenderedPinCount(0);
      return;
    }

    const vw = win.innerWidth || 0;
    const vh = win.innerHeight || 0;
    const dockRect = dockEl ? dockEl.getBoundingClientRect() : null;
    const dockBox =
      dockRect && dockRect.width > 0 && dockRect.height > 0
        ? {
            left: dockRect.left - DOCK_EXCLUSION_PAD,
            top: dockRect.top - DOCK_EXCLUSION_PAD,
            right: dockRect.right + DOCK_EXCLUSION_PAD,
            bottom: dockRect.bottom + DOCK_EXCLUSION_PAD,
          }
        : null;

    const overlapsDock = (cx: number, cy: number): boolean => {
      if (!dockBox) return false;
      return (
        cx + PIN_SIZE > dockBox.left &&
        cx < dockBox.right &&
        cy + PIN_SIZE > dockBox.top &&
        cy < dockBox.bottom
      );
    };

    const placed: [number, number][] = [];
    const offsets: [number, number][] = [
      [DECLUSTER_STEP, 0],
      [0, DECLUSTER_STEP],
      [-DECLUSTER_STEP, 0],
      [0, -DECLUSTER_STEP],
    ];

    const frag = doc.createDocumentFragment();
    let rendered = 0;
    for (const pin of mappedPins) {
      if (!pin.element.isConnected) continue;
      const rect = pin.element.getBoundingClientRect();
      if (!isRectInViewport(rect, vw, vh)) continue;
      rendered += 1;

      const isMulti = pin.findings.length > 1;
      const pinW = isMulti ? 44 : PIN_SIZE;
      const pinH = isMulti ? 22 : PIN_SIZE;

      let x = clamp(
        rect.right - pinW / 2,
        VIEWPORT_MARGIN,
        Math.max(VIEWPORT_MARGIN, vw - pinW - VIEWPORT_MARGIN),
      );
      let y = clamp(
        rect.top - pinH / 2,
        VIEWPORT_MARGIN,
        Math.max(VIEWPORT_MARGIN, vh - pinH - VIEWPORT_MARGIN),
      );

      // 4-attempt de-clustering loop (respecting dock exclusion zone)
      const collides = (cx: number, cy: number): boolean =>
        overlapsDock(cx, cy) ||
        placed.some(
          ([px, py]) =>
            Math.abs(px - cx) < DECLUSTER_THRESHOLD && Math.abs(py - cy) < DECLUSTER_THRESHOLD,
        );

      if (collides(x, y)) {
        for (let attempt = 0; attempt < 4; attempt += 1) {
          const [dx, dy] = offsets[attempt];
          const nx = clamp(
            x + dx,
            VIEWPORT_MARGIN,
            Math.max(VIEWPORT_MARGIN, vw - pinW - VIEWPORT_MARGIN),
          );
          const ny = clamp(
            y + dy,
            VIEWPORT_MARGIN,
            Math.max(VIEWPORT_MARGIN, vh - pinH - VIEWPORT_MARGIN),
          );
          if (!collides(nx, ny)) {
            x = nx;
            y = ny;
            break;
          }
        }
      }

      // Final guard: if still overlapping the bottom-right dock, nudge above or left of it
      if (dockBox && overlapsDock(x, y)) {
        const aboveY = clamp(
          dockBox.top - pinH - 4,
          VIEWPORT_MARGIN,
          Math.max(VIEWPORT_MARGIN, vh - pinH - VIEWPORT_MARGIN),
        );
        const leftX = clamp(
          dockBox.left - pinW - 4,
          VIEWPORT_MARGIN,
          Math.max(VIEWPORT_MARGIN, vw - pinW - VIEWPORT_MARGIN),
        );
        if (!collides(x, aboveY)) {
          y = aboveY;
        } else if (!collides(leftX, y)) {
          x = leftX;
        } else {
          y = aboveY;
        }
      }
      placed.push([x, y]);

      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'pin';
      if (isMulti) btn.classList.add('is-pill');
      if (selectedElement === pin.element) btn.classList.add('is-active');
      btn.dataset.sev = pin.severity;

      const dotEl = doc.createElement('span');
      dotEl.className = 'pin-dot';
      dotEl.dataset.sev = pin.severity;

      const textEl = doc.createElement('span');
      textEl.className = 'pin-text';
      const firstCategory = pin.findings[0]?.category;
      const firstCat = (firstCategory ? categoryLabels[firstCategory] || firstCategory : null) || 'Flag';
      textEl.textContent = isMulti ? String(pin.findings.length) : firstCat;

      btn.append(dotEl, textEl);
      btn.style.left = `${Math.round(x)}px`;
      btn.style.top = `${Math.round(y)}px`;
      btn.setAttribute(
        'aria-label',
        `Beacon ${pin.index}: ${pin.findings[0]?.title || 'Finding'} (${pin.findings.length})`,
      );

      btn.addEventListener('mouseenter', () => {
        const summary = pin.findings[0]?.title || formatElementLabel(pin.element);
        positionHighlight(pin.element, {
          selected: selectedElement === pin.element,
          labelText: `${summary} · ${pin.findings.length} finding${pin.findings.length === 1 ? '' : 's'}`,
        });
      });
      btn.addEventListener('mouseleave', () => {
        if (selectedElement) {
          positionHighlight(selectedElement, { selected: true });
        } else {
          positionHighlight(null);
        }
      });
      btn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        selectElement(pin.element);
      });

      frag.append(btn);
    }
    pinsLayerEl.append(frag);
    setRenderedPinCount(rendered);
  }

  function createFindingRow(finding: InspectorFinding, el: Element | null = null): HTMLDivElement {
    const activeDoc = doc!;
    const row = activeDoc.createElement('div');
    row.className = 'finding-row';

    const tile = activeDoc.createElement('div');
    tile.className = 'sev-tile';
    tile.dataset.sev = finding.severity;
    tile.append(createSeverityIcon(activeDoc, finding.severity));

    const main = activeDoc.createElement('div');
    main.className = 'finding-main';

    const meta = activeDoc.createElement('div');
    meta.className = 'finding-meta';

    const cat = activeDoc.createElement('span');
    cat.className = 'meta-cat';
    cat.textContent = categoryLabels[finding.category] || finding.category;

    const dot = activeDoc.createElement('span');
    dot.textContent = '·';

    const rule = activeDoc.createElement('span');
    rule.className = 'meta-rule';
    rule.textContent = finding.rule_id;

    meta.append(cat, dot, rule);
    main.append(meta);

    const headline = activeDoc.createElement('div');
    headline.className = 'finding-headline';
    headline.textContent = finding.title;
    main.append(headline);

    if (finding.message && finding.message !== finding.title) {
      const msg = activeDoc.createElement('div');
      msg.className = 'finding-msg';
      msg.textContent = finding.message;
      main.append(msg);
    }

    if (el) {
      const gKey = `${finding.rule_id}::${generalizeSelector(el)}`;
      const count = groupCounts.get(gKey) || 1;
      if (count > 1) {
        const note = activeDoc.createElement('div');
        note.className = 'group-note';
        note.textContent = `Affects ${count} matching elements on this page`;
        main.append(note);
      }
    }

    if (finding.file_path) {
      const filePath = finding.file_path;
      const locLabel = finding.line ? `${filePath}:${finding.line}` : filePath;
      if (typeof onOpenFile === 'function') {
        const locBtn = activeDoc.createElement('button');
        locBtn.type = 'button';
        locBtn.className = 'loc-pill is-clickable';
        locBtn.title = 'Open in Code Explorer';
        locBtn.textContent = locLabel;
        locBtn.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopPropagation();
          onOpenFile(filePath, finding.line || 1);
        });
        main.append(locBtn);
      } else {
        const loc = activeDoc.createElement('div');
        loc.className = 'loc-pill';
        loc.textContent = locLabel;
        main.append(loc);
      }
    }

    if (finding.snippet) {
      const pre = activeDoc.createElement('pre');
      pre.className = 'snippet';
      pre.textContent = finding.snippet;
      main.append(pre);
    }

    row.append(tile, main);
    return row;
  }

  function renderPopoverForElement(el: Element | null): void {
    if (!popoverEl || !doc || !win) return;
    popoverEl.textContent = '';
    if (!el || !el.isConnected) {
      popoverEl.classList.remove('is-open');
      return;
    }

    const pin = allMappedPins.find((p) => p.element === el);
    const findings = pin ? pin.findings : [];

    const header = doc.createElement('div');
    header.className = 'sheet-header';

    const titleWrap = doc.createElement('div');
    titleWrap.className = 'sheet-title-wrap';

    const title = doc.createElement('div');
    title.className = 'sheet-title is-mono';
    title.textContent = formatElementLabel(el);

    const meta = doc.createElement('div');
    meta.className = 'sheet-meta';
    meta.textContent = findings.length
      ? `${findings.length} finding${findings.length === 1 ? '' : 's'} on this element`
      : 'No flags on this element';

    titleWrap.append(title, meta);

    const closeBtn = doc.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'icon-btn';
    closeBtn.setAttribute('aria-label', 'Close finding details');
    closeBtn.append(createCloseIcon(doc));
    closeBtn.addEventListener('click', () => {
      clearSelection();
    });

    header.append(titleWrap, closeBtn);

    const body = doc.createElement('div');
    body.className = 'sheet-body';
    if (!findings.length) {
      const empty = doc.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = 'No static or runtime checks flagged this element.';
      body.append(empty);
    } else {
      for (const f of findings) {
        body.append(createFindingRow(f, el));
      }
    }

    popoverEl.append(header, body);
    popoverEl.classList.add('is-open');
    positionPopover(el);
  }

  function positionPopover(el: Element | null): void {
    if (!popoverEl || !win || !el || !el.isConnected) return;
    const rect = el.getBoundingClientRect();
    const vw = win.innerWidth || 0;
    const vh = win.innerHeight || 0;
    const popW = popoverEl.offsetWidth || 380;
    const popH = popoverEl.offsetHeight || 260;

    let left = rect.right + 12;
    if (left + popW > vw - 12) {
      left = rect.left - popW - 12;
    }
    if (left < 12) {
      left = clamp(rect.left, 12, Math.max(12, vw - popW - 12));
    }
    const top = clamp(rect.top, 12, Math.max(12, vh - popH - 68));
    popoverEl.style.left = `${Math.round(left)}px`;
    popoverEl.style.top = `${Math.round(top)}px`;
  }

  function selectElement(el: Element): void {
    selectedElement = el;
    drawerOpen = false;
    drawerEl?.classList.remove('is-open');
    positionHighlight(el, { selected: true });
    renderPins();
    renderPopoverForElement(el);
    renderDock();
    emitState();
  }

  function clearSelection(): void {
    selectedElement = null;
    popoverEl?.classList.remove('is-open');
    positionHighlight(null);
    renderPins();
    emitState();
  }

  function renderDrawer(): void {
    if (!drawerEl || !doc) return;
    drawerEl.textContent = '';
    drawerMetaEl = null;
    drawerEl.classList.toggle('is-open', drawerOpen);
    if (!drawerOpen) return;

    const header = doc.createElement('div');
    header.className = 'sheet-header';

    const titleWrap = doc.createElement('div');
    titleWrap.className = 'sheet-title-wrap';

    const title = doc.createElement('div');
    title.className = 'sheet-title';
    title.textContent = 'Visual Inspector';

    const meta = doc.createElement('div');
    meta.className = 'sheet-meta';
    meta.textContent = pinnedSummaryText();
    drawerMetaEl = meta;
    titleWrap.append(title, meta);

    const actions = doc.createElement('div');
    actions.className = 'sheet-actions';

    const refreshBtn = doc.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'icon-btn';
    refreshBtn.title = loading ? 'Refreshing...' : 'Refresh findings';
    refreshBtn.setAttribute('aria-label', 'Refresh findings');
    refreshBtn.disabled = loading;
    refreshBtn.append(createRefreshIcon(doc));
    refreshBtn.addEventListener('click', () => {
      onRefreshRequested();
      computeFindingsAndPins();
    });

    const closeBtn = doc.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'icon-btn';
    closeBtn.title = 'Close drawer';
    closeBtn.setAttribute('aria-label', 'Close findings drawer');
    closeBtn.append(createCloseIcon(doc));
    closeBtn.addEventListener('click', () => {
      drawerOpen = false;
      renderDrawer();
      renderDock();
      emitState();
    });

    actions.append(refreshBtn, closeBtn);
    header.append(titleWrap, actions);

    // Segmented category filter bar inside drawer header
    const filterBar = doc.createElement('div');
    filterBar.className = 'filter-bar';
    filterBar.setAttribute('role', 'group');
    filterBar.setAttribute('aria-label', 'Filter findings by category');

    const extraCategories = Object.keys(categoryCounts)
      .filter((c) => !categoryOrder.includes(c))
      .sort((a, b) => a.localeCompare(b));
    const displayCategories = [...categoryOrder, ...extraCategories];

    for (const cat of displayCategories) {
      const count = categoryCounts[cat] || 0;
      if (cat !== 'all' && count === 0 && activeCategory !== cat) continue;
      const pill = doc.createElement('button');
      pill.type = 'button';
      pill.className = 'filter-pill';
      pill.setAttribute('aria-pressed', activeCategory === cat ? 'true' : 'false');
      pill.append(doc.createTextNode(categoryLabels[cat] || cat));
      const countSpan = doc.createElement('span');
      countSpan.className = 'filter-count';
      countSpan.textContent = String(count);
      pill.append(countSpan);
      pill.addEventListener('click', () => {
        activeCategory = cat;
        showAllPins = false;
        showAllUnmapped = false;
        computeFindingsAndPins();
      });
      filterBar.append(pill);
    }

    const body = doc.createElement('div');
    body.className = 'sheet-body';

    if (allMappedPins.length) {
      const secBar = doc.createElement('div');
      secBar.className = 'section-bar';

      const secLabel = doc.createElement('span');
      secLabel.className = 'section-label';
      const listedPins = showAllPins ? allMappedPins : allMappedPins.slice(0, DEFAULT_PIN_LIMIT);
      secLabel.textContent =
        allMappedPins.length > listedPins.length
          ? `On page (${listedPins.length} of ${allMappedPins.length})`
          : `On page (${allMappedPins.length})`;
      secBar.append(secLabel);

      if (allMappedPins.length > DEFAULT_PIN_LIMIT) {
        const togglePinsBtn = doc.createElement('button');
        togglePinsBtn.type = 'button';
        togglePinsBtn.className = 'link-btn';
        togglePinsBtn.textContent = showAllPins
          ? `Top ${DEFAULT_PIN_LIMIT}`
          : `Show all ${allMappedPins.length}`;
        togglePinsBtn.addEventListener('click', () => {
          showAllPins = !showAllPins;
          updatePinSelection();
          renderPins();
          renderDrawer();
          emitState();
        });
        secBar.append(togglePinsBtn);
      }
      body.append(secBar);

      for (const pin of listedPins) {
        const first = pin.findings[0];
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = 'finding-row finding-row-btn';

        const tile = doc.createElement('div');
        tile.className = 'sev-tile';
        tile.dataset.sev = pin.severity;
        tile.textContent = String(pin.index);

        const main = doc.createElement('div');
        main.className = 'finding-main';

        const metaRow = doc.createElement('div');
        metaRow.className = 'finding-meta';
        const cat = doc.createElement('span');
        cat.className = 'meta-cat';
        cat.textContent = categoryLabels[first.category] || first.category;
        const dot = doc.createElement('span');
        dot.textContent = '·';
        const elLbl = doc.createElement('span');
        elLbl.className = 'meta-rule';
        elLbl.textContent = formatElementLabel(pin.element);
        metaRow.append(cat, dot, elLbl);

        const hl = doc.createElement('div');
        hl.className = 'finding-headline';
        hl.textContent =
          pin.findings.length > 1
            ? `${first.title} (+${pin.findings.length - 1} more)`
            : first.title;

        main.append(metaRow, hl);
        btn.append(tile, main);
        btn.addEventListener('click', () => {
          if (pin.element.isConnected) {
            pin.element.scrollIntoView({ behavior: 'smooth', block: 'center' });
          }
          enabled = true;
          selectElement(pin.element);
        });
        body.append(btn);
      }
    }

    if (unmappedFindings.length) {
      const secBar = doc.createElement('div');
      secBar.className = 'section-bar';
      const secLabel = doc.createElement('span');
      secLabel.className = 'section-label';
      secLabel.textContent = `File & page checks (${unmappedFindings.length})`;
      secBar.append(secLabel);
      body.append(secBar);

      const visibleUnmapped = showAllUnmapped
        ? unmappedFindings
        : unmappedFindings.slice(0, MAX_DRAWER_UNMAPPED);
      for (const f of visibleUnmapped) {
        body.append(createFindingRow(f, null));
      }

      if (!showAllUnmapped && unmappedFindings.length > MAX_DRAWER_UNMAPPED) {
        const footer = doc.createElement('div');
        footer.className = 'drawer-footer';
        const note = doc.createElement('span');
        note.textContent = `Showing ${MAX_DRAWER_UNMAPPED} of ${unmappedFindings.length} file & page findings`;
        const showAllBtn = doc.createElement('button');
        showAllBtn.type = 'button';
        showAllBtn.className = 'link-btn';
        showAllBtn.textContent = 'Show all';
        showAllBtn.addEventListener('click', () => {
          showAllUnmapped = true;
          renderDrawer();
        });
        footer.append(note, showAllBtn);
        body.append(footer);
      }
    }

    if (!allMappedPins.length && !unmappedFindings.length) {
      const empty = doc.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = loading
        ? 'Scanning target files and live DOM...'
        : 'No findings match the current filter.';
      body.append(empty);
    }

    drawerEl.append(header, filterBar, body);
  }

  function renderDock(): void {
    if (!dockEl || !doc) return;
    const focusedKey =
      (shadow?.activeElement as HTMLElement | null)?.dataset?.dockKey || null;
    dockEl.textContent = '';

    const sevDot = allActiveFindings.some((f) => f.severity === 'error')
      ? 'error'
      : allActiveFindings.some((f) => f.severity === 'warning')
        ? 'warning'
        : allActiveFindings.length > 0
          ? 'info'
          : 'ok';

    // 1. Inspect element picker toggle
    const inspectBtn = doc.createElement('button');
    inspectBtn.type = 'button';
    inspectBtn.className = 'dock-btn';
    inspectBtn.dataset.dockKey = 'inspect';
    inspectBtn.setAttribute('aria-pressed', inspectMode ? 'true' : 'false');
    if (inspectMode) inspectBtn.dataset.activeAccent = 'true';
    inspectBtn.append(createInspectIcon(doc), doc.createTextNode('Inspect'));
    inspectBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      setInspectMode(!inspectMode);
    });

    // 2. Pins toggle
    const pinsBtn = doc.createElement('button');
    pinsBtn.type = 'button';
    pinsBtn.className = 'dock-btn';
    pinsBtn.dataset.dockKey = 'toggle';
    pinsBtn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
    if (!enabled) pinsBtn.dataset.muted = 'true';
    const pinDot = doc.createElement('span');
    pinDot.className = 'dock-dot';
    pinDot.dataset.sev = enabled ? sevDot : 'off';
    pinsBtn.append(pinDot, doc.createTextNode('Pins'));
    pinsBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      setEnabled(!enabled);
    });

    // 3. Findings counter / drawer toggle
    const drawerBtn = doc.createElement('button');
    drawerBtn.type = 'button';
    drawerBtn.className = 'dock-btn';
    drawerBtn.dataset.dockKey = 'drawer';
    drawerBtn.setAttribute('aria-pressed', drawerOpen ? 'true' : 'false');
    if (drawerOpen) drawerBtn.dataset.activeSoft = 'true';
    const countDot = doc.createElement('span');
    countDot.className = 'dock-dot';
    countDot.dataset.sev = sevDot;
    const countLabel = loading
      ? 'Scanning...'
      : `${allActiveFindings.length} finding${allActiveFindings.length === 1 ? '' : 's'}`;
    drawerBtn.append(countDot, doc.createTextNode(countLabel));
    drawerBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      setDrawerOpen(!drawerOpen);
    });

    const sep1 = doc.createElement('span');
    sep1.className = 'dock-sep';
    const sep2 = doc.createElement('span');
    sep2.className = 'dock-sep';

    dockEl.append(inspectBtn, sep1, pinsBtn, sep2, drawerBtn);

    if (focusedKey) {
      const restore = dockEl.querySelector<HTMLElement>(`[data-dock-key="${focusedKey}"]`);
      restore?.focus({ preventScroll: true });
    }
  }

  function scheduleReposition(): void {
    if (rafId !== null || !win) return;
    rafId = win.requestAnimationFrame(() => {
      rafId = null;
      renderPins();
      if (selectedElement && selectedElement.isConnected) {
        positionHighlight(selectedElement, { selected: true });
        if (popoverEl?.classList.contains('is-open')) {
          positionPopover(selectedElement);
        }
      }
    });
  }

  function pickElementAtPoint(clientX: number, clientY: number): Element | null {
    if (!doc) return null;
    const stack = typeof doc.elementsFromPoint === 'function' ? doc.elementsFromPoint(clientX, clientY) : [];
    for (const el of stack) {
      if (isElement(el) && !isInspectorNode(el, hostEl)) return el;
    }
    return null;
  }

  function onPointerMove(event: MouseEvent): void {
    if (!inspectMode) return;
    const el = pickElementAtPoint(event.clientX, event.clientY);
    if (!el || el === hoveredElement) return;
    hoveredElement = el;
    const pin = allMappedPins.find((p) => p.element === el);
    const count = pin ? pin.findings.length : 0;
    const suffix = count ? `${count} finding${count === 1 ? '' : 's'}` : 'No flags';
    positionHighlight(el, {
      selected: false,
      labelText: `${formatElementLabel(el)} · ${suffix}`,
    });
  }

  function onPointerClick(event: MouseEvent): void {
    if (!inspectMode) return;
    if (isInspectorNode(event.target, hostEl)) return;
    const el = pickElementAtPoint(event.clientX, event.clientY);
    if (!el) return;
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    inspectMode = false;
    updateCursor();
    selectElement(el);
  }

  function onKeyDown(event: KeyboardEvent): void {
    if (event.key !== 'Escape') return;
    if (inspectMode) {
      setInspectMode(false);
    } else if (popoverEl?.classList.contains('is-open')) {
      clearSelection();
    } else if (drawerOpen) {
      setDrawerOpen(false);
    }
  }

  // The crosshair is set only while picking. The app's own inline cursor is saved first and put
  // back afterwards, unless the app has replaced the crosshair in the meantime.
  function updateCursor(): void {
    const style = doc?.documentElement?.style;
    if (!style) return;
    if (inspectMode) {
      savedCursor ??= {
        value: style.getPropertyValue('cursor'),
        priority: style.getPropertyPriority('cursor'),
      };
      style.setProperty('cursor', 'crosshair');
    } else {
      restoreCursor();
    }
  }

  function restoreCursor(): void {
    const saved = savedCursor;
    savedCursor = null;
    const style = doc?.documentElement?.style;
    if (!saved || !style) return;
    if (style.getPropertyValue('cursor') !== 'crosshair' || style.getPropertyPriority('cursor')) {
      return;
    }
    if (saved.value) {
      style.setProperty('cursor', saved.value, saved.priority);
    } else {
      style.removeProperty('cursor');
    }
  }

  function unmount(): void {
    if (rafId !== null && win) {
      win.cancelAnimationFrame(rafId);
    }
    rafId = null;
    if (mutationTimer !== null) {
      clearTimeout(mutationTimer);
      mutationTimer = null;
    }
    if (mutationObserver) {
      mutationObserver.disconnect();
      mutationObserver = null;
    }
    if (doc) {
      doc.removeEventListener('scroll', scheduleReposition, true);
      doc.removeEventListener('mousemove', onPointerMove, true);
      doc.removeEventListener('click', onPointerClick, true);
      doc.removeEventListener('keydown', onKeyDown, true);
      restoreCursor();
    }
    if (win) {
      win.removeEventListener('scroll', scheduleReposition, true);
      win.removeEventListener('resize', scheduleReposition);
    }
    hostEl?.remove();
    hostEl = null;
    shadow = null;
    popoverEl = null;
    drawerEl = null;
    dockEl = null;
    pinsLayerEl = null;
    hlBoxEl = null;
    hoverLabelEl = null;
    drawerMetaEl = null;
    selectedElement = null;
    hoveredElement = null;
    const wasMounted = doc !== null;
    doc = null;
    win = null;
    // Drop everything derived from the frame's elements; backend findings survive a remount.
    allMappedPins = [];
    mappedPins = [];
    renderedPinCount = 0;
    unmappedFindings = [];
    groupCounts = new Map();
    allActiveFindings = [...backendFindings];
    categoryCounts = {};
    if (wasMounted) emitState();
  }

  function mount(): boolean {
    let nextWin: Window | null;
    let nextDoc: Document | null;
    try {
      nextWin = frameEl.contentWindow;
      nextDoc = frameEl.contentDocument;
      if (
        !nextWin ||
        !nextDoc ||
        !nextDoc.documentElement ||
        nextWin.location.href === 'about:blank'
      ) {
        return false;
      }
    } catch {
      return false;
    }

    if (doc === nextDoc && hostEl && hostEl.isConnected) {
      computeFindingsAndPins();
      return true;
    }

    unmount();
    doc = nextDoc;
    win = nextWin;

    // Never remove an app element: unmount() already took away this controller's own host, so an
    // element that still has the ID belongs to the app, and the overlay takes the next free ID.
    let mountHostId = resolvedHostId;
    for (let n = 2; doc.getElementById(mountHostId); n += 1) {
      mountHostId = `${resolvedHostId}-${n}`;
    }

    hostEl = doc.createElement('div');
    hostEl.id = mountHostId;
    hostEl.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483640;';
    shadow = hostEl.attachShadow({ mode: 'open' });

    const styleEl = doc.createElement('style');
    styleEl.textContent = OVERLAY_STYLES;

    const root = doc.createElement('div');
    root.className = 'layer-root';

    hlBoxEl = doc.createElement('div');
    hlBoxEl.className = 'hl-box';

    pinsLayerEl = doc.createElement('div');
    pinsLayerEl.className = 'pins-layer';

    hoverLabelEl = doc.createElement('div');
    hoverLabelEl.className = 'hover-label';

    popoverEl = doc.createElement('section');
    popoverEl.className = 'popover';
    popoverEl.setAttribute('aria-label', 'Element findings');

    drawerEl = doc.createElement('section');
    drawerEl.className = 'drawer';
    drawerEl.setAttribute('aria-label', 'All findings');

    dockEl = doc.createElement('div');
    dockEl.className = 'dock';
    dockEl.setAttribute('role', 'toolbar');
    dockEl.setAttribute('aria-label', resolvedLabel);

    root.append(hlBoxEl, pinsLayerEl, hoverLabelEl, popoverEl, drawerEl, dockEl);
    shadow.append(styleEl, root);
    doc.documentElement.append(hostEl);

    doc.addEventListener('scroll', scheduleReposition, { capture: true, passive: true });
    win.addEventListener('scroll', scheduleReposition, { capture: true, passive: true });
    win.addEventListener('resize', scheduleReposition, { passive: true });
    doc.addEventListener('mousemove', onPointerMove, true);
    doc.addEventListener('click', onPointerClick, true);
    doc.addEventListener('keydown', onKeyDown, true);

    const MutationObserverCtor = (win as Window & { MutationObserver?: typeof MutationObserver })
      .MutationObserver;
    if (doc.body && typeof MutationObserverCtor === 'function') {
      mutationObserver = new MutationObserverCtor((records) => {
        const relevant = records.some((r) => !isInspectorNode(r.target, hostEl));
        if (relevant) scheduleRecompute();
      });
      observeMutations();
    }

    updateCursor();
    computeFindingsAndPins();
    return true;
  }

  /** Recomputes after a burst of mutations, and at least every MUTATION_MAX_WAIT_MS while they go on. */
  function scheduleRecompute(): void {
    const now = Date.now();
    if (mutationTimer === null) mutationFirstAt = now;
    else clearTimeout(mutationTimer);
    const wait = Math.max(0, Math.min(MUTATION_DEBOUNCE_MS, mutationFirstAt + MUTATION_MAX_WAIT_MS - now));
    mutationTimer = setTimeout(() => {
      mutationTimer = null;
      computeFindingsAndPins();
    }, wait);
  }

  /**
   * (Re)observes the page: its elements added and removed, and the attributes the live checks read
   * and the backend findings' selectors match on. Observing the same node again replaces the options.
   */
  function observeMutations(): void {
    if (!mutationObserver || !doc?.body) return;
    const fromSelectors = selectorAttributeNames(backendFindings.flatMap((f) => f.selectors ?? []));
    // Too many to list: every attribute, so no finding's pin goes stale. (Observing again with no
    // attributeFilter replaces the earlier one.)
    mutationObserver.observe(doc.body, {
      childList: true,
      subtree: true,
      attributes: true,
      ...(fromSelectors && { attributeFilter: [...new Set([...LIVE_CHECK_ATTRIBUTES, ...fromSelectors])] }),
    });
  }

  function setEnabled(next: boolean): void {
    enabled = Boolean(next);
    if (!enabled) {
      clearSelection();
    }
    renderPins();
    renderDock();
    emitState();
  }

  function setInspectMode(next: boolean): void {
    inspectMode = Boolean(next);
    if (inspectMode) {
      const pinsWereOff = !enabled;
      enabled = true;
      drawerOpen = false;
      drawerEl?.classList.remove('is-open');
      if (pinsWereOff) renderPins();
    } else {
      hoveredElement = null;
      if (!selectedElement) positionHighlight(null);
    }
    updateCursor();
    renderDock();
    emitState();
  }

  function setDrawerOpen(next: boolean): void {
    drawerOpen = Boolean(next);
    if (drawerOpen) {
      clearSelection();
      inspectMode = false;
      updateCursor();
    }
    renderDrawer();
    renderDock();
    emitState();
  }

  function setBackendFindings(payload: InspectorFindingsPayload | null | undefined): void {
    backendFindings = normalizeInspectorFindings(payload?.findings).findings;
    showAllPins = false;
    showAllUnmapped = false;
    if (doc && hostEl?.isConnected) {
      observeMutations();
      computeFindingsAndPins();
    } else {
      allActiveFindings = [...backendFindings];
      emitState();
    }
  }

  function setLoading(next: boolean): void {
    loading = Boolean(next);
    renderDock();
    if (drawerOpen) renderDrawer();
    emitState();
  }

  function getState(): VisualInspectorState {
    return buildState();
  }

  return {
    mount,
    unmount,
    setBackendFindings,
    setLoading,
    setEnabled,
    toggleEnabled: () => setEnabled(!enabled),
    setInspectMode,
    toggleInspectMode: () => setInspectMode(!inspectMode),
    setDrawerOpen,
    toggleDrawer: () => setDrawerOpen(!drawerOpen),
    getState,
  };
}
