import { FileView, Plugin, TFile, WorkspaceLeaf } from 'obsidian';

/**
 * A file-backed workspace tab plus the private DOM nodes needed to patch it.
 */
type FileTab = {
    path: string;
    headerEl: HTMLElement;
    titleEl: HTMLElement;
};

type PrivateLeaf = WorkspaceLeaf & {
    tabHeaderEl?: unknown;
    tabHeaderInnerEl?: unknown;
};

type PrivateWorkspaceParent = {
    containerEl?: unknown;
    children?: unknown[];
};

/** Selector for the text element inside an Obsidian tab header. */
const TAB_TITLE_SELECTOR = '.workspace-tab-header-inner-title';

/** Selector for an Obsidian tab header element. */
const TAB_HEADER_SELECTOR = '.workspace-tab-header';

/** Marks title elements currently owned by this plugin's DOM patch. */
const DATA_IS_PATCHED = 'uniquePathTabLabel';

/** Stores the label value this plugin last rendered into the title element
 * so that we can avoid unnecessary DOM rewriting on every refresh. */
const DATA_RENDERED_LABEL = 'uniquePathTabLabelValue';

/** Stores the native tab text that existed before this plugin first patched it.
 * so that we can put the DOM back the way Obsidian had it when the plugin stops
 * managing that tab. */
const DATA_ORIGINAL_TEXT = 'uniquePathTabLabelOriginalText';

/**
 * Replaces file tab labels with the shortest path suffix that identifies each
 * open file among the currently open tabs.
 */
export default class UniquePathTabLabelsPlugin extends Plugin {
    private refreshTimer: number | null = null;
    private unloaded = false;

    private patchedTitleEls = new Set<HTMLElement>();
    private observersByDocument = new Map<Document, MutationObserver>();

    async onload(): Promise<void> {
        this.unloaded = false;

        this.app.workspace.onLayoutReady(() => {
            this.registerEvent(
                this.app.workspace.on('layout-change', () => {
                    this.scheduleTabLabelRefresh();
                }),
            );

            this.registerEvent(
                this.app.workspace.on('active-leaf-change', () => {
                    this.scheduleTabLabelRefresh();
                }),
            );

            this.registerEvent(
                this.app.workspace.on('file-open', () => {
                    this.scheduleTabLabelRefresh();
                }),
            );

            this.registerEvent(
                this.app.workspace.on('window-open', (_workspaceWindow, win) => {
                    this.observeWorkspaceDocument(win.document);
                    this.scheduleTabLabelRefresh();
                }),
            );

            this.registerEvent(
                this.app.workspace.on('window-close', () => {
                    this.scheduleTabLabelRefresh();
                }),
            );

            this.registerEvent(
                this.app.vault.on('rename', () => {
                    this.scheduleTabLabelRefresh();
                }),
            );

            this.registerEvent(
                this.app.vault.on('delete', () => {
                    this.scheduleTabLabelRefresh();
                }),
            );

            this.scheduleTabLabelRefresh();
        });
    }

    onunload(): void {
        this.unloaded = true;

        if (this.refreshTimer !== null) {
            window.clearTimeout(this.refreshTimer);
            this.refreshTimer = null;
        }

        for (const observer of this.observersByDocument.values()) {
            observer.disconnect();
        }

        this.observersByDocument.clear();
        this.restoreAllPatchedLabels();
    }

    /**
     * Schedules a debounced tab-label reconciliation pass.
     */
    private scheduleTabLabelRefresh(): void {
        if (this.unloaded) {
            return;
        }

        if (this.refreshTimer !== null) {
            return;
        }

        // A short delay gives Obsidian time to finish creating or repainting tabs
        // before we read and patch their title elements.
        this.refreshTimer = window.setTimeout(() => {
            this.refreshTimer = null;

            if (!this.unloaded) {
                this.refreshTabLabels();
            }
        }, 50);
    }

    /**
     * Reconciles every currently open tab label.
     */
    private refreshTabLabels(): void {
        // Obsidian can create, reuse, defer, repaint, and destroy leaves in ways
        // that are not fully represented by public events. A full pass is simpler
        // and more reliable than trying to interpret each individual event.
        const fileTabs = this.collectFileTabs();
        const labels = this.computeUniquePathSuffixLabels(fileTabs.map((tab) => tab.path));

        const currentTitleEls = new Set<HTMLElement>();

        for (const [index, tab] of fileTabs.entries()) {
            const label = labels[index];

            if (label === undefined) {
                continue;
            }

            currentTitleEls.add(tab.titleEl);
            this.renderTabLabel(tab, label);
        }

        this.restoreLabelsForTabsNoLongerManaged(currentTitleEls);
    }

    private collectFileTabs(): FileTab[] {
        const tabs: FileTab[] = [];

        this.app.workspace.iterateAllLeaves((leaf) => {
            this.observeDocumentForLeaf(leaf);

            const headerEl = this.getTabHeaderElement(leaf);
            const titleEl = headerEl?.querySelector<HTMLElement>(TAB_TITLE_SELECTOR) ?? null;

            if (!headerEl || !titleEl) {
                return;
            }

            const path = this.getFilePathForLeaf(leaf);

            if (!path) {
                this.restoreNativeTabLabel(titleEl, leaf.getDisplayText());
                return;
            }

            tabs.push({
                path,
                headerEl,
                titleEl,
            });
        });

        return tabs;
    }

    /**
     * Returns the vault-relative path for a file-backed leaf.
     */
    private getFilePathForLeaf(leaf: WorkspaceLeaf): string | null {
        const view = leaf.view;

        if (view instanceof FileView && view.file instanceof TFile) {
            return view.file.path;
        }

        // Deferred/background leaves may not have a hydrated FileView yet. Reading
        // view state lets us label those tabs without forcing Obsidian to load them.
        const state = leaf.getViewState();
        const possiblePath = state.state?.file;

        if (typeof possiblePath === 'string' && possiblePath.length > 0) {
            return possiblePath;
        }

        return null;
    }

    /**
     * Computes the minimum unique suffix label for every input path.
     */
    private computeUniquePathSuffixLabels(paths: string[]): string[] {
        type UniquePath = {
            parts: string[];
        };

        const uniquePaths: UniquePath[] = [];
        const uniqueIndexByCaseFoldedPath = new Map<string, number>();
        const uniqueIndexByOriginalPathIndex: number[] = [];

        for (const path of paths) {
            const parts = this.splitVaultPath(path);
            const caseFoldedPath = parts.join('/').toLocaleLowerCase();

            let uniqueIndex = uniqueIndexByCaseFoldedPath.get(caseFoldedPath);

            if (uniqueIndex === undefined) {
                uniqueIndex = uniquePaths.length;
                uniqueIndexByCaseFoldedPath.set(caseFoldedPath, uniqueIndex);
                uniquePaths.push({ parts });
            }

            // Multiple tabs for the same full path are treated as one logical file,
            // so duplicates are allowed to share the same rendered label.
            uniqueIndexByOriginalPathIndex.push(uniqueIndex);
        }

        const suffixDepths = uniquePaths.map(() => 1);

        let expandedAtLeastOneSuffix = true;

        while (expandedAtLeastOneSuffix) {
            expandedAtLeastOneSuffix = false;

            const uniquePathIndexesBySuffix = new Map<string, number[]>();

            for (const [index, uniquePath] of uniquePaths.entries()) {
                const depth = suffixDepths[index] ?? uniquePath.parts.length;
                const suffixKey = this.buildCaseFoldedSuffixKey(uniquePath.parts, depth);
                const matchingIndexes = uniquePathIndexesBySuffix.get(suffixKey);

                if (matchingIndexes) {
                    matchingIndexes.push(index);
                } else {
                    uniquePathIndexesBySuffix.set(suffixKey, [index]);
                }
            }

            for (const collidingIndexes of uniquePathIndexesBySuffix.values()) {
                if (collidingIndexes.length <= 1) {
                    continue;
                }

                for (const index of collidingIndexes) {
                    const uniquePath = uniquePaths[index];
                    const depth = suffixDepths[index];

                    if (uniquePath === undefined || depth === undefined) {
                        continue;
                    }

                    if (depth < uniquePath.parts.length) {
                        suffixDepths[index] = depth + 1;
                        expandedAtLeastOneSuffix = true;
                    }
                }
            }
        }

        const labelByUniquePathIndex = uniquePaths.map((uniquePath, index) => {
            const depth = suffixDepths[index] ?? uniquePath.parts.length;

            return uniquePath.parts.slice(uniquePath.parts.length - depth).join('/');
        });

        return uniqueIndexByOriginalPathIndex.map((uniqueIndex) => {
            return labelByUniquePathIndex[uniqueIndex] ?? '';
        });
    }

    private buildCaseFoldedSuffixKey(parts: string[], depth: number): string {
        return parts
            .slice(Math.max(0, parts.length - depth))
            .join('/')
            .toLocaleLowerCase();
    }

    private splitVaultPath(path: string): string[] {
        return path.split('/').filter((part) => part.length > 0);
    }

    /**
     * Replaces the visible tab title with the computed label.
     */
    private renderTabLabel(tab: FileTab, label: string): void {
        const { headerEl, titleEl } = tab;

        // Obsidian can repaint the title text after we patch it while preserving
        // our data attributes, so the dataset alone is not a reliable cache key.
        if (titleEl.dataset[DATA_RENDERED_LABEL] === label && titleEl.textContent === label) {
            return;
        }

        if (!titleEl.dataset[DATA_ORIGINAL_TEXT]) {
            titleEl.dataset[DATA_ORIGINAL_TEXT] = titleEl.textContent ?? '';
        }

        titleEl.dataset[DATA_IS_PATCHED] = 'true';
        titleEl.dataset[DATA_RENDERED_LABEL] = label;

        titleEl.empty();

        const fragment = titleEl.ownerDocument.createDocumentFragment();
        const parts = label.split('/');

        for (const [index, part] of parts.entries()) {
            fragment.appendText(part);

            if (index < parts.length - 1) {
                const slash = titleEl.ownerDocument.createElement('span');

                slash.className = 'unique-path-tab-label-slash';
                slash.textContent = '/';
                slash.setAttribute('aria-hidden', 'true');

                fragment.appendChild(slash);
            }
        }

        titleEl.appendChild(fragment);

        headerEl.setAttribute('aria-label', label);
        headerEl.setAttribute('title', label);

        this.patchedTitleEls.add(titleEl);
    }

    private restoreAllPatchedLabels(): void {
        for (const titleEl of Array.from(this.patchedTitleEls)) {
            this.restoreNativeTabLabel(titleEl);
        }

        this.patchedTitleEls.clear();
    }

    private restoreLabelsForTabsNoLongerManaged(currentTitleEls: Set<HTMLElement>): void {
        for (const titleEl of Array.from(this.patchedTitleEls)) {
            if (!currentTitleEls.has(titleEl)) {
                this.restoreNativeTabLabel(titleEl);
            }
        }
    }

    /**
     * Restores a title element that this plugin previously patched.
     */
    private restoreNativeTabLabel(titleEl: HTMLElement, preferredText?: string): void {
        if (!this.patchedTitleEls.has(titleEl) && !titleEl.dataset[DATA_IS_PATCHED]) {
            return;
        }

        // Prefer Obsidian's current display text when it is available. The stored
        // original text is only a fallback because the native label may have changed
        // while our patched DOM was visible.
        const restoredText = preferredText ?? titleEl.dataset[DATA_ORIGINAL_TEXT] ?? titleEl.textContent ?? '';

        titleEl.empty();
        titleEl.textContent = restoredText;

        delete titleEl.dataset[DATA_IS_PATCHED];
        delete titleEl.dataset[DATA_RENDERED_LABEL];
        delete titleEl.dataset[DATA_ORIGINAL_TEXT];

        const headerEl = titleEl.closest(TAB_HEADER_SELECTOR);

        if (headerEl instanceof HTMLElement) {
            headerEl.setAttribute('aria-label', restoredText);
            headerEl.setAttribute('title', restoredText);
        }

        this.patchedTitleEls.delete(titleEl);
    }

    /**
     * Finds the DOM tab header for a leaf.
     */
    private getTabHeaderElement(leaf: WorkspaceLeaf): HTMLElement | null {
        const privateLeaf = leaf as PrivateLeaf;

        // Obsidian exposes enough public API to identify the file for a leaf, but
        // not enough to set labels for built-in tabs. These fields are private and
        // may change, so each access is narrowed defensively.
        const directHeaderEl = this.toHTMLElement(privateLeaf.tabHeaderEl);
        if (directHeaderEl) {
            return directHeaderEl;
        }

        const innerHeaderEl = this.toHTMLElement(privateLeaf.tabHeaderInnerEl);
        const closestHeaderEl = innerHeaderEl?.closest(TAB_HEADER_SELECTOR);
        if (closestHeaderEl instanceof HTMLElement) {
            return closestHeaderEl;
        }

        const parent = leaf.parent as unknown as PrivateWorkspaceParent;
        const parentEl = this.toHTMLElement(parent.containerEl);

        if (!parentEl || !Array.isArray(parent.children)) {
            return null;
        }

        const index = parent.children.indexOf(leaf);

        if (index < 0) {
            return null;
        }

        // Fallback for Obsidian versions where the private tab-header fields are
        // absent or renamed. This assumes DOM tab headers are ordered like the
        // leaves in their parent tab group.
        const headers = Array.from(parentEl.querySelectorAll<HTMLElement>(TAB_HEADER_SELECTOR));

        return headers[index] ?? null;
    }

    private observeDocumentForLeaf(leaf: WorkspaceLeaf): void {
        try {
            const container = leaf.getContainer();
            this.observeWorkspaceDocument(container.doc);
        } catch {
            // Some leaves are transient while Obsidian is rearranging the layout.
            // Failing to observe one pass is harmless because the next refresh will retry.
        }
    }

    /**
     * Observes tab header repainting that is not fully covered by workspace events.
     */
    private observeWorkspaceDocument(doc: Document): void {
        if (this.observersByDocument.has(doc)) {
            return;
        }

        if (!doc.body) {
            return;
        }

        const observer = new MutationObserver((mutations) => {
            if (this.unloaded) {
                return;
            }

            for (const mutation of mutations) {
                if (this.mutationTouchesTabHeader(mutation)) {
                    this.scheduleTabLabelRefresh();
                    return;
                }
            }
        });

        // Observing the whole document gives us main-window and popout coverage.
        // mutationTouchesTabHeader keeps almost all unrelated DOM churn from
        // triggering plugin work.
        observer.observe(doc.body, {
            childList: true,
            subtree: true,
            characterData: true,
        });

        this.observersByDocument.set(doc, observer);
    }

    private mutationTouchesTabHeader(mutation: MutationRecord): boolean {
        const target = mutation.target;

        if (target.nodeType === Node.TEXT_NODE) {
            const parentElement = target.parentElement;
            return Boolean(parentElement?.closest(TAB_HEADER_SELECTOR));
        }

        const element = this.toHTMLElement(target);

        if (!element) {
            return false;
        }

        return Boolean(element.closest(TAB_HEADER_SELECTOR) || element.querySelector(TAB_HEADER_SELECTOR));
    }

    /**
     * Safely narrows values from private Obsidian fields to HTMLElement.
     */
    private toHTMLElement(value: unknown): HTMLElement | null {
        if (!value || typeof value !== 'object') {
            return null;
        }

        const maybeNode = value as Node;
        const ownerDocument = maybeNode.ownerDocument;
        const ownerWindow = ownerDocument?.defaultView;

        // Popout windows have their own HTMLElement constructors, so a global
        // instanceof check can reject valid elements created in another document.
        if (ownerWindow && value instanceof ownerWindow.HTMLElement) {
            return value as HTMLElement;
        }

        if (value instanceof HTMLElement) {
            return value;
        }

        return null;
    }
}
