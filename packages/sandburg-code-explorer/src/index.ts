/**
 * Lightweight Code/File Explorer (`@swissspidy/sandburg-code-explorer`) with inline lint, accessibility,
 * performance, and custom diagnostic annotations.
 */

/** Severity level of a code-explorer diagnostic finding. */
export type CodeExplorerSeverity = 'error' | 'warning' | 'info';

/** Display metadata for a finding category rendered in inline callouts. */
export interface CodeExplorerCategory {
  /** Machine identifier matching `finding.category` (for example `'lint'`). */
  id: string;
  /** Short human-readable label rendered on inline callouts (for example `'Lint'`). */
  label: string;
}

/** Diagnostic finding displayed inline beside its source file and line. */
export interface CodeExplorerFinding {
  /** Category identifier matching an entry in `categories`. */
  category: string;
  /** Severity level controlling dot color, line tint, and sort order. */
  severity: CodeExplorerSeverity;
  /** Rule identifier rendered beside the category label. */
  rule_id: string;
  /** Short headline shown if `message` is omitted. */
  title: string;
  /** Detailed message rendered in the inline callout. */
  message?: string;
  /**
   * Source file path, project-relative or ending in a project-relative path (such as
   * `/workspace/src/util.ts`). See `CodeExplorerController.openFile()` for how it is matched.
   */
  file_path?: string | null;
  /**
   * Optional 1-based line number; omitted, non-positive, or past-the-end values render as
   * file-level diagnostics.
   */
  line?: number | null;
}

/** Aggregate source-finding counts emitted via `onCountsChange`. */
export interface CodeExplorerCounts {
  /** Number of loaded files that have at least one diagnostic finding. */
  flaggedFileCount: number;
  /** Total number of diagnostic findings that match a loaded file. */
  sourceFindings: number;
  /** Highest severity across the findings that match a loaded file (`'info'` when none). */
  highestSev: CodeExplorerSeverity;
}

/** Configuration options for `createCodeExplorer()`. */
export interface CodeExplorerOptions {
  /** Container element into which the sidebar file tree and code viewer are mounted. */
  containerEl: HTMLElement;
  /** Optional category label map; defaults to `DEFAULT_CODE_EXPLORER_CATEGORIES`. */
  categories?: readonly CodeExplorerCategory[];
  /** Called whenever file or finding counts change. */
  onCountsChange?: (counts: CodeExplorerCounts) => void;
}

/** Controller handle returned by `createCodeExplorer()`. */
export interface CodeExplorerController {
  /** Replaces the displayed file map (`relPath -> sourceText`). */
  setFiles(rawFiles: Record<string, string> | null | undefined): void;
  /**
   * Replaces the diagnostic findings. They are matched to the loaded files again whenever
   * `setFiles()` is called, so the two can arrive in either order.
   */
  setFindings(findingsList: readonly CodeExplorerFinding[] | null | undefined): void;
  /**
   * Selects `rawPath` (expanding the filter if needed) and scrolls to `line`. Returns true if found.
   *
   * A path matches the loaded file with the same project-relative path. Failing that, it matches
   * the longest loaded path it ends with (`/workspace/src/util.ts` opens `src/util.ts`), or else
   * the one loaded path that ends with it (`util.ts` opens `src/util.ts` when no other file is
   * named `util.ts`). A path that several files end with is ambiguous and matches none.
   */
  openFile(rawPath: string, line?: number | null): boolean;
}

/** Default category labels used by `createCodeExplorer()` when none are supplied. */
export const DEFAULT_CODE_EXPLORER_CATEGORIES: readonly CodeExplorerCategory[] = [
  { id: 'lint', label: 'Lint' },
  { id: 'accessibility', label: 'A11y' },
  { id: 'performance', label: 'Perf' },
  { id: 'runtime', label: 'Runtime' },
  { id: 'best-practices', label: 'Best practices' },
];

const SEVERITY_RANK: Record<string, number> = { error: 0, warning: 1, info: 2 };

interface FileTreeNode {
  name: string;
  path: string;
  dirs: Map<string, FileTreeNode>;
  files: { name: string; path: string }[];
}

function buildCategoryLabels(
  categories?: readonly CodeExplorerCategory[],
): Record<string, string> {
  const source =
    Array.isArray(categories) && categories.length > 0
      ? categories
      : DEFAULT_CODE_EXPLORER_CATEGORIES;
  const labels: Record<string, string> = {};
  for (const item of source) {
    if (!item || typeof item.id !== 'string') continue;
    const id = item.id.trim();
    if (!id) continue;
    labels[id] = typeof item.label === 'string' && item.label.trim() ? item.label.trim() : id;
  }
  return labels;
}

function normalizePath(raw: string | null | undefined): string {
  if (!raw || typeof raw !== 'string') return '';
  return raw.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

function highestSeverity(findings: readonly CodeExplorerFinding[]): CodeExplorerSeverity {
  let best: CodeExplorerSeverity = 'info';
  let bestRank = 9;
  for (const f of findings) {
    const rank = SEVERITY_RANK[f.severity] ?? 9;
    if (rank < bestRank) {
      bestRank = rank;
      best = f.severity;
    }
  }
  return best;
}

function buildFileTree(paths: readonly string[]): FileTreeNode {
  const root: FileTreeNode = { name: '', path: '', dirs: new Map(), files: [] };
  for (const relPath of paths) {
    const parts = relPath.split('/').filter(Boolean);
    let node = root;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const part = parts[i];
      let next = node.dirs.get(part);
      if (!next) {
        const dirPath = parts.slice(0, i + 1).join('/');
        next = { name: part, path: dirPath, dirs: new Map(), files: [] };
        node.dirs.set(part, next);
      }
      node = next;
    }
    node.files.push({ name: parts[parts.length - 1] || relPath, path: relPath });
  }
  return root;
}

/**
 * Mounts a file-tree and inline-diagnostic code viewer into `containerEl`.
 */
export function createCodeExplorer({
  containerEl,
  categories,
  onCountsChange = () => {},
}: CodeExplorerOptions): CodeExplorerController {
  const categoryLabels = buildCategoryLabels(categories);
  const doc = containerEl.ownerDocument;
  let filesMap = new Map<string, string>();
  // The findings as given, and the ones that match a loaded file, by that file's path.
  let rawFindings: CodeExplorerFinding[] = [];
  let findingsByFile = new Map<string, CodeExplorerFinding[]>();
  let selectedPath: string | null = null;
  let flaggedOnly = true;
  let userToggledFilter = false;
  let flashTimer: ReturnType<typeof setTimeout> | null = null;

  const sidebarEl = doc.createElement('aside');
  sidebarEl.className = 'ce-sidebar';
  sidebarEl.setAttribute('aria-label', 'Project files');

  const sidebarHeader = doc.createElement('div');
  sidebarHeader.className = 'ce-sidebar-header';

  const sidebarTitle = doc.createElement('span');
  sidebarTitle.className = 'ce-sidebar-title';
  sidebarTitle.textContent = 'Files';

  const flaggedToggle = doc.createElement('button');
  flaggedToggle.type = 'button';
  flaggedToggle.className = 'ce-filter-pill';
  flaggedToggle.textContent = 'Flagged only';
  flaggedToggle.setAttribute('aria-pressed', 'true');
  flaggedToggle.addEventListener('click', () => {
    userToggledFilter = true;
    flaggedOnly = !flaggedOnly;
    flaggedToggle.setAttribute('aria-pressed', flaggedOnly ? 'true' : 'false');
    renderTree();
  });

  sidebarHeader.append(sidebarTitle, flaggedToggle);

  const treeContainer = doc.createElement('div');
  treeContainer.className = 'ce-tree';
  sidebarEl.append(sidebarHeader, treeContainer);

  const viewerEl = doc.createElement('div');
  viewerEl.className = 'ce-viewer';

  const viewerHeader = doc.createElement('div');
  viewerHeader.className = 'ce-viewer-header';

  const viewerPathEl = doc.createElement('span');
  viewerPathEl.className = 'ce-viewer-path';
  viewerPathEl.textContent = 'Select a file';

  const viewerSummaryEl = doc.createElement('span');
  viewerSummaryEl.className = 'ce-viewer-summary';

  const viewerNav = doc.createElement('div');
  viewerNav.className = 'ce-viewer-nav';

  const prevFlagBtn = doc.createElement('button');
  prevFlagBtn.type = 'button';
  prevFlagBtn.className = 'ce-nav-btn';
  prevFlagBtn.title = 'Previous finding in file';
  prevFlagBtn.textContent = '↑';

  const nextFlagBtn = doc.createElement('button');
  nextFlagBtn.type = 'button';
  nextFlagBtn.className = 'ce-nav-btn';
  nextFlagBtn.title = 'Next finding in file';
  nextFlagBtn.textContent = '↓';

  viewerNav.append(prevFlagBtn, nextFlagBtn);
  viewerHeader.append(viewerPathEl, viewerSummaryEl, viewerNav);

  const codeScrollEl = doc.createElement('div');
  codeScrollEl.className = 'ce-code-scroll';
  viewerEl.append(viewerHeader, codeScrollEl);

  // The layout wrapper lets the stylesheet stack the sidebar above the viewer when the container
  // (a narrow split pane, say) is too narrow for both side by side.
  const layoutEl = doc.createElement('div');
  layoutEl.className = 'ce-layout';
  layoutEl.append(sidebarEl, viewerEl);
  containerEl.classList.add('ce-root');
  containerEl.textContent = '';
  containerEl.append(layoutEl);

  let activeFlagLines: number[] = [];
  let activeFlagCursor = -1;

  function jumpToLine(lineNumber: number, { flash = true } = {}): void {
    if (!lineNumber || lineNumber < 1) return;
    const row = codeScrollEl.querySelector<HTMLElement>(`[data-line="${lineNumber}"]`);
    if (!row) return;
    row.scrollIntoView({ behavior: 'smooth', block: 'center' });
    if (flash) {
      if (flashTimer !== null) clearTimeout(flashTimer);
      for (const prev of codeScrollEl.querySelectorAll('.ce-line.is-flash')) {
        prev.classList.remove('is-flash');
      }
      void row.offsetWidth;
      row.classList.add('is-flash');
      flashTimer = setTimeout(() => {
        row.classList.remove('is-flash');
      }, 1700);
    }
  }

  prevFlagBtn.addEventListener('click', () => {
    if (!activeFlagLines.length) return;
    activeFlagCursor =
      activeFlagCursor <= 0 ? activeFlagLines.length - 1 : activeFlagCursor - 1;
    jumpToLine(activeFlagLines[activeFlagCursor]);
  });

  nextFlagBtn.addEventListener('click', () => {
    if (!activeFlagLines.length) return;
    activeFlagCursor = (activeFlagCursor + 1) % activeFlagLines.length;
    jumpToLine(activeFlagLines[activeFlagCursor]);
  });

  function resolveFilePath(rawPath: string): string | null {
    const norm = normalizePath(rawPath);
    if (!norm) return null;
    if (filesMap.has(norm)) return norm;
    // A longer path (an absolute one, say) ending in a loaded path: the longest such file is the
    // most specific match, and only one loaded path of a given length can be a suffix of `norm`.
    let longest: string | null = null;
    for (const candidate of filesMap.keys()) {
      if (norm.endsWith(`/${candidate}`) && (!longest || candidate.length > longest.length)) {
        longest = candidate;
      }
    }
    if (longest) return longest;
    // A shorter path that loaded paths end with: accepted only when exactly one file matches.
    let match: string | null = null;
    for (const candidate of filesMap.keys()) {
      if (!candidate.endsWith(`/${norm}`)) continue;
      if (match) return null;
      match = candidate;
    }
    return match;
  }

  function renderTreeNode(node: FileTreeNode, depth: number): DocumentFragment {
    const frag = doc.createDocumentFragment();
    const sortedDirs = Array.from(node.dirs.values()).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const dir of sortedDirs) {
      const details = doc.createElement('details');
      details.className = 'ce-folder';
      details.open = true;

      const summary = doc.createElement('summary');
      summary.className = 'ce-folder-row';
      summary.style.paddingLeft = `${10 + depth * 12}px`;
      summary.textContent = dir.name;

      details.append(summary, renderTreeNode(dir, depth + 1));
      frag.append(details);
    }

    const sortedFiles = [...node.files].sort((a, b) => a.name.localeCompare(b.name));
    for (const file of sortedFiles) {
      const fileFindings = findingsByFile.get(file.path) || [];
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'ce-file-row';
      if (file.path === selectedPath) btn.classList.add('is-selected');
      btn.style.paddingLeft = `${14 + depth * 12}px`;
      btn.title = file.path;

      const nameSpan = doc.createElement('span');
      nameSpan.className = 'ce-file-name';
      nameSpan.textContent = file.name;
      btn.append(nameSpan);

      if (fileFindings.length > 0) {
        const badge = doc.createElement('span');
        badge.className = 'ce-file-badge';
        const dot = doc.createElement('span');
        dot.className = 'ce-sev-dot';
        dot.dataset.sev = highestSeverity(fileFindings);
        const count = doc.createElement('span');
        count.textContent = String(fileFindings.length);
        badge.append(dot, count);
        btn.append(badge);
      }

      btn.addEventListener('click', () => {
        selectFile(file.path);
      });
      frag.append(btn);
    }

    return frag;
  }

  function renderTree(): void {
    treeContainer.textContent = '';
    flaggedToggle.setAttribute('aria-pressed', flaggedOnly ? 'true' : 'false');

    const allPaths = Array.from(filesMap.keys()).sort((a, b) => a.localeCompare(b));
    const visiblePaths = flaggedOnly
      ? allPaths.filter((p) => (findingsByFile.get(p)?.length || 0) > 0)
      : allPaths;

    if (!visiblePaths.length) {
      const empty = doc.createElement('div');
      empty.className = 'ce-empty';
      empty.textContent = flaggedOnly
        ? 'No flagged source files. Turn off "Flagged only" to browse all files.'
        : 'No source files loaded yet.';
      treeContainer.append(empty);
      return;
    }

    const tree = buildFileTree(visiblePaths);
    treeContainer.append(renderTreeNode(tree, 0));
  }

  function createInlineCallout(finding: CodeExplorerFinding): HTMLDivElement {
    const callout = doc.createElement('div');
    callout.className = 'ce-diag';
    callout.dataset.sev = finding.severity;

    const dot = doc.createElement('span');
    dot.className = 'ce-sev-dot';
    dot.dataset.sev = finding.severity;

    const body = doc.createElement('div');
    body.className = 'ce-diag-body';

    const head = doc.createElement('div');
    head.className = 'ce-diag-head';

    const cat = doc.createElement('span');
    cat.className = 'ce-diag-cat';
    cat.textContent = categoryLabels[finding.category] || finding.category;

    const rule = doc.createElement('span');
    rule.className = 'ce-diag-rule';
    rule.textContent = finding.rule_id;

    head.append(cat, rule);

    const msg = doc.createElement('div');
    msg.className = 'ce-diag-msg';
    msg.textContent = finding.message || finding.title;

    body.append(head, msg);
    callout.append(dot, body);
    return callout;
  }

  function renderCodeViewer(): void {
    codeScrollEl.textContent = '';
    activeFlagLines = [];
    activeFlagCursor = -1;

    if (!selectedPath || !filesMap.has(selectedPath)) {
      viewerPathEl.textContent = 'Select a file';
      viewerSummaryEl.textContent = '';
      prevFlagBtn.disabled = true;
      nextFlagBtn.disabled = true;
      const empty = doc.createElement('div');
      empty.className = 'ce-empty';
      empty.textContent =
        'Choose a file from the sidebar or click any file:line pill in the overlay.';
      codeScrollEl.append(empty);
      return;
    }

    const content = filesMap.get(selectedPath) || '';
    const fileFindings = findingsByFile.get(selectedPath) || [];
    viewerPathEl.textContent = selectedPath;
    viewerSummaryEl.textContent = fileFindings.length
      ? `${fileFindings.length} finding${fileFindings.length === 1 ? '' : 's'}`
      : 'No findings';

    const lines = content.split('\n');
    const byLine = new Map<number, CodeExplorerFinding[]>();
    const unlined: CodeExplorerFinding[] = [];
    for (const f of fileFindings) {
      const ln =
        typeof f.line === 'number' && Number.isInteger(f.line) && f.line > 0 && f.line <= lines.length
          ? f.line
          : null;
      if (ln) {
        let list = byLine.get(ln);
        if (!list) {
          list = [];
          byLine.set(ln, list);
        }
        list.push(f);
      } else {
        unlined.push(f);
      }
    }

    activeFlagLines = Array.from(byLine.keys()).sort((a, b) => a - b);
    prevFlagBtn.disabled = activeFlagLines.length === 0;
    nextFlagBtn.disabled = activeFlagLines.length === 0;

    const frag = doc.createDocumentFragment();

    if (unlined.length) {
      const topGroup = doc.createElement('div');
      topGroup.className = 'ce-diag-group is-file-level';
      for (const f of unlined) {
        topGroup.append(createInlineCallout(f));
      }
      frag.append(topGroup);
    }

    for (let i = 0; i < lines.length; i += 1) {
      const lineNum = i + 1;
      const lineFindings = byLine.get(lineNum) || [];

      const row = doc.createElement('div');
      row.className = 'ce-line';
      row.dataset.line = String(lineNum);
      if (lineFindings.length) {
        row.dataset.sev = highestSeverity(lineFindings);
      }

      const gutter = doc.createElement('span');
      gutter.className = 'ce-gutter';
      gutter.textContent = String(lineNum);

      const code = doc.createElement('span');
      code.className = 'ce-code';
      code.textContent = lines[i] || ' ';

      row.append(gutter, code);
      frag.append(row);

      if (lineFindings.length) {
        const group = doc.createElement('div');
        group.className = 'ce-diag-group';
        for (const f of lineFindings) {
          group.append(createInlineCallout(f));
        }
        frag.append(group);
      }
    }

    codeScrollEl.append(frag);
  }

  function selectFile(relPath: string, { line = null }: { line?: number | null } = {}): void {
    selectedPath = relPath;
    renderTree();
    renderCodeViewer();
    if (line) {
      const win = doc.defaultView;
      if (win && typeof win.requestAnimationFrame === 'function') {
        win.requestAnimationFrame(() => {
          // Another file may have been selected before this frame.
          if (selectedPath === relPath) jumpToLine(line, { flash: true });
        });
      } else {
        jumpToLine(line, { flash: true });
      }
    }
  }

  function autoSelectDefaultFile(): void {
    if (selectedPath && filesMap.has(selectedPath)) return;
    const flaggedPaths = Array.from(filesMap.keys())
      .filter((p) => (findingsByFile.get(p)?.length || 0) > 0)
      .sort((a, b) => {
        const fa = findingsByFile.get(a) || [];
        const fb = findingsByFile.get(b) || [];
        const sevDiff =
          (SEVERITY_RANK[highestSeverity(fa)] ?? 9) -
          (SEVERITY_RANK[highestSeverity(fb)] ?? 9);
        if (sevDiff !== 0) return sevDiff;
        return fb.length - fa.length || a.localeCompare(b);
      });

    if (flaggedPaths.length) {
      selectedPath = flaggedPaths[0];
    } else {
      const first = Array.from(filesMap.keys()).sort((a, b) => a.localeCompare(b))[0] || null;
      selectedPath = first;
    }
  }

  function emitCounts(): void {
    let sourceFindings = 0;
    let flaggedFileCount = 0;
    let highestSev: CodeExplorerSeverity = 'info';
    let bestRank = 9;
    for (const [path, list] of findingsByFile) {
      if (list.length && filesMap.has(path)) {
        flaggedFileCount += 1;
        sourceFindings += list.length;
        const sev = highestSeverity(list);
        if ((SEVERITY_RANK[sev] ?? 9) < bestRank) {
          bestRank = SEVERITY_RANK[sev] ?? 9;
          highestSev = sev;
        }
      }
    }
    onCountsChange({ flaggedFileCount, sourceFindings, highestSev });
  }

  function setFiles(rawFiles: Record<string, string> | null | undefined): void {
    filesMap = new Map();
    selectedPath = null;
    userToggledFilter = false;
    if (rawFiles && typeof rawFiles === 'object') {
      for (const [k, v] of Object.entries(rawFiles)) {
        if (typeof v !== 'string') continue;
        const norm = normalizePath(k);
        if (!norm) continue;
        filesMap.set(norm, v);
      }
    }
    indexFindings();
    if (!userToggledFilter) {
      flaggedOnly = Array.from(filesMap.keys()).some(
        (p) => (findingsByFile.get(p)?.length || 0) > 0,
      );
    }
    autoSelectDefaultFile();
    renderTree();
    renderCodeViewer();
    emitCounts();
  }

  // Matches every finding to a loaded file. Findings for files that are not loaded are kept in
  // `rawFindings` and matched again by the next setFiles().
  function indexFindings(): void {
    findingsByFile = new Map();
    for (const f of rawFindings) {
      if (!f || typeof f !== 'object' || typeof f.file_path !== 'string') continue;
      const resolved = resolveFilePath(f.file_path);
      if (!resolved) continue;
      let list = findingsByFile.get(resolved);
      if (!list) {
        list = [];
        findingsByFile.set(resolved, list);
      }
      list.push(f);
    }
    for (const list of findingsByFile.values()) {
      list.sort(
        (a, b) =>
          (a.line || 0) - (b.line || 0) ||
          (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9),
      );
    }
  }

  function setFindings(findingsList: readonly CodeExplorerFinding[] | null | undefined): void {
    rawFindings = Array.isArray(findingsList) ? [...findingsList] : [];
    indexFindings();

    const hasFlagged = Array.from(filesMap.keys()).some(
      (p) => (findingsByFile.get(p)?.length || 0) > 0,
    );
    if (!userToggledFilter) {
      flaggedOnly = hasFlagged;
    }
    // If current selection has no findings and flagged files just arrived, switch to top flagged file.
    if (hasFlagged && (!selectedPath || !(findingsByFile.get(selectedPath)?.length || 0))) {
      selectedPath = null;
      autoSelectDefaultFile();
    }
    renderTree();
    renderCodeViewer();
    emitCounts();
  }

  function openFile(rawPath: string, line: number | null = null): boolean {
    const resolved = resolveFilePath(rawPath);
    if (!resolved) return false;
    if (flaggedOnly && !(findingsByFile.get(resolved)?.length || 0)) {
      flaggedOnly = false;
    }
    selectFile(resolved, { line });
    return true;
  }

  return {
    setFiles,
    setFindings,
    openFile,
  };
}
