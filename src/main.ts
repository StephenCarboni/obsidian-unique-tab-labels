import { FileView, Plugin, TFile, WorkspaceLeaf } from 'obsidian';

/**
 * A file-backed workspace tab plus the private DOM nodes needed to patch it.
 */
type FileTab = {
    path: string;
    titleEl: HTMLElement;
};

type PrivateLeaf = WorkspaceLeaf & {
    tabHeaderEl?: unknown;
    tabHeaderInnerEl?: unknown;
};

/** Selector for the text element inside an Obsidian tab header. */
const TAB_TITLE_SELECTOR = '.workspace-tab-header-inner-title';

/** Selector for an Obsidian tab header element. */
const TAB_HEADER_SELECTOR = '.workspace-tab-header';

/** Marks title elements currently owned by this plugin's DOM patch. */
const DATASET_IS_PATCHED = 'uniqueTabLabel';

/** Stores the label value this plugin last rendered into the title element
 * so that we can avoid unnecessary DOM rewriting on every refresh. */
const DATASET_RENDERED_LABEL = 'uniqueTabLabelValue';

/** Stores the native tab text that existed before this plugin first patched it,
 * so that we can put the DOM back the way Obsidian had it when the plugin stops
 * managing that tab. */
const DATASET_ORIGINAL_TEXT = 'uniqueTabLabelOriginalText';

/**
 * Replaces file tab labels with the shortest path suffix that identifies each
 * open file among the currently open tabs.
 */
export default class UniqueTabLabelsPlugin extends Plugin {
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

        try {
            for (const [index, tab] of fileTabs.entries()) {
                const label = labels[index];

                if (label === undefined) {
                    continue;
                }

                currentTitleEls.add(tab.titleEl);
                this.renderTabLabel(tab, label);
            }

            this.restoreLabelsForTabsNoLongerManaged(currentTitleEls);
        } finally {
            this.discardQueuedMutationRecords();
        }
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
        const uniqueIndexByPath = new Map<string, number>();
        const uniqueIndexByOriginalPathIndex: number[] = [];

        for (const path of paths) {
            const parts = this.splitVaultPathForLabel(path);

            let uniqueIndex = uniqueIndexByPath.get(path);

            if (uniqueIndex === undefined) {
                uniqueIndex = uniquePaths.length;
                uniqueIndexByPath.set(path, uniqueIndex);
                uniquePaths.push({ parts });
            }

            // Tabs that share the exact same vault path are treated as one logical
            // file (the dedup key above is the original path), so duplicates share
            // the same rendered label. Note that `parts` is the display-form of the
            // path with the .md extension stripped, not the raw vault path.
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
     * Splits a vault path into the parts used for the rendered label.
     *
     * Markdown files drop their final `.md` extension to match Obsidian's native
     * tab labels. Other file types keep their extensions.
     */
    private splitVaultPathForLabel(path: string): string[] {
        const parts = this.splitVaultPath(path);
        const lastPart = parts.at(-1);

        if (lastPart === undefined) {
            return parts;
        }

        return [...parts.slice(0, -1), this.removeFinalMarkdownExtension(lastPart)];
    }

    private removeFinalMarkdownExtension(fileName: string): string {
        // Only strip ".md" (case-insensitive) and only when at least one character
        // precedes it, so a file literally named ".md" is preserved.
        if (fileName.length > 3 && fileName.slice(-3).toLowerCase() === '.md') {
            return fileName.slice(0, -3);
        }

        return fileName;
    }

    /**
     * Replaces the visible tab title with the computed label.
     */
    private renderTabLabel(tab: FileTab, label: string): void {
        const { titleEl } = tab;

        // Obsidian can repaint the title text after we patch it while preserving
        // our data attributes, so the dataset alone is not a reliable cache key.
        if (titleEl.dataset[DATASET_RENDERED_LABEL] === label && titleEl.textContent === label) {
            // If a previous instance left this element patched with the same label
            // (e.g., after a plugin reload), make sure we still track it so we can
            // restore it on unload.
            if (titleEl.dataset[DATASET_IS_PATCHED] === 'true') {
                this.patchedTitleEls.add(titleEl);
            }

            return;
        }

        if (!titleEl.dataset[DATASET_ORIGINAL_TEXT]) {
            titleEl.dataset[DATASET_ORIGINAL_TEXT] = titleEl.textContent ?? '';
        }

        titleEl.dataset[DATASET_IS_PATCHED] = 'true';
        titleEl.dataset[DATASET_RENDERED_LABEL] = label;

        titleEl.empty();

        const fragment = titleEl.ownerDocument.createDocumentFragment();
        const parts = label.split('/');

        for (const [index, part] of parts.entries()) {
            fragment.appendText(part);

            if (index < parts.length - 1) {
                const slash = titleEl.ownerDocument.createElement('span');

                slash.className = 'unique-tab-label-slash';
                slash.textContent = '/';
                fragment.appendChild(slash);
            }
        }

        titleEl.appendChild(fragment);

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
        if (!this.patchedTitleEls.has(titleEl) && titleEl.dataset[DATASET_IS_PATCHED] !== 'true') {
            return;
        }

        // Prefer Obsidian's current display text when it is available. The stored
        // original text is only a fallback because the native label may have changed
        // while our patched DOM was visible.
        const restoredText = preferredText ?? titleEl.dataset[DATASET_ORIGINAL_TEXT] ?? titleEl.textContent ?? '';

        titleEl.empty();
        titleEl.textContent = restoredText;

        delete titleEl.dataset[DATASET_IS_PATCHED];
        delete titleEl.dataset[DATASET_RENDERED_LABEL];
        delete titleEl.dataset[DATASET_ORIGINAL_TEXT];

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
        const closestHeaderEl = this.toHTMLElement(innerHeaderEl?.closest(TAB_HEADER_SELECTOR));

        if (closestHeaderEl) {
            return closestHeaderEl;
        }

        return null;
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
     * Drains pending mutation records caused by our own DOM patching so the
     * observer callback does not re-trigger a refresh in response to our own writes.
     *
     * This may also discard unrelated tab-header records queued in the same turn,
     * which is an acceptable tradeoff here because every refresh is a full
     * reconciliation pass and the next workspace event or tab-header mutation will
     * schedule another pass.
     */
    private discardQueuedMutationRecords(): void {
        for (const observer of this.observersByDocument.values()) {
            observer.takeRecords();
        }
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
            return value;
        }

        if (value instanceof HTMLElement) {
            return value;
        }

        return null;
    }
}
