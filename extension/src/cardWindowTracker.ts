export interface TabGroupLike {
  readonly viewColumn?: number;
  readonly tabs: readonly TabLike[];
}

export interface TabLike {
  readonly group?: object;
  readonly input?: unknown;
  readonly label?: string;
}

export interface TabChangeEventLike<TTab extends TabLike = TabLike> {
  readonly opened: readonly TTab[];
  readonly closed: readonly TTab[];
  readonly changed?: readonly TTab[];
}

export interface TerminalLike {
  readonly exitStatus?: unknown;
}

export interface CardWindowTrackerOptions<TTab extends TabLike> {
  isTerminalTab?: (tab: TTab) => boolean;
}

interface TrackedCardWindow<
  TGroup extends TabGroupLike,
  TTab extends TabLike,
  TTerm extends TerminalLike
> {
  group: TGroup;
  trackedTerms: Set<TTerm>;
  termToTab: Map<TTerm, TTab>;
  tabToTerm: Map<TTab, TTerm>;
  foreignTabs: Set<TTab>;
  expectedClosingTabs: Set<TTab>;
  pendingBindTerm: TTerm | null;
  uncertain: boolean;
}

function defaultIsTerminalTab(tab: TabLike): boolean {
  if (!tab || typeof tab !== "object") {
    return false;
  }
  const input = tab.input as
    | { constructor?: { name?: string }; isTerminal?: unknown }
    | undefined;
  if (!input || typeof input !== "object") {
    return false;
  }
  return (
    input.isTerminal === true ||
    input.constructor?.name === "TabInputTerminal"
  );
}

export class CardWindowMembershipTracker<
  TGroup extends TabGroupLike = TabGroupLike,
  TTab extends TabLike = TabLike,
  TTerm extends TerminalLike = TerminalLike
> {
  private readonly windows = new Map<
    string,
    TrackedCardWindow<TGroup, TTab, TTerm>
  >();
  private readonly isTerminalTabFn: (tab: TTab) => boolean;

  constructor(options?: CardWindowTrackerOptions<TTab>) {
    this.isTerminalTabFn = options?.isTerminalTab ?? defaultIsTerminalTab;
  }

  private belongsToGroup(
    tab: TTab,
    group: TGroup,
    fallbackToTabsArray: boolean
  ): boolean {
    if (tab.group !== undefined) {
      return tab.group === group;
    }
    return fallbackToTabsArray && group.tabs.includes(tab);
  }

  getWindowGroup(windowKey: string): TGroup | null {
    return this.windows.get(windowKey)?.group ?? null;
  }

  forgetWindow(windowKey: string): void {
    this.windows.delete(windowKey);
  }

  isWindowUncertain(windowKey: string): boolean {
    return this.windows.get(windowKey)?.uncertain ?? false;
  }

  getTrackedTerminals(windowKey: string): TTerm[] {
    const win = this.windows.get(windowKey);
    return win ? Array.from(win.trackedTerms) : [];
  }

  isTerminalTracked(term: TTerm): boolean {
    for (const win of this.windows.values()) {
      if (win.trackedTerms.has(term)) {
        return true;
      }
    }
    return false;
  }

  getTrackedGroupForTerminal(term: TTerm): TGroup | null {
    for (const win of this.windows.values()) {
      if (win.trackedTerms.has(term)) {
        return win.group;
      }
    }
    return null;
  }

  getAllWindowKeys(): string[] {
    return Array.from(this.windows.keys());
  }

  getAllTrackedGroups(): Map<string, TGroup> {
    const out = new Map<string, TGroup>();
    for (const [windowKey, win] of this.windows.entries()) {
      out.set(windowKey, win.group);
    }
    return out;
  }

  getWindowKeyForTerminal(term: TTerm): string | null {
    for (const [windowKey, win] of this.windows.entries()) {
      if (win.trackedTerms.has(term)) {
        return windowKey;
      }
    }
    return null;
  }

  getTrackedTabForTerminal(windowKey: string, term: TTerm): TTab | null {
    return this.windows.get(windowKey)?.termToTab.get(term) ?? null;
  }

  restoreWindow(
    windowKey: string,
    group: TGroup,
    terminals: readonly TTerm[],
    tabPairs?: ReadonlyArray<{ term: TTerm; tab: TTab }>
  ): void {
    const uniqueTerms = Array.from(new Set(terminals));
    if (uniqueTerms.length === 0) {
      return;
    }

    const termTabs = (group.tabs as readonly TTab[]).filter((t) =>
      this.isTerminalTabFn(t)
    );
    const termSet = new Set<TTerm>(uniqueTerms);
    const termTabSet = new Set<TTab>(termTabs);
    const trackedTerms = new Set<TTerm>(uniqueTerms);
    const termToTab = new Map<TTerm, TTab>();
    const tabToTerm = new Map<TTab, TTerm>();

    let exactBijection = false;
    if (
      tabPairs &&
      uniqueTerms.length === terminals.length &&
      tabPairs.length === uniqueTerms.length &&
      tabPairs.length === termTabs.length
    ) {
      exactBijection = true;
      for (const pair of tabPairs) {
        if (
          !termSet.has(pair.term) ||
          !termTabSet.has(pair.tab) ||
          termToTab.has(pair.term) ||
          tabToTerm.has(pair.tab)
        ) {
          exactBijection = false;
          break;
        }
        termToTab.set(pair.term, pair.tab);
        tabToTerm.set(pair.tab, pair.term);
      }
      if (
        exactBijection &&
        (termToTab.size !== uniqueTerms.length ||
          tabToTerm.size !== termTabs.length)
      ) {
        exactBijection = false;
      }
    }

    if (!exactBijection) {
      termToTab.clear();
      tabToTerm.clear();
      if (tabPairs) {
        for (const pair of tabPairs) {
          if (
            termSet.has(pair.term) &&
            termTabSet.has(pair.tab) &&
            !termToTab.has(pair.term) &&
            !tabToTerm.has(pair.tab)
          ) {
            termToTab.set(pair.term, pair.tab);
            tabToTerm.set(pair.tab, pair.term);
          }
        }
      }
    }

    const foreignTabs = new Set<TTab>();
    if (!exactBijection) {
      for (const tab of termTabs) {
        if (!tabToTerm.has(tab)) {
          foreignTabs.add(tab);
        }
      }
    }

    this.windows.set(windowKey, {
      group,
      trackedTerms,
      termToTab,
      tabToTerm,
      foreignTabs,
      expectedClosingTabs: new Set<TTab>(),
      pendingBindTerm: null,
      uncertain: !exactBijection,
    });
  }

  registerNewWindow(windowKey: string, group: TGroup, term: TTerm): void {
    const termTabs = (group.tabs as readonly TTab[]).filter((t) =>
      this.isTerminalTabFn(t)
    );
    const trackedTerms = new Set<TTerm>([term]);
    const termToTab = new Map<TTerm, TTab>();
    const tabToTerm = new Map<TTab, TTerm>();
    let uncertain = false;

    if (termTabs.length === 1) {
      const tab = termTabs[0];
      termToTab.set(term, tab);
      tabToTerm.set(tab, term);
    } else {
      // Cannot attribute a unique terminal tab on initial window creation.
      uncertain = true;
    }

    this.windows.set(windowKey, {
      group,
      trackedTerms,
      termToTab,
      tabToTerm,
      foreignTabs: new Set<TTab>(),
      expectedClosingTabs: new Set<TTab>(),
      pendingBindTerm: null,
      uncertain,
    });
  }

  registerAddedTerminal(
    windowKey: string,
    group: TGroup,
    term: TTerm,
    tabsBefore: readonly TTab[]
  ): void {
    const existing = this.windows.get(windowKey);
    if (!existing || existing.group !== group) {
      this.windows.set(windowKey, {
        group,
        trackedTerms: new Set<TTerm>([term]),
        termToTab: new Map<TTerm, TTab>(),
        tabToTerm: new Map<TTab, TTerm>(),
        foreignTabs: new Set<TTab>(),
        expectedClosingTabs: new Set<TTab>(),
        pendingBindTerm: null,
        uncertain: true,
      });
      return;
    }

    existing.trackedTerms.add(term);
    if (existing.uncertain) {
      return;
    }

    const beforeSet = new Set<TTab>(tabsBefore);
    const newTermTabs = (group.tabs as readonly TTab[]).filter(
      (t) =>
        this.isTerminalTabFn(t) &&
        !beforeSet.has(t) &&
        !existing.tabToTerm.has(t) &&
        !existing.foreignTabs.has(t)
    );

    if (newTermTabs.length === 1) {
      if (existing.pendingBindTerm !== null) {
        existing.uncertain = true;
        existing.pendingBindTerm = null;
        return;
      }
      const tab = newTermTabs[0];
      existing.termToTab.set(term, tab);
      existing.tabToTerm.set(tab, term);
      return;
    }

    if (newTermTabs.length === 0) {
      if (existing.pendingBindTerm !== null) {
        // Two terminals waiting for tabs at once cannot be attributed unambiguously.
        existing.uncertain = true;
        existing.pendingBindTerm = null;
        return;
      }
      existing.pendingBindTerm = term;
      return;
    }

    existing.uncertain = true;
    existing.pendingBindTerm = null;
  }

  onTerminalClosed(term: TTerm): void {
    for (const win of this.windows.values()) {
      const previouslyTracked = win.trackedTerms.delete(term);
      if (win.pendingBindTerm === term) {
        win.pendingBindTerm = null;
      }
      const mappedTab = win.termToTab.get(term);
      if (mappedTab) {
        win.termToTab.delete(term);
        win.tabToTerm.delete(mappedTab);
        win.expectedClosingTabs.add(mappedTab);
      } else if (previouslyTracked && !win.uncertain) {
        // Terminal was tracked without a mapped tab (e.g. closed before late tab bind); clean removal.
      }
    }
  }

  onTabsChanged(
    e: TabChangeEventLike<TTab>,
    currentGroups: readonly TGroup[]
  ): void {
    const openedList = e.opened ?? [];
    const closedList = e.closed ?? [];

    for (const win of this.windows.values()) {
      if (!currentGroups.includes(win.group) || win.group.tabs.length === 0) {
        // Group is already closed/closing (VS Code empties tabs in an auxiliary window
        // before removing the TabGroup when merging confirming editors on close);
        // preserve tracked membership for onGroupsClosed.
        continue;
      }

      const openedInWin = openedList.filter(
        (t) =>
          this.belongsToGroup(t, win.group, true) && this.isTerminalTabFn(t)
      );

      if (openedInWin.length > 0) {
        if (win.pendingBindTerm !== null) {
          const fresh = openedInWin.filter(
            (t) => !win.tabToTerm.has(t) && !win.foreignTabs.has(t)
          );
          if (fresh.length === 1 && win.trackedTerms.has(win.pendingBindTerm)) {
            const tab = fresh[0];
            win.termToTab.set(win.pendingBindTerm, tab);
            win.tabToTerm.set(tab, win.pendingBindTerm);
            win.pendingBindTerm = null;
          } else if (fresh.length > 1) {
            win.uncertain = true;
            win.pendingBindTerm = null;
          }
        } else {
          for (const tab of openedInWin) {
            if (!win.tabToTerm.has(tab)) {
              win.foreignTabs.add(tab);
            }
          }
        }
      }

      const closedInWin = closedList.filter((t) => {
        if (!this.isTerminalTabFn(t)) {
          return false;
        }
        if (t.group !== undefined) {
          return t.group === win.group;
        }
        return (
          win.tabToTerm.has(t) ||
          win.foreignTabs.has(t) ||
          win.expectedClosingTabs.has(t)
        );
      });

      for (const closedTab of closedInWin) {
        if (win.expectedClosingTabs.delete(closedTab)) {
          continue;
        }
        if (win.foreignTabs.delete(closedTab)) {
          continue;
        }
        const mappedTerm = win.tabToTerm.get(closedTab);
        if (mappedTerm) {
          win.tabToTerm.delete(closedTab);
          win.termToTab.delete(mappedTerm);
          win.trackedTerms.delete(mappedTerm);
          if (win.pendingBindTerm === mappedTerm) {
            win.pendingBindTerm = null;
          }
          continue;
        }

        const openedElsewhere = openedList.some(
          (t) =>
            !this.belongsToGroup(t, win.group, true) && this.isTerminalTabFn(t)
        );
        if (
          win.trackedTerms.size === 1 &&
          closedInWin.length === 1 &&
          openedElsewhere
        ) {
          const onlyTerm = Array.from(win.trackedTerms)[0];
          win.trackedTerms.delete(onlyTerm);
          win.termToTab.delete(onlyTerm);
          if (win.pendingBindTerm === onlyTerm) {
            win.pendingBindTerm = null;
          }
          continue;
        }

        win.uncertain = true;
        win.pendingBindTerm = null;
      }
    }
  }

  onGroupsClosed(closedGroups: readonly TGroup[]): TTerm[] {
    const toDispose: TTerm[] = [];
    for (const [windowKey, win] of [...this.windows]) {
      if (!closedGroups.includes(win.group)) {
        continue;
      }
      this.windows.delete(windowKey);
      if (win.uncertain) {
        continue;
      }
      for (const term of win.trackedTerms) {
        toDispose.push(term);
      }
    }
    return toDispose;
  }

  clear(): void {
    this.windows.clear();
  }
}
