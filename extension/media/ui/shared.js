/* LordOfAgent v0.9.5 — Shared Webview Controller
 * Handles incremental DOM updates, style switching (score <-> merged) without reload,
 * instant optimistic folds + rollback, 220 ms click / double-click arbitration,
 * cross-card pointer drag-and-drop, keyboard accessibility, drafts, menus, modals,
 * and Score SVG overlay / patchTick lifecycle.
 */
(function () {
  "use strict";

  var Rules = window.LoaLayoutRules;
  if (!Rules) {
    return;
  }
  var esc = Rules.escapeHtml;

  var vscodeApi =
    typeof window.acquireVsCodeApi === "function"
      ? window.acquireVsCodeApi()
      : {
          postMessage: function (msg) {
            if (Array.isArray(window.__LOA_OUTBOX__)) {
              window.__LOA_OUTBOX__.push(msg);
            }
            if (typeof window.__LOA_ON_POST__ === "function") {
              window.__LOA_ON_POST__(msg);
            }
          },
          getState: function () {
            return window.__LOA_PERSISTED__ || null;
          },
          setState: function (st) {
            window.__LOA_PERSISTED__ = st;
          },
        };

  var rootEl = document.getElementById("loa-root");
  var menuEl = document.getElementById("loa-menu");
  var tipEl = document.getElementById("loa-tooltip");
  var modalBackdropEl = document.getElementById("loa-modal-backdrop");
  var toastEl = document.getElementById("loa-toast");

  var boot = window.__LOA_BOOT__ || {};
  var surface =
    boot.surface ||
    (document.body && document.body.dataset.surface) ||
    "monitor";
  var rawInitStyle =
    boot.uiStyle ||
    boot.style ||
    (document.body && (document.body.dataset.uiStyle || document.body.dataset.style)) ||
    "score";

  function normalizeClientStyle(raw) {
    return raw === "merged" ? "merged" : "score";
  }

  var currentStyle = normalizeClientStyle(rawInitStyle);

  // Persistent client UI state — NEVER wiped by state refreshes, elapsed ticks, or style switches.
  var ui = {
    surface: surface,
    style: currentStyle,
    rawPayload: boot.payload || {},
    model: null,
    openPeekId: "",
    detailCache: {}, // itemId -> { loading, kind, userText, assistantText, turn, resultText, excerpt, errorReason, inbox, digest, error }
    openMore: {}, // parentKey -> boolean ("还有 N 个")
    localFold: {}, // sectionKey -> boolean (monitor card folds, etc.)
    pendingFolds: {}, // key -> { kind, cardId, targetKey, value, prev, seq, expectsFoldResult, expiresAt }
    foldSeq: 0,
    drafts: {}, // draftKey -> string (survives refreshes & style switches!)
    activeModal: null, // { kind, ... }
    openMenu: null, // { kind, anchorRect, items }
    toastTimer: null,
    pendingPayloadDuringDrag: null,
    pendingElapsedDuringDrag: null,
    rowTokens: {},
    rowTokenSeq: 0,
    timelineTooltipBound: false,
    scorePrepared: null,
    scoreNowSec: Math.floor(Date.now() / 1000),
    scoreState: null,
  };

  ui.scoreState = {
    win: 8,
    open: null,
    fold: { side: {}, mon: {} },
    tabs: {},
    expanded: new Set(),
    roundSel: {},
    idle: false,
    hover: null,
    seen: new Set(),
    approve: null,
    lock: {},
    sig: {},
    detailCache: ui.detailCache,
    drafts: ui.drafts,
    width: surface === "sidebar" ? 340 : 560,
    renderDelegateFormHtml: function (card, model) {
      return renderSharedDelegateFormHtml(card, model);
    },
    renderQuickSendPickerHtml: function (conv, model) {
      return renderSharedQuickSendPickerHtml(conv, model);
    },
    renderInlineTaskBoxHtml: function (task, model) {
      return renderSharedInlineTaskBoxHtml(task, model);
    },
  };

  function post(msg) {
    if (!msg || typeof msg !== "object") return;
    vscodeApi.postMessage(msg);
  }

  function showToast(text, tone) {
    if (!toastEl || !text) return;
    clearTimeout(ui.toastTimer);
    toastEl.textContent = String(text);
    toastEl.dataset.tone = tone || "info";
    toastEl.hidden = false;
    toastEl.classList.add("is-show");
    ui.toastTimer = setTimeout(function () {
      toastEl.classList.remove("is-show");
      toastEl.hidden = true;
    }, 3200);
  }

  function getRenderer(styleName) {
    var s = normalizeClientStyle(styleName);
    if (s === "merged" && window.LoaMergedRenderer) return window.LoaMergedRenderer;
    if (window.LoaScoreRenderer) return window.LoaScoreRenderer;
    return window.LoaMergedRenderer || null;
  }

  function getScoreModel() {
    var raw = ui.rawPayload || {};
    var sm = raw.score && typeof raw.score === "object" ? raw.score : null;
    if (!sm) {
      sm = {
        now: Math.floor(Date.now() / 1000),
        cards: [],
        convs: [],
        tasks: [],
        rts: [],
        quota: [],
        hand: [],
        live: true,
        windowHours: ui.scoreState ? ui.scoreState.win : 8,
        paused: Boolean(raw.paused || (raw.viewModel && raw.viewModel.paused)),
        restartBannerText: raw.restartBannerText || "",
        readiness: raw.readiness || null,
        installedClis: raw.installedClis || null,
        launchClis: raw.launchClis,
        supportsDelegation: raw.supportsDelegation,
        roster: raw.roster,
        openDelegateForm: raw.openDelegateForm || null,
        delegateRoster: raw.delegateRoster,
        delegateResumeOptions: raw.delegateResumeOptions,
        rosterUnavailable: raw.rosterUnavailable,
        openFollowUp: raw.openFollowUp || null,
        openSendToTask: raw.openSendToTask || null,
        openQuickSendPicker: raw.openQuickSendPicker || null,
        quickSendPickerTargets: raw.quickSendPickerTargets,
        quickSendFeedback: raw.quickSendFeedback || null,
        roundtableUi: raw.roundtableUi,
      };
    }
    return sm;
  }

  function syncScoreWindowFromPayload(raw) {
    if (!raw || !ui.scoreState) return;
    var w =
      (raw.score && raw.score.windowHours) ||
      raw.scoreWindowHours;
    if (w === 3 || w === 8 || w === 24) {
      ui.scoreState.win = w;
    }
  }

  function monFoldKeyForScoreCard(cardId) {
    return cardId === "loose" ? "mon-card:__unattached__" : "mon-card:card:" + cardId;
  }

  function scoreCardIdFromMonFoldKey(fk) {
    if (fk === "mon-card:__unattached__") return "loose";
    if (fk.indexOf("mon-card:card:") === 0) return fk.slice("mon-card:card:".length);
    if (fk.indexOf("mon-card:") === 0) return fk.slice("mon-card:".length);
    return fk;
  }

  function scoreKeyFromItemId(itemId, prepared) {
    if (!itemId) return "";
    if (itemId.indexOf("conv:") === 0) return itemId.slice(5);
    if (itemId.indexOf("term:") === 0) return itemId;
    if (itemId.indexOf("rt:") === 0) return itemId.slice(3);
    if (itemId.indexOf("task:") === 0) {
      var tid = itemId.slice(5);
      if (prepared && prepared.byTask && prepared.byTask[tid]) {
        return prepared.byTask[tid].key;
      }
      if (prepared && prepared.works && prepared.works[tid]) {
        return tid;
      }
      return tid;
    }
    return itemId;
  }

  function itemIdFromScoreKey(scoreKey, prepared) {
    if (!scoreKey) return "";
    if (prepared && prepared.works && prepared.works[scoreKey]) {
      var w = prepared.works[scoreKey];
      var lastRun = w.runs && w.runs.length ? w.runs[w.runs.length - 1] : null;
      return lastRun ? "task:" + lastRun.id : "task:" + scoreKey;
    }
    if (prepared && prepared.convBy && prepared.convBy[scoreKey]) {
      return scoreKey.indexOf("term:") === 0 ? scoreKey : "conv:" + scoreKey;
    }
    if (prepared && prepared.rtBy && prepared.rtBy[scoreKey]) {
      return "rt:" + scoreKey;
    }
    if (scoreKey.indexOf("term:") === 0) return scoreKey;
    if (scoreKey.indexOf("conv:") === 0 || scoreKey.indexOf("task:") === 0 || scoreKey.indexOf("rt:") === 0) {
      return scoreKey;
    }
    return "conv:" + scoreKey;
  }

  function setCardCollapsedInPayload(raw, cardId, collapsed) {
    if (!raw || !cardId) return;
    if (raw.score && Array.isArray(raw.score.cards)) {
      for (var i = 0; i < raw.score.cards.length; i++) {
        if (raw.score.cards[i] && raw.score.cards[i].id === cardId) {
          raw.score.cards[i].collapsed = Boolean(collapsed);
        }
      }
    }
    if (raw.viewModel && Array.isArray(raw.viewModel.cards)) {
      for (var j = 0; j < raw.viewModel.cards.length; j++) {
        if (raw.viewModel.cards[j] && raw.viewModel.cards[j].cardId === cardId) {
          raw.viewModel.cards[j].collapsed = Boolean(collapsed);
        }
      }
    }
  }

  function setTreeNodeExpandedInTree(nodes, nodeKey, expanded) {
    if (!Array.isArray(nodes)) return false;
    var changed = false;
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      if (!n) continue;
      if (n.nodeKey === nodeKey) {
        n.isExpanded = expanded;
        changed = true;
      }
      if (Array.isArray(n.children) && setTreeNodeExpandedInTree(n.children, nodeKey, expanded)) {
        changed = true;
      }
    }
    return changed;
  }

  function getTreeNodeExpandedInPayload(raw, nodeKey) {
    if (!raw) return null;
    function scanNodes(nodes) {
      if (!Array.isArray(nodes)) return null;
      for (var i = 0; i < nodes.length; i++) {
        var n = nodes[i];
        if (!n) continue;
        if (n.nodeKey === nodeKey) return n.isExpanded !== false;
        var sub = scanNodes(n.children);
        if (sub !== null) return sub;
      }
      return null;
    }
    var vm = raw.viewModel;
    if (vm && Array.isArray(vm.cards)) {
      for (var ci = 0; ci < vm.cards.length; ci++) {
        var c = vm.cards[ci];
        if (!c) continue;
        var cnList = Array.isArray(c.conversationNodes) ? c.conversationNodes : [];
        for (var cni = 0; cni < cnList.length; cni++) {
          var r1 = scanNodes(cnList[cni].activeTaskTree);
          if (r1 !== null) return r1;
          var r2 = scanNodes(cnList[cni].finishedTaskTree);
          if (r2 !== null) return r2;
        }
        var r3 = scanNodes(c.cardDirectActiveTree);
        if (r3 !== null) return r3;
        var r4 = scanNodes(c.cardDirectFinishedTree);
        if (r4 !== null) return r4;
      }
    }
    if (Array.isArray(raw.cardGroups)) {
      for (var gi = 0; gi < raw.cardGroups.length; gi++) {
        var r5 = scanNodes(raw.cardGroups[gi] && raw.cardGroups[gi].nodes);
        if (r5 !== null) return r5;
      }
    }
    return null;
  }

  function setFinishedExpandedInPayload(raw, targetKey, expanded) {
    if (!raw) return;
    if (targetKey === "__mon__") {
      raw.finishedExpanded = expanded;
      return;
    }
    var vm = raw.viewModel;
    if (!vm) return;
    if (Array.isArray(vm.cards)) {
      for (var ci = 0; ci < vm.cards.length; ci++) {
        var c = vm.cards[ci];
        if (!c) continue;
        if (c.cardDirectFinishedNodeKey === targetKey) {
          c.cardDirectFinishedExpanded = expanded;
        }
        var cns = Array.isArray(c.conversationNodes) ? c.conversationNodes : [];
        for (var cni = 0; cni < cns.length; cni++) {
          if (cns[cni] && cns[cni].finishedNodeKey === targetKey) {
            cns[cni].finishedExpanded = expanded;
          }
        }
      }
    }
    if (vm.ungroupedFinishedNodeKey === targetKey) {
      vm.ungroupedFinishedExpanded = expanded;
    }
    if (vm.ownerUnverifiedFinishedNodeKey === targetKey) {
      vm.ownerUnverifiedFinishedExpanded = expanded;
    }
  }

  function getFinishedExpandedInPayload(raw, targetKey) {
    if (!raw) return null;
    if (targetKey === "__mon__") return Boolean(raw.finishedExpanded);
    var vm = raw.viewModel;
    if (!vm) return null;
    if (Array.isArray(vm.cards)) {
      for (var ci = 0; ci < vm.cards.length; ci++) {
        var c = vm.cards[ci];
        if (!c) continue;
        if (c.cardDirectFinishedNodeKey === targetKey) return Boolean(c.cardDirectFinishedExpanded);
        var cns = Array.isArray(c.conversationNodes) ? c.conversationNodes : [];
        for (var cni = 0; cni < cns.length; cni++) {
          if (cns[cni] && cns[cni].finishedNodeKey === targetKey) return Boolean(cns[cni].finishedExpanded);
        }
      }
    }
    if (vm.ungroupedFinishedNodeKey === targetKey) return Boolean(vm.ungroupedFinishedExpanded);
    if (vm.ownerUnverifiedFinishedNodeKey === targetKey) return Boolean(vm.ownerUnverifiedFinishedExpanded);
    return null;
  }

  function applyPendingFoldsToPayload(raw) {
    if (!raw || !ui.pendingFolds) return;
    var now = Date.now();
    var keys = Object.keys(ui.pendingFolds);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      var p = ui.pendingFolds[k];
      if (!p) continue;
      if (p.expectsFoldResult) {
        if (p.kind === "card" && p.cardId) {
          setCardCollapsedInPayload(raw, p.cardId, p.value);
          if (ui.scoreState && ui.scoreState.fold && ui.scoreState.fold.side) {
            ui.scoreState.fold.side[p.cardId] = Boolean(p.value);
          }
        }
        continue;
      }
      // Non-foldResult optimistic folds clear automatically once incoming state matches or expires
      var incomingVal = null;
      if (p.kind === "finished") {
        incomingVal = getFinishedExpandedInPayload(raw, p.targetKey);
      } else if (p.kind === "tree") {
        incomingVal = getTreeNodeExpandedInPayload(raw, p.targetKey);
      } else if (p.kind === "rtgroup") {
        var rtUi = raw.roundtableUi || (raw.score && raw.score.roundtableUi);
        if (rtUi && rtUi.groupExpanded && typeof rtUi.groupExpanded[p.targetKey] === "boolean") {
          incomingVal = rtUi.groupExpanded[p.targetKey];
        }
      } else if (p.kind === "rtsec") {
        if (typeof raw.roundtablesCollapsed === "boolean") incomingVal = raw.roundtablesCollapsed;
      } else if (p.kind === "quota") {
        if (raw.quota && typeof raw.quota.collapsed === "boolean") incomingVal = raw.quota.collapsed;
      }
      if (incomingVal === p.value || now > p.expiresAt) {
        delete ui.pendingFolds[k];
        continue;
      }
      // Overlay optimistic fold onto stale incoming payload
      if (p.kind === "finished") {
        setFinishedExpandedInPayload(raw, p.targetKey, p.value);
      } else if (p.kind === "tree") {
        var vm = raw.viewModel;
        if (vm && Array.isArray(vm.cards)) {
          for (var ci = 0; ci < vm.cards.length; ci++) {
            var c = vm.cards[ci];
            if (!c) continue;
            var cns = Array.isArray(c.conversationNodes) ? c.conversationNodes : [];
            for (var cni = 0; cni < cns.length; cni++) {
              setTreeNodeExpandedInTree(cns[cni].activeTaskTree, p.targetKey, p.value);
              setTreeNodeExpandedInTree(cns[cni].finishedTaskTree, p.targetKey, p.value);
            }
            setTreeNodeExpandedInTree(c.cardDirectActiveTree, p.targetKey, p.value);
            setTreeNodeExpandedInTree(c.cardDirectFinishedTree, p.targetKey, p.value);
          }
        }
        if (Array.isArray(raw.cardGroups)) {
          for (var gi = 0; gi < raw.cardGroups.length; gi++) {
            setTreeNodeExpandedInTree(raw.cardGroups[gi] && raw.cardGroups[gi].nodes, p.targetKey, p.value);
          }
        }
      } else if (p.kind === "rtgroup") {
        if (!raw.roundtableUi) raw.roundtableUi = {};
        if (!raw.roundtableUi.groupExpanded) raw.roundtableUi.groupExpanded = {};
        raw.roundtableUi.groupExpanded[p.targetKey] = p.value;
        if (raw.score) {
          if (!raw.score.roundtableUi) raw.score.roundtableUi = {};
          if (!raw.score.roundtableUi.groupExpanded) raw.score.roundtableUi.groupExpanded = {};
          raw.score.roundtableUi.groupExpanded[p.targetKey] = p.value;
        }
      } else if (p.kind === "rtsec") {
        raw.roundtablesCollapsed = p.value;
      } else if (p.kind === "quota") {
        if (raw.quota) raw.quota.collapsed = p.value;
      }
    }
  }

  function registerOptimisticFold(foldKey, kind, targetKey, value, prev, expectsFoldResult) {
    var seq = ++ui.foldSeq;
    ui.pendingFolds[foldKey] = {
      kind: kind,
      cardId: kind === "card" ? targetKey : "",
      targetKey: targetKey,
      value: Boolean(value),
      prev: Boolean(prev),
      seq: seq,
      expectsFoldResult: Boolean(expectsFoldResult),
      expiresAt: expectsFoldResult ? 0 : Date.now() + 2500,
    };
    return seq;
  }

  // ---- Style switching WITHOUT webview reload (keeps folds, open item, drafts, scroll) ----
  function applyStyle(nextStyle, opts) {
    var clean = normalizeClientStyle(nextStyle);
    var scrollYBefore = window.scrollY || document.documentElement.scrollTop || 0;
    var scrollXBefore = window.scrollX || document.documentElement.scrollLeft || 0;

    // Capture any active input draft before switching DOM structure.
    captureActiveDraftsFromDom();

    // Synchronize open item & folds bidirectionally across score <-> merged
    var prefix = ui.surface === "sidebar" ? "side " : "mon ";
    var scoreRenderer = window.LoaScoreRenderer;
    if (clean === "merged" && ui.style === "score") {
      if (ui.scoreState && ui.scoreState.open) {
        var rawOpenKey = ui.scoreState.open.replace(/^(?:mon|side)\s+/, "");
        ui.openPeekId = itemIdFromScoreKey(rawOpenKey, ui.scorePrepared);
      } else {
        ui.openPeekId = "";
      }
    } else if (clean === "score" && ui.style === "merged") {
      var prep = ui.scorePrepared || (scoreRenderer ? scoreRenderer.prepare(getScoreModel(), ui.scoreNowSec, ui.scoreState) : null);
      if (ui.openPeekId) {
        var sk = scoreKeyFromItemId(ui.openPeekId, prep);
        ui.scoreState.open = sk ? prefix + sk : null;
      } else {
        ui.scoreState.open = null;
      }
    }

    // Keep monitor card folds and sidebar card folds synchronized in both directions
    if (ui.scoreState && ui.scoreState.fold) {
      var monFolds = ui.scoreState.fold.mon || {};
      var mKeys = Object.keys(monFolds);
      for (var mi = 0; mi < mKeys.length; mi++) {
        var lfKey = monFoldKeyForScoreCard(mKeys[mi]);
        if (clean === "merged") {
          ui.localFold[lfKey] = Boolean(monFolds[mKeys[mi]]);
        }
      }
      var lfKeys = Object.keys(ui.localFold);
      for (var lfi = 0; lfi < lfKeys.length; lfi++) {
        if (lfKeys[lfi].indexOf("mon-card:") === 0 && clean === "score") {
          monFolds[scoreCardIdFromMonFoldKey(lfKeys[lfi])] = Boolean(ui.localFold[lfKeys[lfi]]);
        }
      }
      if (ui.rawPayload && ui.rawPayload.viewModel && Array.isArray(ui.rawPayload.viewModel.cards)) {
        for (var ci = 0; ci < ui.rawPayload.viewModel.cards.length; ci++) {
          var vc = ui.rawPayload.viewModel.cards[ci];
          if (vc && vc.cardId && typeof ui.scoreState.fold.side[vc.cardId] === "boolean") {
            setCardCollapsedInPayload(ui.rawPayload, vc.cardId, ui.scoreState.fold.side[vc.cardId]);
          }
        }
      }
    }

    ui.style = clean;
    document.documentElement.dataset.uiStyle = clean;
    if (document.body) {
      document.body.dataset.uiStyle = clean;
      document.body.dataset.style = clean;
    }
    var scoreLink = document.getElementById("loa-style-score");
    var mergedLink = document.getElementById("loa-style-merged");
    if (scoreLink) scoreLink.disabled = clean !== "score";
    if (mergedLink) mergedLink.disabled = clean !== "merged";

    renderIncremental(true);

    if (!opts || opts.preserveScroll !== false) {
      window.scrollTo(scrollXBefore, scrollYBefore);
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(function () {
          window.scrollTo(scrollXBefore, scrollYBefore);
        });
      }
    }
  }

  function captureActiveDraftsFromDom() {
    if (!rootEl) return;
    var fields = rootEl.querySelectorAll("[data-draft-key]");
    for (var i = 0; i < fields.length; i++) {
      var el = fields[i];
      var key = el.getAttribute("data-draft-key");
      if (key && typeof el.value === "string") {
        ui.drafts[key] = el.value;
      }
    }
    if (modalBackdropEl && !modalBackdropEl.hidden) {
      var mFields = modalBackdropEl.querySelectorAll("[data-draft-key]");
      for (var j = 0; j < mFields.length; j++) {
        var mel = mFields[j];
        var mkey = mel.getAttribute("data-draft-key");
        if (mkey && typeof mel.value === "string") {
          ui.drafts[mkey] = mel.value;
        }
      }
    }
  }

  function restoreDraftsIntoDom(container) {
    if (!container) return;
    var fields = container.querySelectorAll("[data-draft-key]");
    for (var i = 0; i < fields.length; i++) {
      var el = fields[i];
      var key = el.getAttribute("data-draft-key");
      if (key && Object.prototype.hasOwnProperty.call(ui.drafts, key)) {
        if (el.value !== ui.drafts[key]) {
          el.value = ui.drafts[key];
        }
      }
    }
  }

  // ---- Focus-safe, scroll-safe incremental DOM morphing ----
  function snapshotFocusState() {
    var active = document.activeElement;
    if (!active || !rootEl || !rootEl.contains(active)) return null;
    var patchKey =
      active.getAttribute("data-focus-key") ||
      active.getAttribute("data-draft-key") ||
      active.getAttribute("data-item") ||
      active.id ||
      "";
    if (!patchKey) return null;
    var isText =
      active.tagName === "TEXTAREA" ||
      (active.tagName === "INPUT" &&
        active.type !== "checkbox" &&
        active.type !== "radio" &&
        active.type !== "button");
    return {
      key: patchKey,
      isText: isText,
      value: isText ? active.value : undefined,
      selStart: isText ? active.selectionStart : null,
      selEnd: isText ? active.selectionEnd : null,
      tag: active.tagName,
    };
  }

  function restoreFocusState(snap) {
    if (!snap || !rootEl) return;
    var sel =
      '[data-focus-key="' +
      cssEsc(snap.key) +
      '"], [data-draft-key="' +
      cssEsc(snap.key) +
      '"], [data-item="' +
      cssEsc(snap.key) +
      '"]';
    var target = rootEl.querySelector(sel) || document.getElementById(snap.key);
    if (!target) return;
    if (snap.isText && typeof snap.value === "string" && target.value !== snap.value) {
      target.value = snap.value;
    }
    try {
      target.focus({ preventScroll: true });
      if (
        snap.isText &&
        typeof snap.selStart === "number" &&
        typeof target.setSelectionRange === "function"
      ) {
        target.setSelectionRange(snap.selStart, snap.selEnd ?? snap.selStart);
      }
    } catch (_e) {
      // ignore focus restoration failures
    }
  }

  function cssEsc(val) {
    if (window.CSS && typeof window.CSS.escape === "function") {
      return window.CSS.escape(String(val));
    }
    return String(val).replace(/["\\]/g, "\\$&");
  }

  function syncAttributes(existing, incoming) {
    var i;
    var oldAttrs = existing.attributes;
    for (i = oldAttrs.length - 1; i >= 0; i--) {
      var name = oldAttrs[i].name;
      if (!incoming.hasAttribute(name)) {
        existing.removeAttribute(name);
      }
    }
    var newAttrs = incoming.attributes;
    for (i = 0; i < newAttrs.length; i++) {
      var attr = newAttrs[i];
      if (existing.getAttribute(attr.name) !== attr.value) {
        existing.setAttribute(attr.name, attr.value);
      }
    }
  }

  function isEditableInput(el) {
    if (!el || el.nodeType !== 1) return false;
    var tag = el.tagName;
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
  }

  function morphNode(existing, incoming) {
    if (!existing || !incoming) return;
    if (existing.nodeType !== incoming.nodeType || existing.nodeName !== incoming.nodeName) {
      existing.replaceWith(incoming.cloneNode(true));
      return;
    }
    if (existing.nodeType === 3) {
      if (existing.nodeValue !== incoming.nodeValue) {
        existing.nodeValue = incoming.nodeValue;
      }
      return;
    }
    if (existing.nodeType !== 1) return;

    // Never clobber an active text input / textarea while user is typing!
    if (isEditableInput(existing) && document.activeElement === existing) {
      return;
    }

    // Preserve user draft value on editable inputs even when not focused.
    var draftKey = existing.getAttribute("data-draft-key");
    if (isEditableInput(existing) && draftKey && Object.prototype.hasOwnProperty.call(ui.drafts, draftKey)) {
      syncAttributes(existing, incoming);
      if (existing.value !== ui.drafts[draftKey]) {
        existing.value = ui.drafts[draftKey];
      }
      return;
    }

    // SVG subtrees replace cleanly when markup differs (avoids namespace quirks).
    if (existing.namespaceURI === "http://www.w3.org/2000/svg") {
      if (existing.outerHTML !== incoming.outerHTML) {
        existing.replaceWith(incoming.cloneNode(true));
      }
      return;
    }

    syncAttributes(existing, incoming);

    if (isEditableInput(existing)) {
      if (existing.tagName === "SELECT") {
        // Sync options and value
        if (existing.innerHTML !== incoming.innerHTML) {
          existing.innerHTML = incoming.innerHTML;
        }
        existing.value = incoming.value;
      } else if (existing.type === "checkbox" || existing.type === "radio") {
        existing.checked = incoming.checked;
      } else if (existing.value !== incoming.value) {
        existing.value = incoming.value;
      }
      return;
    }

    morphChildren(existing, incoming);
  }

  function morphChildren(parentEl, incomingEl) {
    var existingByKey = {};
    var oldKids = Array.prototype.slice.call(parentEl.childNodes);
    for (var i = 0; i < oldKids.length; i++) {
      var k = oldKids[i].nodeType === 1 ? oldKids[i].getAttribute("data-patch-key") : "";
      if (k) existingByKey[k] = oldKids[i];
    }

    var newKids = Array.prototype.slice.call(incomingEl.childNodes);
    var usedNodes = new Set();

    for (var idx = 0; idx < newKids.length; idx++) {
      var inc = newKids[idx];
      var curAtIdx = parentEl.childNodes[idx] || null;
      var incKey = inc.nodeType === 1 ? inc.getAttribute("data-patch-key") : "";
      var matched = incKey && existingByKey[incKey] && !usedNodes.has(existingByKey[incKey])
        ? existingByKey[incKey]
        : null;

      if (matched) {
        usedNodes.add(matched);
        if (matched !== curAtIdx) {
          parentEl.insertBefore(matched, curAtIdx);
        }
        morphNode(matched, inc);
      } else if (
        curAtIdx &&
        !usedNodes.has(curAtIdx) &&
        !(curAtIdx.nodeType === 1 && curAtIdx.getAttribute("data-patch-key")) &&
        curAtIdx.nodeType === inc.nodeType &&
        curAtIdx.nodeName === inc.nodeName
      ) {
        usedNodes.add(curAtIdx);
        morphNode(curAtIdx, inc);
      } else {
        var cloned = inc.cloneNode(true);
        usedNodes.add(cloned);
        parentEl.insertBefore(cloned, curAtIdx);
      }
    }

    // Remove extra trailing/unused old nodes
    while (parentEl.childNodes.length > newKids.length) {
      parentEl.removeChild(parentEl.lastChild);
    }
  }

  function trackRowIdentityTokens() {
    if (!rootEl) return;
    var items = rootEl.querySelectorAll("[data-item]");
    for (var i = 0; i < items.length; i++) {
      var id = items[i].getAttribute("data-item");
      if (!id) continue;
      if (!items[i].dataset.rowToken) {
        ui.rowTokenSeq += 1;
        items[i].dataset.rowToken = String(ui.rowTokenSeq);
      }
      ui.rowTokens[id] = Number(items[i].dataset.rowToken);
    }
  }

  function unpairOverflowingTwins() {
    if (!rootEl) return;
    var twinsList = rootEl.querySelectorAll(".loa-twins");
    for (var i = 0; i < twinsList.length; i++) {
      var pair = twinsList[i];
      var titles = pair.querySelectorAll(".loa-twin-title");
      var overflows = false;
      for (var j = 0; j < titles.length; j++) {
        if (titles[j].scrollWidth > titles[j].clientWidth + 1) {
          overflows = true;
          break;
        }
      }
      if (overflows) {
        pair.classList.remove("loa-twins");
        pair.classList.add("loa-twins-unpaired");
      }
    }
  }

  function hydrateUiModelForScore(scoreModel) {
    if (!ui.model) ui.model = { itemIndex: {}, stagedByTarget: {} };
    if (!ui.model.itemIndex) ui.model.itemIndex = {};
    if (!ui.model.stagedByTarget) ui.model.stagedByTarget = {};
    if (!scoreModel) return;

    var convs = Array.isArray(scoreModel.convs) ? scoreModel.convs : [];
    for (var i = 0; i < convs.length; i++) {
      var c = convs[i];
      if (!c || !c.id) continue;
      var cItemId = c.id.indexOf("term:") === 0 ? c.id : "conv:" + c.id;
      var existingC = ui.model.itemIndex[cItemId] || {};
      ui.model.itemIndex[cItemId] = Object.assign(
        {
          kind: "conversation",
          itemKind: "conversation",
          itemId: cItemId,
          rowType: c.isPendingTerminal ? "pending_terminal" : "session",
          sessionKey: c.isPendingTerminal ? null : c.id,
          termId: c.termId || null,
          cardId: c.card || null,
          cli: c.cli,
          cliLabel: Rules.cliLabel(c.cli),
          title: c.title,
          turnCount: typeof c.turns === "number" ? c.turns : 0,
          isClosed: Boolean(c.closed),
          isRunning: Boolean(c.liveRunning),
          isUnread: Boolean(c.unread),
          latestPromptPreview: c.latestPrompt || "",
          note: c.note || "",
        },
        existingC
      );
    }

    var tasks = Array.isArray(scoreModel.tasks) ? scoreModel.tasks : [];
    for (var j = 0; j < tasks.length; j++) {
      var t = tasks[j];
      if (!t || !t.id) continue;
      var tItemId = "task:" + t.id;
      var existingT = ui.model.itemIndex[tItemId] || {};
      ui.model.itemIndex[tItemId] = Object.assign(
        {
          kind: "task",
          itemKind: "task",
          itemId: tItemId,
          taskId: t.id,
          workId: t.workId || t.id,
          cardId: t.card || null,
          cli: t.cli,
          cliLabel: Rules.cliLabel(t.cli),
          role: t.role || "worker",
          isCommander: t.role === "commander",
          title: t.title || t.id,
          shortTitle: t.title || t.id,
          status: t.status,
          isActive: Rules.isActiveTaskStatus(t.status),
          isFinished: Rules.isFinishedTaskStatus(t.status),
          isUnread: Boolean(t.unread),
          tooltip: t.excerpt || t.title || t.id,
        },
        existingT
      );
    }

    var rts = Array.isArray(scoreModel.rts) ? scoreModel.rts : [];
    for (var r = 0; r < rts.length; r++) {
      var rt = rts[r];
      if (!rt || !rt.id) continue;
      var rtItemId = "rt:" + rt.id;
      ui.model.itemIndex[rtItemId] = Object.assign(
        {
          kind: "roundtable",
          itemKind: "roundtable",
          itemId: rtItemId,
          roundtableId: rt.id,
          cardId: rt.card || null,
          title: rt.title || rt.id,
          isTerminal: Boolean(rt.isTerminal),
        },
        ui.model.itemIndex[rtItemId] || {}
      );
    }

    var staged = Array.isArray(scoreModel.staged) ? scoreModel.staged : [];
    for (var s = 0; s < staged.length; s++) {
      var b = staged[s];
      if (b && b.status === "staged" && b.targetKey && !ui.model.stagedByTarget[b.targetKey]) {
        ui.model.stagedByTarget[b.targetKey] = b;
      }
    }
    if (!ui.model.roster && Array.isArray(scoreModel.roster)) {
      ui.model.roster = scoreModel.roster;
    }
    if (!ui.model.delegateRoster && Array.isArray(scoreModel.delegateRoster)) {
      ui.model.delegateRoster = scoreModel.delegateRoster;
    }
  }

  function applyScoreHoverClasses(clean) {
    if (ui.style !== "score" || ui.surface !== "monitor" || !rootEl) return;
    var prepared = ui.scorePrepared;
    var works = (prepared && prepared.works) || {};
    var valid = clean && works[clean] ? clean : null;
    ui.scoreState.hover = valid;
    var sections = rootEl.querySelectorAll("[data-score]");
    for (var i = 0; i < sections.length; i++) {
      var s = sections[i];
      var parts = Array.prototype.slice.call(s.querySelectorAll("svg .part"));
      var on = Boolean(valid && parts.some(function (e) { return e.getAttribute("data-part") === valid; }));
      s.classList.toggle("pick", on);
      for (var j = 0; j < parts.length; j++) {
        var e = parts[j];
        var dp = e.getAttribute("data-part");
        var dup = e.getAttribute("data-up");
        var sel =
          on &&
          (dp === valid ||
            dup === valid ||
            (works[valid] && works[valid].parentW && works[valid].parentW.key === dp));
        e.classList.toggle("sel", Boolean(sel));
      }
    }
  }

  function renderIncremental(forceFull) {
    if (!rootEl) return;
    // Never mutate DOM while a drag is actively in progress!
    if (drag && drag.started) {
      return;
    }
    var renderer = getRenderer(ui.style);
    if (!renderer) return;

    captureActiveDraftsFromDom();
    var focusSnap = snapshotFocusState();
    var scrollY = window.scrollY || document.documentElement.scrollTop || 0;

    applyPendingFoldsToPayload(ui.rawPayload);
    syncScoreWindowFromPayload(ui.rawPayload);
    ui.model = Rules.normalizePayload(ui.surface, ui.rawPayload);

    if (ui.style === "score" && renderer === window.LoaScoreRenderer) {
      var scoreModel = getScoreModel();
      hydrateUiModelForScore(scoreModel);
      if (Array.isArray(scoreModel.cards)) {
        for (var ci = 0; ci < scoreModel.cards.length; ci++) {
          var sc = scoreModel.cards[ci];
          if (!sc || !sc.id) continue;
          var pend = ui.pendingFolds["card:" + sc.id];
          if (pend) {
            sc.collapsed = pend.value;
            ui.scoreState.fold.side[sc.id] = pend.value;
          } else {
            ui.scoreState.fold.side[sc.id] = Boolean(sc.collapsed);
          }
        }
      }
      var curWidth = rootEl.clientWidth || window.innerWidth || (ui.surface === "sidebar" ? 340 : 560);
      ui.scoreState.width = curWidth;
      var nowSec = Number.isFinite(scoreModel.now) ? scoreModel.now : Math.floor(Date.now() / 1000);
      var prepared = renderer.prepare(scoreModel, nowSec, ui.scoreState);
      ui.scorePrepared = prepared;
      ui.scoreNowSec = nowSec;
      var prefix = ui.surface === "sidebar" ? "side " : "mon ";
      if (ui.openPeekId && !ui.scoreState.open) {
        var openKey = scoreKeyFromItemId(ui.openPeekId, prepared);
        if (openKey) ui.scoreState.open = prefix + openKey;
      }

      var scoreHtml =
        ui.surface === "sidebar"
          ? renderer.renderSidebar(prepared, nowSec, ui.scoreState)
          : renderer.renderMonitor(prepared, nowSec, ui.scoreState);

      var firstCls = rootEl.firstElementChild ? rootEl.firstElementChild.className : "";
      var sameSurfaceRoot = firstCls.indexOf(ui.surface === "sidebar" ? "score-side" : "score-mon") >= 0;
      if (forceFull || !rootEl.firstChild || !sameSurfaceRoot) {
        rootEl.innerHTML = scoreHtml;
      } else {
        var scoreWrapper = document.createElement("div");
        scoreWrapper.innerHTML = scoreHtml;
        morphChildren(rootEl, scoreWrapper);
      }

      restoreDraftsIntoDom(rootEl);
      trackRowIdentityTokens();
      restoreFocusState(focusSnap);
      if (ui.surface === "monitor") {
        renderer.drawMonitorSvgs(rootEl, prepared, nowSec, ui.scoreState);
        if (ui.scoreState.hover) {
          applyScoreHoverClasses(ui.scoreState.hover);
        }
      }

      if (Math.abs((window.scrollY || 0) - scrollY) > 2) {
        window.scrollTo(window.scrollX || 0, scrollY);
      }
      return;
    }

    var ctx = {
      surface: ui.surface,
      style: ui.style,
      model: ui.model,
      openPeekId: ui.openPeekId,
      detailCache: ui.detailCache,
      openMore: ui.openMore,
      localFold: ui.localFold,
      drafts: ui.drafts,
      containerWidth: rootEl.clientWidth || window.innerWidth || 420,
      renderPeekHtml: renderPeekPanelHtml,
      renderTimelineSvg: renderSharedTimelineHtml,
      renderRoundtablesHtml: renderSharedRoundtableDetailHtml,
      renderDelegateFormHtml: renderSharedDelegateFormHtml,
      renderQuickSendPickerHtml: renderSharedQuickSendPickerHtml,
      renderInlineTaskBoxHtml: renderSharedInlineTaskBoxHtml,
    };

    var html =
      ui.surface === "sidebar"
        ? renderer.renderSidebar(ctx)
        : renderer.renderMonitor(ctx);

    if (forceFull || !rootEl.firstChild) {
      rootEl.innerHTML = html;
    } else {
      var wrapper = document.createElement("div");
      wrapper.innerHTML = html;
      morphChildren(rootEl, wrapper);
    }

    restoreDraftsIntoDom(rootEl);
    unpairOverflowingTwins();
    trackRowIdentityTokens();
    restoreFocusState(focusSnap);

    // Preserve scroll position against any layout adjustment.
    if (Math.abs((window.scrollY || 0) - scrollY) > 2) {
      window.scrollTo(window.scrollX || 0, scrollY);
    }
  }

  // ---- Lightweight elapsed-only DOM patch (zero rebuild, zero scroll/focus/draft disruption) ----
  function applyElapsedPatch(ep) {
    if (!ep || typeof ep !== "object") return;
    if (drag && drag.started) {
      ui.pendingElapsedDuringDrag = ep;
      return;
    }
    if (ep.timeline) {
      ui.rawPayload = Object.assign({}, ui.rawPayload, {
        version: ep.version != null ? ep.version : ui.rawPayload.version,
        timeline: ep.timeline,
      });
    }
    if (ui.style === "score" && window.LoaScoreRenderer) {
      var nowSec = Number.isFinite(ep.nowMs) ? Math.floor(ep.nowMs / 1000) : Math.floor(Date.now() / 1000);
      ui.scoreNowSec = nowSec;
      if (ui.rawPayload && ui.rawPayload.score) {
        ui.rawPayload.score.now = nowSec;
      }
      if (rootEl) {
        window.LoaScoreRenderer.patchTick(
          rootEl,
          ui.surface,
          ui.scorePrepared || getScoreModel(),
          nowSec,
          ui.scoreState
        );
      }
      return;
    }
    if (ep.convElapsed && typeof ep.convElapsed === "object" && rootEl) {
      var keys = Object.keys(ep.convElapsed);
      for (var i = 0; i < keys.length; i++) {
        var nk = keys[i];
        var txt = String(ep.convElapsed[nk] || "");
        var els = rootEl.querySelectorAll('[data-elapsed-node="' + cssEsc(nk) + '"]');
        for (var j = 0; j < els.length; j++) {
          if (els[j].textContent !== txt) {
            els[j].textContent = txt;
          }
        }
      }
    }
    // Update timeline clock text and timeline board in-place if mounted.
    if (ep.timeline && rootEl) {
      var clockEls = rootEl.querySelectorAll("[data-timeline-clock]");
      for (var c = 0; c < clockEls.length; c++) {
        if (ep.timeline.clockText && clockEls[c].textContent !== ep.timeline.clockText) {
          clockEls[c].textContent = ep.timeline.clockText;
        }
      }
      var tlMount = rootEl.querySelector("[data-timeline-board-mount]");
      if (tlMount && ui.model) {
        ui.model.timeline = ep.timeline;
        var nextTlHtml = renderSharedTimelineHtml({
          model: ui.model,
          style: ui.style,
        });
        var wrap = document.createElement("div");
        wrap.innerHTML = nextTlHtml;
        morphChildren(tlMount, wrap);
      }
    }
  }

  // ---- Shared Inline Detail Panel (.peek) rendered directly under clicked item ----
  function renderPeekPanelHtml(item) {
    if (!item) return "";
    var cached = ui.detailCache[item.itemId] || null;
    var isConv = item.itemKind === "conversation";
    var isBusyTask = item.itemKind === "task" && item.isActive;

    var headerTitle = item.title;
    var headerSub = isConv
      ? item.cliLabel +
        (item.turnCount !== null ? " · " + item.turnCount + " 轮" : "") +
        " · " +
        item.statusLabel
      : item.cliLabel +
        " · " +
        item.roleLabel +
        " · " +
        (item.waitingChildren ? "等待子任务" : item.statusLabel || item.status);

    var bodyHtml = "";
    if (isConv) {
      if (cached && cached.loading) {
        bodyHtml = '<p class="loa-peek-muted">正在读取最新一轮完整问答…</p>';
        if (item.latestPromptPreview) {
          bodyHtml +=
            '<div class="loa-qa-row"><b>问</b><span class="loa-selectable">' +
            esc(item.latestPromptPreview) +
            "</span></div>";
        }
      } else if (cached && (cached.userText || cached.assistantText)) {
        bodyHtml =
          (cached.turn
            ? '<div class="loa-peek-meta">第 ' +
              esc(cached.turn) +
              " 轮" +
              (cached.timestamp ? " · " + esc(cached.timestamp) : "") +
              "</div>"
            : "") +
          (cached.userText
            ? '<div class="loa-qa-row"><b>问</b><div class="loa-selectable loa-qa-text">' +
              esc(cached.userText) +
              "</div></div>"
            : "") +
          (cached.assistantText
            ? '<div class="loa-qa-row is-ans"><b>答</b><div class="loa-selectable loa-qa-text">' +
              esc(cached.assistantText) +
              "</div></div>"
            : '<p class="loa-peek-muted">该轮尚无完整回复。</p>');
      } else if (cached && cached.error) {
        bodyHtml =
          '<p class="loa-peek-muted">' +
          esc(cached.error) +
          "</p>" +
          (item.latestPromptPreview
            ? '<div class="loa-qa-row"><b>问</b><div class="loa-selectable loa-qa-text">' +
              esc(item.latestPromptPreview) +
              "</div></div>"
            : "");
      } else if (item.latestPromptPreview) {
        bodyHtml =
          '<div class="loa-qa-row"><b>问</b><div class="loa-selectable loa-qa-text">' +
          esc(item.latestPromptPreview) +
          "</div></div>";
      } else {
        bodyHtml = '<p class="loa-peek-muted">暂无完整问答记录。</p>';
      }
      if (item.note) {
        bodyHtml +=
          '<div class="loa-peek-note loa-selectable">备注：' + esc(item.note) + "</div>";
      }
    } else {
      // Task detail (progress or result, selectable text)
      var kv = [];
      if (item.elapsedText) kv.push("耗时 " + item.elapsedText);
      if (item.etaSummaryText) kv.push(item.etaSummaryText);
      if (item.lastEventText) kv.push("最近事件 " + item.lastEventText);
      if (item.usage && item.usage.weeklyShareText) kv.push(item.usage.weeklyShareText);
      if (item.usage && item.usage.tokensSummaryText) kv.push(item.usage.tokensSummaryText);
      if (item.usage && item.usage.costText) {
        var cTxt = Rules.formatCompactCostText(item.usage.costText);
        if (cTxt) kv.push(cTxt);
      }
      if (item.usage && item.usage.subtreeRollupText) kv.push(item.usage.subtreeRollupText);

      if (kv.length > 0) {
        bodyHtml +=
          '<div class="loa-peek-kv loa-selectable">' +
          kv
            .map(function (x) {
              return "<span>" + esc(x) + "</span>";
            })
            .join("") +
          "</div>";
      }

      if (cached && cached.loading) {
        bodyHtml += '<p class="loa-peek-muted">正在加载任务内容…</p>';
      } else if (cached) {
        if (cached.errorReason) {
          bodyHtml +=
            '<div class="loa-peek-err loa-selectable">' + esc(cached.errorReason) + "</div>";
        }
        var mainText = cached.resultText || cached.excerpt || "";
        if (mainText) {
          bodyHtml +=
            '<div class="loa-peek-body loa-selectable">' + esc(mainText) + "</div>";
        } else if (!cached.errorReason) {
          bodyHtml +=
            '<p class="loa-peek-muted">' +
            esc(item.isActive ? "任务正在后台执行，尚无输出摘要。" : "暂无可显示的结果摘要。") +
            "</p>";
        }
        if (Array.isArray(cached.inbox) && cached.inbox.length > 0) {
          bodyHtml +=
            '<div class="loa-peek-inbox"><div class="loa-peek-meta">任务信箱 (' +
            cached.inbox.length +
            ")</div>" +
            cached.inbox
              .slice(-3)
              .map(function (m) {
                return (
                  '<div class="loa-peek-inbox-row loa-selectable">' +
                  '<span class="loa-inbox-st">' +
                  (m.delivered_at ? "✓ 已查收" : "● 待查收") +
                  "</span> " +
                  esc(m.text || "") +
                  "</div>"
                );
              })
              .join("") +
            "</div>";
        }
      } else if (item.tooltip) {
        bodyHtml +=
          '<div class="loa-peek-body loa-selectable">' + esc(item.tooltip) + "</div>";
      }

      if (item.partialPermissionDenied && item.permissionWarning) {
        bodyHtml +=
          '<div class="loa-peek-warn">' +
          esc(item.permissionWarning) +
          ' <button type="button" class="loa-link" data-act="openTaskPermissions" data-task-id="' +
          esc(item.taskId) +
          '">权限设置</button></div>';
      }

      // Multi-round history drawer inside task detail
      if (Array.isArray(item.rounds) && item.rounds.length > 1) {
        bodyHtml +=
          '<div class="loa-peek-rounds"><div class="loa-peek-meta">多轮记录 (' +
          item.rounds.length +
          " 轮)</div>" +
          item.rounds
            .map(function (rd) {
              var rdId = rd.roundId || rd.taskId || "";
              return (
                '<div class="loa-peek-round-row">' +
                "<span>R" +
                esc(rd.roundIndex || "") +
                " · " +
                esc(rd.statusLabel || rd.status || "") +
                (rd.durationText ? " · " + esc(rd.durationText) : "") +
                (rd.usageText ? " · " + esc(rd.usageText) : "") +
                "</span>" +
                '<button type="button" class="loa-link" data-act="viewRoundResult" data-round-id="' +
                esc(rdId) +
                '" data-work-id="' +
                esc(item.workId) +
                '">查看</button>' +
                "</div>"
              );
            })
            .join("") +
          "</div>";
      }
    }

    // Action buttons inside peek detail
    var acts = [];
    if (isConv) {
      if (item.sessionKey) {
        if (item.isClosed) {
          acts.push(
            '<button type="button" class="loa-btn-sm loa-btn-pri" data-act="confirmReopen" data-session-key="' +
              esc(item.sessionKey) +
              '">恢复会话</button>'
          );
        } else {
          acts.push(
            '<button type="button" class="loa-btn-sm loa-btn-pri" data-act="focusConv" data-session-key="' +
              esc(item.sessionKey) +
              '" data-term-id="' +
              esc(item.termId || "") +
              '">定位终端</button>'
          );
        }
        acts.push(
          '<button type="button" class="loa-btn-sm" data-act="sendFromSource" data-session-key="' +
            esc(item.sessionKey) +
            '">发给…</button>'
        );
        acts.push(
          '<button type="button" class="loa-btn-sm" data-act="openHandoffPicker" data-item-id="' +
            esc(item.itemId) +
            '">交接…</button>'
        );
        acts.push(
          '<button type="button" class="loa-btn-sm" data-act="editSessionNote" data-session-key="' +
            esc(item.sessionKey) +
            '">备注</button>'
        );
        if (item.canLocate) {
          acts.push(
            '<button type="button" class="loa-btn-sm" data-act="locateTerminal" data-session-key="' +
              esc(item.sessionKey) +
              '">绑定终端</button>'
          );
        }
      }
    } else {
      if (isBusyTask) {
        acts.push(
          '<button type="button" class="loa-btn-sm loa-btn-pri" data-act="openTaskMsgModal" data-task-id="' +
            esc(item.taskId) +
            '" data-is-commander="' +
            (item.isCommander ? "1" : "0") +
            '">' +
            (item.isCommander ? "进展汇报" : "发指令") +
            "</button>"
        );
        acts.push(
          '<button type="button" class="loa-btn-sm" data-act="taskMenu" data-task-id="' +
            esc(item.taskId) +
            '">更多…</button>'
        );
        acts.push('<span class="loa-peek-guard">后台任务 · 双击不接管</span>');
      } else {
        acts.push(
          '<button type="button" class="loa-btn-sm loa-btn-pri" data-act="openTaskResult" data-task-id="' +
            esc(item.taskId) +
            '">打开完整结果</button>'
        );
        acts.push(
          '<button type="button" class="loa-btn-sm" data-act="openHandoffPicker" data-item-id="' +
            esc(item.itemId) +
            '">交接给对话…</button>'
        );
        acts.push(
          '<button type="button" class="loa-btn-sm" data-act="openFollowUpModal" data-task-id="' +
            esc(item.taskId) +
            '">追问</button>'
        );
        acts.push(
          '<button type="button" class="loa-btn-sm" data-act="taskMenu" data-task-id="' +
            esc(item.taskId) +
            '">更多…</button>'
        );
      }
    }

    return (
      '<section class="loa-peek" data-patch-key="peek:' +
      esc(item.itemId) +
      '" data-peek-for="' +
      esc(item.itemId) +
      '">' +
      '<div class="loa-peek-hdr">' +
      '<div class="loa-peek-titles">' +
      '<strong class="loa-selectable">' +
      esc(headerTitle) +
      "</strong>" +
      '<span class="loa-peek-sub">' +
      esc(headerSub) +
      "</span>" +
      "</div>" +
      '<button type="button" class="loa-icon-btn" data-act="closePeek" aria-label="收起详情" title="收起详情">×</button>' +
      "</div>" +
      bodyHtml +
      '<div class="loa-peek-acts">' +
      acts.join("") +
      "</div>" +
      "</section>"
    );
  }

  // ---- Shared Real-Data Timeline Renderer (honest curves, 4 styles, 2 units, 3 windows) ----
  function renderSharedTimelineHtml(opts) {
    var m = opts.model;
    var tl = m && m.timeline;
    if (!tl) {
      return '<div class="loa-empty">暂无时间线数据</div>';
    }
    var winH = Number(tl.windowHours || m.timelineWindowHours || 6);
    var styleMode = String(m.timelineStyle || "color");
    var unitMode = String(m.timelineUnit || "wpm");
    var counts = tl.statusCounts || {};
    var lanes = Array.isArray(tl.lanes) ? tl.lanes : [];
    var narrowTl = (rootEl ? rootEl.clientWidth : window.innerWidth) < 480;
    var ticks = narrowTl && Array.isArray(tl.ticks3) && tl.ticks3.length > 0
      ? tl.ticks3
      : Array.isArray(tl.ticks6) && tl.ticks6.length > 0
      ? tl.ticks6
      : tl.ticks3 || [];
    var nowFrac = typeof tl.nowFrac === "number" ? tl.nowFrac : 1;
    var winStart = Number(tl.windowStartMs || 0);
    var winEnd = Number(tl.windowEndMs || winStart + winH * 3600000);
    var winSpan = Math.max(1, winEnd - winStart);

    // Compute p95 rate across real buckets in window for honest visual scaling.
    var rateSamples = [];
    for (var li = 0; li < lanes.length; li++) {
      var lrows = lanes[li].rows || [];
      for (var ri = 0; ri < lrows.length; ri++) {
        var hp = lrows[ri].heatProfile;
        if (!hp || !Array.isArray(hp.buckets)) continue;
        var stepSec = Math.max(1, hp.bucketStepSec || 300);
        for (var bi = 0; bi < hp.buckets.length; bi++) {
          var wt = Number(hp.buckets[bi][1]);
          if (Number.isFinite(wt) && wt > 0) {
            var rateVal =
              unitMode === "quota_pct_hr" && hp.quotaPctPer1mWt > 0
                ? (wt / (stepSec / 3600) / 1e6) * hp.quotaPctPer1mWt
                : wt / (stepSec / 60);
            if (rateVal > 0) rateSamples.push(rateVal);
          }
        }
      }
    }
    rateSamples.sort(function (a, b) {
      return a - b;
    });
    var p95 =
      rateSamples.length > 0
        ? rateSamples[Math.min(rateSamples.length - 1, Math.floor(rateSamples.length * 0.95))]
        : unitMode === "quota_pct_hr"
        ? 0.5
        : 10000;
    p95 = Math.max(unitMode === "quota_pct_hr" ? 0.5 : 10000, p95);

    var controlsHtml =
      '<div class="loa-tl-controls">' +
      '<div class="loa-tl-counts">' +
      '<span>运行 <b>' +
      esc(counts.running || 0) +
      "</b></span>" +
      '<span>完成 <b>' +
      esc(counts.completed || 0) +
      "</b></span>" +
      (counts.failed
        ? '<span class="loa-bad">失败 <b>' + esc(counts.failed) + "</b></span>"
        : "") +
      "</div>" +
      '<div class="loa-tl-switches">' +
      '<div class="loa-seg" role="group" aria-label="时间线样式">' +
      [
        ["color", "色阶"],
        ["waveform", "声波"],
        ["wave", "面积"],
        ["bars", "微柱"],
      ]
        .map(function (pair) {
          return (
            '<button type="button" class="loa-seg-btn' +
            (styleMode === pair[0] ? " is-active" : "") +
            '" data-act="setTimelineStyle" data-style="' +
            pair[0] +
            '" aria-pressed="' +
            (styleMode === pair[0] ? "true" : "false") +
            '">' +
            pair[1] +
            "</button>"
          );
        })
        .join("") +
      "</div>" +
      '<div class="loa-seg" role="group" aria-label="速率单位">' +
      '<button type="button" class="loa-seg-btn' +
      (unitMode === "wpm" ? " is-active" : "") +
      '" data-act="setTimelineUnit" data-unit="wpm">tok/m</button>' +
      '<button type="button" class="loa-seg-btn' +
      (unitMode === "quota_pct_hr" ? " is-active" : "") +
      '" data-act="setTimelineUnit" data-unit="quota_pct_hr">%/h</button>' +
      "</div>" +
      '<div class="loa-seg" role="group" aria-label="时间窗口">' +
      [1, 6, 24]
        .map(function (h) {
          return (
            '<button type="button" class="loa-seg-btn' +
            (winH === h ? " is-active" : "") +
            '" data-act="setTimelineWindow" data-hours="' +
            h +
            '">' +
            h +
            "h</button>"
          );
        })
        .join("") +
      "</div>" +
      "</div>" +
      "</div>";

    if (!tl.hasVisibleTasks || lanes.length === 0) {
      return (
        controlsHtml +
        '<div class="loa-empty">' +
        esc(tl.emptyWindowHint || "当前时间窗口内暂无活动记录") +
        "</div>"
      );
    }

    var axisHtml =
      '<div class="loa-tl-axis">' +
      '<span class="loa-tl-axis-l">' +
      esc(winH + "h · ") +
      '<span data-timeline-clock>' +
      esc(tl.clockText || "") +
      "</span></span>" +
      '<div class="loa-tl-axis-track">' +
      ticks
        .map(function (tk) {
          return (
            '<span class="loa-tl-tick' +
            (tk.isNow ? " is-now" : "") +
            '" style="left:' +
            Math.max(4, Math.min(96, tk.pct)) +
            '%">' +
            esc(tk.label) +
            "</span>"
          );
        })
        .join("") +
      "</div>" +
      '<span class="loa-tl-axis-r">累计</span>' +
      "</div>";

    var rowsHtml = lanes
      .map(function (lane) {
        var lRows = Array.isArray(lane.rows) ? lane.rows : [];
        if (lRows.length === 0) return "";
        return (
          '<div class="loa-tl-lane-hdr">' +
          '<span class="loa-tl-lane-name cut">' +
          esc(lane.cardName || "其他") +
          "</span>" +
          '<div class="loa-tl-lane-grid">' +
          '<i class="loa-tl-now" style="left:' +
          (nowFrac * 100).toFixed(2) +
          '%"></i>' +
          "</div>" +
          "<span></span>" +
          "</div>" +
          lRows
            .map(function (row) {
              var cli = Rules.normalizeCli(row.cli);
              var isConv = row.rowKind === "conversation";
              var itemId = isConv
                ? "conv:" + (row.sessionKey || "")
                : "task:" + (row.taskId || "");
              var shortName = row.parentTitle
                ? Rules.shortenTitle(row.title, row.parentTitle)
                : row.title;
              var svgHtml = renderTimelineRowSvg(row, {
                winStart: winStart,
                winEnd: winEnd,
                winSpan: winSpan,
                nowFrac: nowFrac,
                styleMode: styleMode,
                unitMode: unitMode,
                p95: p95,
              });
              var badge = "";
              if (row.isOverdue) {
                badge = '<span class="loa-tl-chip is-ov">超时</span>';
              } else if (row.visualKind === "failed") {
                badge = '<span class="loa-tl-chip is-fail">×</span>';
              } else if (row.statusLabel && row.statusLabel.indexOf("等") === 0) {
                badge =
                  '<span class="loa-tl-chip is-wait">' +
                  esc(row.statusLabel) +
                  "</span>";
              }
              return (
                '<div class="loa-tl-row" data-cli="' +
                cli +
                '" data-status="' +
                esc(row.visualKind || row.status || "") +
                '" data-act="timelineClick" data-task-id="' +
                esc(row.taskId || "") +
                '" data-session-key="' +
                esc(row.sessionKey || "") +
                '" data-item-ref="' +
                esc(itemId) +
                '" title="' +
                esc(row.tooltip || row.title) +
                '" tabindex="0">' +
                '<div class="loa-tl-lbl' +
                (row.depth > 0 ? " is-child" : "") +
                '">' +
                (row.depth > 0 ? '<span class="loa-tl-elbow">└</span>' : "") +
                '<i class="loa-tl-mark"></i>' +
                (isConv ? '<span class="loa-tl-conv">主</span>' : "") +
                '<span class="loa-tl-name cut">' +
                esc(shortName) +
                "</span>" +
                badge +
                "</div>" +
                '<div class="loa-tl-track">' +
                '<i class="loa-tl-now" style="left:' +
                (nowFrac * 100).toFixed(2) +
                '%"></i>' +
                (nowFrac < 0.999
                  ? '<i class="loa-tl-future" style="left:' +
                    (nowFrac * 100).toFixed(2) +
                    '%"></i>'
                  : "") +
                svgHtml +
                "</div>" +
                '<div class="loa-tl-tot cut">' +
                esc(row.ownTotalDisplay || row.durationText || "") +
                "</div>" +
                "</div>"
              );
            })
            .join("")
        );
      })
      .join("");

    return (
      controlsHtml +
      '<div class="loa-tl-board" data-timeline-style="' +
      esc(styleMode) +
      '">' +
      axisHtml +
      rowsHtml +
      "</div>"
    );
  }

  function renderTimelineRowSvg(row, opts) {
    var W = 320;
    var H = 22;
    var yMid = H / 2;
    var segs = Array.isArray(row.segments) && row.segments.length > 0 ? row.segments : [row];
    var parts = [];
    var uid = "tl_" + Rules.stableHash(String(row.taskId || row.sessionKey || row.title));
    parts.push(
      '<defs><pattern id="' +
        uid +
        '_h" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">' +
        '<line x1="0" y1="0" x2="0" y2="6" stroke="var(--loa-amber,#d99f3c)" stroke-width="2.2" opacity="0.78"/></pattern></defs>'
    );

    for (var s = 0; s < segs.length; s++) {
      var seg = segs[s];
      var x0 = Math.max(0, Math.min(W, Number(seg.startFrac || 0) * W));
      var x1 = Math.max(x0 + 2, Math.min(W, Number(seg.endFrac || 0) * W));
      var sw = Math.max(2, x1 - x0);
      var superseded = s < segs.length - 1;
      var opacity = superseded ? "0.38" : "1";
      var isFail = seg.visualKind === "failed";
      var fillCol = isFail ? "var(--loa-red,#d9645e)" : "var(--cli-c,#68a4dc)";

      parts.push(
        '<rect x="' +
          x0.toFixed(1) +
          '" y="' +
          (yMid - 4).toFixed(1) +
          '" width="' +
          sw.toFixed(1) +
          '" height="8" rx="3" fill="' +
          fillCol +
          '" opacity="' +
          (superseded ? "0.24" : "0.35") +
          '" stroke="' +
          fillCol +
          '" stroke-opacity="' +
          opacity +
          '" stroke-width="0.9"/>'
      );

      // Overdue hatch overlay (non-color cue)
      if (seg.isOverdue && typeof seg.overdueStartFrac === "number") {
        var ox0 = Math.max(x0, Math.min(x1, seg.overdueStartFrac * W));
        var ow = Math.max(2, x1 - ox0);
        parts.push(
          '<rect x="' +
            ox0.toFixed(1) +
            '" y="' +
            (yMid - 4).toFixed(1) +
            '" width="' +
            ow.toFixed(1) +
            '" height="8" rx="2" fill="url(#' +
            uid +
            '_h)" stroke="var(--loa-amber,#d99f3c)" stroke-width="1"/>'
        );
      }

      // Deadline tick
      if (typeof seg.deadlineFrac === "number" && seg.deadlineFrac >= 0 && seg.deadlineFrac <= 1) {
        var dx = seg.deadlineFrac * W;
        parts.push(
          '<line x1="' +
            dx.toFixed(1) +
            '" y1="2" x2="' +
            dx.toFixed(1) +
            '" y2="' +
            (H - 2) +
            '" stroke="var(--loa-amber,#d99f3c)" stroke-width="1.2" stroke-dasharray="2,2"/>'
        );
      }
    }

    // Real bucket overlay (ONLY when real buckets exist; never fabricated!)
    // A4: Keep covered 0 buckets at baseline; break path across missing gaps (> 1.55 * step).
    var hp = row.heatProfile;
    if (hp && Array.isArray(hp.buckets) && hp.buckets.length > 0) {
      var stepSec = Math.max(1, hp.bucketStepSec || 300);
      var stepMs = stepSec * 1000;
      var pts = [];
      for (var bi = 0; bi < hp.buckets.length; bi++) {
        var b = hp.buckets[bi];
        if (!Array.isArray(b) || b.length < 2) continue;
        var bMs = Number(b[0]) * 1000;
        var wt = Number(b[1]);
        if (!Number.isFinite(bMs) || !Number.isFinite(wt) || wt < 0) continue;
        var bx = ((bMs + stepMs * 0.5 - opts.winStart) / opts.winSpan) * W;
        if (bx < 0 || bx > W) continue;
        var rVal =
          wt <= 0
            ? 0
            : opts.unitMode === "quota_pct_hr" && hp.quotaPctPer1mWt > 0
            ? (wt / (stepSec / 3600) / 1e6) * hp.quotaPctPer1mWt
            : wt / (stepSec / 60);
        var norm = rVal <= 0 ? 0 : Math.min(1, Math.sqrt(rVal / opts.p95));
        pts.push({ tsMs: bMs, x: bx, norm: norm, bw: Math.max(2, (stepMs / opts.winSpan) * W) });
      }
      pts.sort(function (a, b) {
        return a.tsMs - b.tsMs;
      });
      if (pts.length > 0) {
        var strokeCol = row.visualKind === "failed" ? "var(--loa-red,#d9645e)" : "var(--cli-c,#68a4dc)";
        if (opts.styleMode === "bars") {
          for (var p1 = 0; p1 < pts.length; p1++) {
            if (pts[p1].norm <= 0) continue;
            var bh = Math.max(2, pts[p1].norm * (H - 4));
            parts.push(
              '<rect x="' +
                (pts[p1].x - pts[p1].bw * 0.4).toFixed(1) +
                '" y="' +
                (H - 2 - bh).toFixed(1) +
                '" width="' +
                Math.max(2, pts[p1].bw * 0.8).toFixed(1) +
                '" height="' +
                bh.toFixed(1) +
                '" rx="1" fill="' +
                strokeCol +
                '" opacity="0.88"/>'
            );
          }
        } else if (opts.styleMode === "waveform") {
          for (var p2 = 0; p2 < pts.length; p2++) {
            if (pts[p2].norm <= 0) continue;
            var half = Math.max(1.5, pts[p2].norm * (yMid - 2));
            parts.push(
              '<rect x="' +
                (pts[p2].x - pts[p2].bw * 0.4).toFixed(1) +
                '" y="' +
                (yMid - half).toFixed(1) +
                '" width="' +
                Math.max(2, pts[p2].bw * 0.8).toFixed(1) +
                '" height="' +
                (half * 2).toFixed(1) +
                '" rx="1" fill="' +
                strokeCol +
                '" opacity="0.9"/>'
            );
          }
        } else if (opts.styleMode === "wave") {
          // Break into disjoint runs wherever dt > stepMs * 1.55 (never interpolate across missing hours!)
          var gapMs = stepMs * 1.55;
          var runs = [];
          var cur = [pts[0]];
          for (var wi = 1; wi < pts.length; wi++) {
            if (pts[wi].tsMs - pts[wi - 1].tsMs > gapMs) {
              runs.push(cur);
              cur = [pts[wi]];
            } else {
              cur.push(pts[wi]);
            }
          }
          runs.push(cur);
          for (var wr = 0; wr < runs.length; wr++) {
            var run = runs[wr];
            if (run.length === 1) {
              if (run[0].norm > 0) {
                var sbh = Math.max(2, run[0].norm * (H - 5));
                parts.push(
                  '<rect x="' +
                    (run[0].x - run[0].bw * 0.4).toFixed(1) +
                    '" y="' +
                    (H - 2 - sbh).toFixed(1) +
                    '" width="' +
                    Math.max(2, run[0].bw * 0.8).toFixed(1) +
                    '" height="' +
                    sbh.toFixed(1) +
                    '" rx="1" fill="' +
                    strokeCol +
                    '" opacity="0.85"/>'
                );
              }
            } else {
              var segCoords = run.map(function (pt) {
                return pt.x.toFixed(1) + "," + (H - 2 - pt.norm * (H - 5)).toFixed(1);
              });
              var segArea =
                "M" +
                run[0].x.toFixed(1) +
                "," +
                (H - 2) +
                " L" +
                segCoords.join(" L") +
                " L" +
                run[run.length - 1].x.toFixed(1) +
                "," +
                (H - 2) +
                " Z";
              parts.push('<path d="' + segArea + '" fill="' + strokeCol + '" opacity="0.32"/>');
              parts.push(
                '<path fill="none" d="M' +
                  segCoords.join(" L") +
                  '" stroke="' +
                  strokeCol +
                  '" stroke-width="1.4"/>'
              );
            }
          }
        } else {
          // color intensity bands
          for (var p3 = 0; p3 < pts.length; p3++) {
            if (pts[p3].norm <= 0) continue;
            parts.push(
              '<rect x="' +
                (pts[p3].x - pts[p3].bw * 0.5).toFixed(1) +
                '" y="' +
                (yMid - 4).toFixed(1) +
                '" width="' +
                Math.max(2.2, pts[p3].bw).toFixed(1) +
                '" height="8" rx="1.5" fill="' +
                strokeCol +
                '" opacity="' +
                (0.25 + pts[p3].norm * 0.72).toFixed(2) +
                '"/>'
            );
          }
        }
      }
    }

    // End status marker (failed X / running dot)
    var lastSeg = segs[segs.length - 1];
    var endX = Math.max(4, Math.min(W - 4, Number(lastSeg.endFrac || 0) * W));
    if (lastSeg.visualKind === "failed") {
      parts.push(
        '<circle cx="' +
          endX.toFixed(1) +
          '" cy="' +
          yMid +
          '" r="5.5" fill="var(--loa-red-soft,rgba(217,100,94,0.22))" stroke="var(--loa-red,#d9645e)" stroke-width="1.2"/>' +
          '<path d="M' +
          (endX - 2.2).toFixed(1) +
          "," +
          (yMid - 2.2) +
          " L" +
          (endX + 2.2).toFixed(1) +
          "," +
          (yMid + 2.2) +
          " M" +
          (endX + 2.2).toFixed(1) +
          "," +
          (yMid - 2.2) +
          " L" +
          (endX - 2.2).toFixed(1) +
          "," +
          (yMid + 2.2) +
          '" stroke="var(--loa-red,#d9645e)" stroke-width="1.4"/>'
      );
    } else if (lastSeg.visualKind === "running") {
      parts.push(
        '<circle cx="' +
          endX.toFixed(1) +
          '" cy="' +
          yMid +
          '" r="3.2" fill="' +
          (lastSeg.isOverdue ? "var(--loa-amber,#d99f3c)" : "var(--cli-c,#68a4dc)") +
          '"/>'
      );
    }

    return (
      '<svg class="loa-tl-svg" viewBox="0 0 ' +
      W +
      " " +
      H +
      '" preserveAspectRatio="none" aria-hidden="true">' +
      parts.join("") +
      "</svg>"
    );
  }

  // ---- Shared Roundtable Detail Renderer (full parity: tabs, participants, copy, comment, extend, stop, detach) ----
  function renderSharedRoundtableDetailHtml(rt, rtUi) {
    if (!rt) return "";
    var tab = (rtUi && rtUi.tabs && rtUi.tabs[rt.roundtableId]) || "discussion";
    var selPid =
      (rtUi && rtUi.selectedParticipants && rtUi.selectedParticipants[rt.roundtableId]) ||
      (rt.participants && rt.participants[0] && rt.participants[0].participantId) ||
      "";
    var tabsHtml = [
      ["discussion", "讨论"],
      ["evidence", "证据"],
      ["cost", "花费"],
      ["participants", "成员"],
    ]
      .map(function (t) {
        return (
          '<button type="button" class="loa-rt-tab' +
          (tab === t[0] ? " is-active" : "") +
          '" data-act="roundtableTab" data-rt-id="' +
          esc(rt.roundtableId) +
          '" data-tab="' +
          t[0] +
          '">' +
          t[1] +
          "</button>"
        );
      })
      .join("");

    var body = "";
    if (tab === "discussion") {
      var props = Array.isArray(rt.propositions) ? rt.propositions : [];
      var issues = Array.isArray(rt.issues) ? rt.issues : [];
      body +=
        '<div class="loa-peek-kv">' +
        "<span>轮次 R" +
        esc(rt.currentRound) +
        "/" +
        esc(rt.maxRounds) +
        "</span>" +
        "<span>已解决 " +
        esc(rt.resolvedIssues || 0) +
        "</span>" +
        "<span>阻断 " +
        esc(rt.openBlockers || 0) +
        "</span>" +
        "</div>";
      if (issues.length > 0) {
        body +=
          '<div class="loa-rt-sublist">' +
          issues
            .slice(0, 6)
            .map(function (is) {
              return (
                '<div class="loa-rt-row loa-selectable"><b>' +
                esc(is.id || "") +
                "</b> [" +
                esc(is.status || "") +
                "] " +
                esc(is.summary || "") +
                "</div>"
              );
            })
            .join("") +
          "</div>";
      }
      if (props.length > 0) {
        body +=
          '<div class="loa-rt-sublist">' +
          props
            .slice(0, 6)
            .map(function (pr) {
              return (
                '<div class="loa-rt-row loa-selectable"><b>' +
                esc(pr.id || "") +
                " v" +
                esc(pr.version || 1) +
                "</b> " +
                esc(pr.text || "") +
                (pr.unanimous ? " ✓" : "") +
                "</div>"
              );
            })
            .join("") +
          "</div>";
      }
      if (issues.length === 0 && props.length === 0) {
        body += '<p class="loa-peek-muted">暂无命题或议题记录。</p>';
      }
    } else if (tab === "evidence") {
      var evs = Array.isArray(rt.evidence) ? rt.evidence : [];
      var exps = Array.isArray(rt.experiments) ? rt.experiments : [];
      if (exps.length > 0) {
        body +=
          '<div class="loa-rt-sublist">' +
          exps
            .map(function (ex) {
              return (
                '<div class="loa-rt-row loa-selectable"><b>' +
                esc(ex.id || "") +
                "</b> " +
                esc(ex.title || ex.whatToRun || "") +
                " (" +
                esc(ex.status || "") +
                ")</div>"
              );
            })
            .join("") +
          "</div>";
      }
      if (evs.length > 0) {
        body +=
          '<div class="loa-rt-sublist">' +
          evs
            .map(function (ev) {
              return (
                '<div class="loa-rt-row loa-selectable">' +
                esc(ev.label || ev.id || "") +
                "</div>"
              );
            })
            .join("") +
          "</div>";
      }
      if (evs.length === 0 && exps.length === 0) {
        body += '<p class="loa-peek-muted">暂无实验或共享证据记录。</p>';
      }
    } else if (tab === "cost") {
      body +=
        '<div class="loa-rt-row loa-selectable">合计：' +
        esc(Rules.formatCompactCostText(rt.costSummaryText) || "未知") +
        "</div>";
      if (rt.projectedNextRoundText) {
        body +=
          '<div class="loa-rt-row loa-selectable">下轮预估：' +
          esc(Rules.formatCompactCostText(rt.projectedNextRoundText) || rt.projectedNextRoundText) +
          "</div>";
      }
      (rt.participants || []).forEach(function (pt) {
        body +=
          '<div class="loa-rt-row loa-selectable">' +
          esc(pt.participantId) +
          " (" +
          esc(Rules.cliLabel(pt.cli)) +
          "): " +
          esc(Rules.formatCompactCostText(pt.costText) || "未知") +
          "</div>";
      });
    } else {
      // participants
      var pts = Array.isArray(rt.participants) ? rt.participants : [];
      body +=
        '<div class="loa-rt-pills">' +
        pts
          .map(function (pt) {
            return (
              '<button type="button" class="loa-rt-tab' +
              (selPid === pt.participantId ? " is-active" : "") +
              '" data-act="roundtableSelectParticipant" data-rt-id="' +
              esc(rt.roundtableId) +
              '" data-participant="' +
              esc(pt.participantId) +
              '">' +
              esc(pt.participantId) +
              " · " +
              esc(pt.stateLabel || pt.state) +
              "</button>"
            );
          })
          .join("") +
        "</div>";
      var curPt = pts.find(function (pt) {
        return pt.participantId === selPid;
      }) || pts[0];
      if (curPt) {
        body +=
          '<div class="loa-rt-excerpt loa-selectable">' +
          '<div><b>' +
          esc(curPt.participantId) +
          "</b> (" +
          esc(Rules.cliLabel(curPt.cli)) +
          (curPt.isHost ? " · 主持" : "") +
          ") · " +
          esc(curPt.stateLabel || curPt.state) +
          "</div>" +
          (curPt.latestExcerpt
            ? "<p>" + esc(curPt.latestExcerpt) + "</p>"
            : '<p class="loa-peek-muted">暂无最新回复摘要。</p>') +
          (!rt.isTerminal && !curPt.isHost && !curPt.detached
            ? '<button type="button" class="loa-btn-sm" data-act="roundtableDetach" data-rt-id="' +
              esc(rt.roundtableId) +
              '" data-participant="' +
              esc(curPt.participantId) +
              '" data-task-id="' +
              esc(curPt.taskId || "") +
              '">分离成员</button>'
            : "") +
          "</div>";
      }
    }

    var actionsHtml =
      '<div class="loa-peek-acts">' +
      (rt.continuationCommand
        ? '<button type="button" class="loa-btn-sm" data-act="roundtableCopyCmd" data-cmd="' +
          esc(rt.continuationCommand) +
          '">复制续跑命令</button>'
        : "") +
      (!rt.isTerminal
        ? '<button type="button" class="loa-btn-sm" data-act="roundtableComment" data-rt-id="' +
          esc(rt.roundtableId) +
          '">轮间留言</button>' +
          '<button type="button" class="loa-btn-sm" data-act="roundtableExtend" data-rt-id="' +
          esc(rt.roundtableId) +
          '">延长上限</button>' +
          '<button type="button" class="loa-btn-sm loa-btn-danger" data-act="roundtableStop" data-rt-id="' +
          esc(rt.roundtableId) +
          '">停止圆桌</button>'
        : "") +
      "</div>";

    return (
      '<div class="loa-rt-detail" data-patch-key="rt-detail:' +
      esc(rt.roundtableId) +
      '">' +
      '<div class="loa-rt-tabs">' +
      tabsHtml +
      "</div>" +
      body +
      actionsHtml +
      "</div>"
    );
  }

  // ---- Shared Sidebar Inline Delegate / Commander Form ----
  function renderSharedDelegateFormHtml(card, model) {
    var form = model && model.openDelegateForm;
    var cardId = (card && (card.cardId || card.id)) || "";
    if (!form || !cardId || form.cardId !== cardId) return "";
    var roster = Array.isArray(model.delegateRoster) ? model.delegateRoster : [];
    var resumeOpts = Array.isArray(model.delegateResumeOptions) ? model.delegateResumeOptions : [];
    var draftKeyBrief = "delegate:brief:" + cardId;
    var draftKeyCwd = "delegate:cwd:" + cardId;
    var briefVal = Object.prototype.hasOwnProperty.call(ui.drafts, draftKeyBrief)
      ? ui.drafts[draftKeyBrief]
      : form.briefText || "";
    var cwdVal = Object.prototype.hasOwnProperty.call(ui.drafts, draftKeyCwd)
      ? ui.drafts[draftKeyCwd]
      : form.cwd || "";

    return (
      '<div class="loa-inline-form" data-patch-key="delegate-form:' +
      esc(cardId) +
      '">' +
      '<div class="loa-peek-hdr">' +
      "<strong>" +
      (form.mode === "commander" ? "启动 Commander 编排" : "委派后台任务") +
      "</strong>" +
      '<button type="button" class="loa-icon-btn" data-act="closeDelegateForm" aria-label="关闭表单">×</button>' +
      "</div>" +
      (form.errorMessage
        ? '<div class="loa-peek-err">' + esc(form.errorMessage) + "</div>"
        : "") +
      (model.rosterUnavailable
        ? '<div class="loa-peek-warn">未加载到可用名册 <button type="button" class="loa-link" data-act="refreshDelegateRoster">重试</button></div>'
        : "") +
      '<label class="loa-field-lbl">目标' +
      '<select class="loa-field" data-act-change="delegateFormFieldChange" data-field="to" data-focus-key="delegate:to:' +
      esc(cardId) +
      '">' +
      roster
        .map(function (r) {
          return (
            '<option value="' +
            esc(r.canonical) +
            '"' +
            (form.to === r.canonical ? " selected" : "") +
            ">" +
            esc(r.label || r.canonical) +
            "</option>"
          );
        })
        .join("") +
      "</select></label>" +
      '<label class="loa-field-lbl">任务说明' +
      '<textarea class="loa-field" rows="3" data-draft-key="' +
      esc(draftKeyBrief) +
      '" data-draft-msg="delegateFormDraft" data-field="briefText" placeholder="输入任务目标、验收标准或约束…">' +
      esc(briefVal) +
      "</textarea></label>" +
      '<div class="loa-file-row">' +
      '<button type="button" class="loa-btn-sm" data-act="pickDelegateFile">选择任务文件…</button>' +
      (form.briefFile
        ? '<span class="loa-file-pill cut">' +
          esc(form.briefFile) +
          '</span><button type="button" class="loa-link" data-act="clearDelegateFile">清除</button>'
        : "") +
      "</div>" +
      '<label class="loa-field-lbl">工作目录' +
      '<input type="text" class="loa-field" data-draft-key="' +
      esc(draftKeyCwd) +
      '" data-draft-msg="delegateFormDraft" data-field="cwd" value="' +
      esc(cwdVal) +
      '"></label>' +
      (resumeOpts.length > 0
        ? '<label class="loa-field-lbl">续接会话（可选）' +
          '<select class="loa-field" data-act-change="delegateFormDraft" data-field="resumeValue" data-focus-key="delegate:resume:' +
          esc(cardId) +
          '">' +
          '<option value="">新建独立会话</option>' +
          resumeOpts
            .map(function (ro) {
              return (
                '<option value="' +
                esc(ro.value) +
                '"' +
                (form.resumeValue === ro.value ? " selected" : "") +
                ">" +
                esc(ro.label) +
                "</option>"
              );
            })
            .join("") +
          "</select></label>"
        : "") +
      '<div class="loa-peek-acts">' +
      '<button type="button" class="loa-btn-sm loa-btn-pri" data-act="submitDelegateForm" data-card-id="' +
      esc(cardId) +
      '"' +
      (form.submitting ? " disabled" : "") +
      ">" +
      (form.submitting ? "启动中…" : form.mode === "commander" ? "启动 Commander" : "开始委派") +
      "</button>" +
      '<button type="button" class="loa-btn-sm" data-act="closeDelegateForm">取消</button>' +
      "</div>" +
      "</div>"
    );
  }

  // ---- Shared Sidebar Inline Quick-Send Target Picker & Feedback ----
  function renderSharedQuickSendPickerHtml(conv, model) {
    var html = "";
    var sessionKey = (conv && (conv.sessionKey || conv.id)) || "";
    var cardId = (conv && (conv.cardId !== undefined ? conv.cardId : conv.card)) || "";
    var fb = model && model.quickSendFeedback;
    if (fb && sessionKey && fb.sourceKey === sessionKey) {
      html +=
        '<div class="loa-qs-fb is-' +
        esc(fb.kind || "info") +
        '" data-patch-key="qs-fb:' +
        esc(sessionKey) +
        '">' +
        '<span class="loa-qs-fb-txt">' +
        esc(fb.text || "") +
        "</span>" +
        '<span class="loa-qs-fb-acts">' +
        (fb.canUndo
          ? '<button type="button" class="loa-link" data-act="quickSendUndo">撤销</button>'
          : "") +
        (fb.batchId && fb.itemId
          ? '<button type="button" class="loa-link" data-act="quickSendView">查看</button>'
          : "") +
        (fb.copyText
          ? '<button type="button" class="loa-link" data-act="quickSendCopyClosed">复制原文</button>'
          : "") +
        (fb.targetKey
          ? '<button type="button" class="loa-link" data-act="quickSendJumpTarget" data-target-key="' +
            esc(fb.targetKey) +
            '">' +
            esc(fb.goButtonLabel || "跳转目标") +
            "</button>"
          : "") +
        '<button type="button" class="loa-icon-btn" data-act="quickSendDismissFeedback" aria-label="关闭提示">×</button>' +
        "</span>" +
        "</div>";
    }
    var picker = model && model.openQuickSendPicker;
    if (picker && sessionKey && picker.sourceKey === sessionKey) {
      var targets = Array.isArray(model.quickSendPickerTargets) ? model.quickSendPickerTargets : [];
      var qKey = "qs-search:" + sessionKey;
      var qVal = Object.prototype.hasOwnProperty.call(ui.drafts, qKey)
        ? ui.drafts[qKey]
        : picker.search || "";
      var qLow = qVal.trim().toLowerCase();
      var filtered = targets.filter(function (t) {
        if (!qLow) return true;
        return (
          String(t.title || t.label || "").toLowerCase().indexOf(qLow) >= 0 ||
          String(t.cliLabel || "").toLowerCase().indexOf(qLow) >= 0
        );
      });
      html +=
        '<div class="loa-qs-picker" data-patch-key="qs-picker:' +
        esc(sessionKey) +
        '">' +
        '<div class="loa-peek-hdr">' +
        "<span>选择快捷发送目标</span>" +
        '<button type="button" class="loa-icon-btn" data-act="closeQuickSendPicker" aria-label="关闭">×</button>' +
        "</div>" +
        '<input type="text" class="loa-field" placeholder="筛选目标对话…" data-draft-key="' +
        esc(qKey) +
        '" data-draft-msg="quickSendPickerSearch" value="' +
        esc(qVal) +
        '">' +
        '<div class="loa-qs-list">' +
        (filtered.length > 0
          ? filtered
              .map(function (t) {
                return (
                  '<div class="loa-qs-row">' +
                  '<button type="button" class="loa-qs-pick cut" data-act="quickSendPickTarget" data-card-id="' +
                  esc(cardId) +
                  '" data-session-key="' +
                  esc(sessionKey) +
                  '" data-target-key="' +
                  esc(t.targetKey) +
                  '">' +
                  "<b>" +
                  esc(t.cliLabel || "") +
                  "</b> " +
                  esc(t.title || t.label || t.targetKey) +
                  (t.isClosed ? " (已关)" : "") +
                  "</button>" +
                  '<button type="button" class="loa-icon-btn' +
                  (t.isPinned ? " is-pinned" : "") +
                  '" data-act="quickSendPinTarget" data-card-id="' +
                  esc(cardId) +
                  '" data-session-key="' +
                  esc(sessionKey) +
                  '" data-target-key="' +
                  esc(t.targetKey) +
                  '" title="' +
                  (t.isPinned ? "已钉选为默认目标" : "钉选为默认目标") +
                  '">★</button>' +
                  '<button type="button" class="loa-btn-sm" data-act="quickSendChooseContent" data-session-key="' +
                  esc(sessionKey) +
                  '" data-target-key="' +
                  esc(t.targetKey) +
                  '">挑内容…</button>' +
                  "</div>"
                );
              })
              .join("")
          : '<div class="loa-peek-muted">暂无可选目标对话。</div>') +
        "</div>" +
        "</div>";
    }
    return html;
  }

  // ---- Shared Sidebar Inline FollowUp / SendToTask Box ----
  function renderSharedInlineTaskBoxHtml(task, model) {
    var html = "";
    var fu = model && model.openFollowUp;
    if (fu && fu.taskId === task.taskId) {
      var fuKey = "followup:" + task.taskId;
      var fuVal = Object.prototype.hasOwnProperty.call(ui.drafts, fuKey)
        ? ui.drafts[fuKey]
        : fu.briefText || "";
      html +=
        '<div class="loa-inline-form" data-patch-key="fu:' +
        esc(task.taskId) +
        '">' +
        '<div class="loa-peek-hdr"><strong>追问新一轮</strong>' +
        '<button type="button" class="loa-icon-btn" data-act="closeFollowUpBox" aria-label="关闭">×</button></div>' +
        (fu.errorMessage ? '<div class="loa-peek-err">' + esc(fu.errorMessage) + "</div>" : "") +
        '<textarea class="loa-field" rows="3" data-draft-key="' +
        esc(fuKey) +
        '" data-draft-msg="followUpDraft" data-task-id="' +
        esc(task.taskId) +
        '" placeholder="输入追问内容…">' +
        esc(fuVal) +
        "</textarea>" +
        '<div class="loa-peek-acts">' +
        '<button type="button" class="loa-btn-sm loa-btn-pri" data-act="submitFollowUp" data-task-id="' +
        esc(task.taskId) +
        '"' +
        (fu.submitting ? " disabled" : "") +
        ">发送追问</button>" +
        '<button type="button" class="loa-btn-sm" data-act="closeFollowUpBox">取消</button>' +
        "</div></div>";
    }
    var st = model && model.openSendToTask;
    if (st && st.taskId === task.taskId) {
      var stKey = "sendtotask:" + task.taskId;
      var stVal = Object.prototype.hasOwnProperty.call(ui.drafts, stKey)
        ? ui.drafts[stKey]
        : st.text || "";
      html +=
        '<div class="loa-inline-form" data-patch-key="stt:' +
        esc(task.taskId) +
        '">' +
        '<div class="loa-peek-hdr"><strong>' +
        (task.isCommander ? "进展汇报" : "补充指令") +
        "</strong>" +
        '<button type="button" class="loa-icon-btn" data-act="closeSendToTaskBox" aria-label="关闭">×</button></div>' +
        (st.errorMessage ? '<div class="loa-peek-err">' + esc(st.errorMessage) + "</div>" : "") +
        '<textarea class="loa-field" rows="3" data-draft-key="' +
        esc(stKey) +
        '" data-draft-msg="sendToTaskDraft" data-task-id="' +
        esc(task.taskId) +
        '" placeholder="输入内容（确认后写入任务信箱）…">' +
        esc(stVal) +
        "</textarea>" +
        '<div class="loa-peek-acts">' +
        '<button type="button" class="loa-btn-sm loa-btn-pri" data-act="submitSendToTask" data-task-id="' +
        esc(task.taskId) +
        '"' +
        (st.submitting ? " disabled" : "") +
        ">投递至任务信箱</button>" +
        '<button type="button" class="loa-btn-sm" data-act="closeSendToTaskBox">取消</button>' +
        "</div></div>";
    }
    return html;
  }

  // ---- Modals (Conflict 保留原来的/替换, Handoff Draft, Task Msg Draft, Roundtable Draft, Reopen Confirm, Quota) ----
  function closeModal() {
    ui.activeModal = null;
    if (modalBackdropEl) {
      modalBackdropEl.hidden = true;
      modalBackdropEl.innerHTML = "";
    }
  }

  function openModal(spec) {
    ui.activeModal = spec;
    if (!modalBackdropEl) return;
    var title = esc(spec.title || "");
    var body = spec.bodyHtml || "";
    var foot = spec.footHtml || "";
    modalBackdropEl.innerHTML =
      '<div class="loa-modal" role="dialog" aria-modal="true" aria-label="' +
      title +
      '">' +
      '<div class="loa-modal-hdr"><h2>' +
      title +
      '</h2><button type="button" class="loa-icon-btn" data-act="closeModal" aria-label="关闭">×</button></div>' +
      '<div class="loa-modal-body">' +
      body +
      "</div>" +
      (foot ? '<div class="loa-modal-foot">' + foot + "</div>" : "") +
      "</div>";
    modalBackdropEl.hidden = false;
    restoreDraftsIntoDom(modalBackdropEl);
    var firstField = modalBackdropEl.querySelector("textarea, input, select, button.loa-btn-pri");
    if (firstField) {
      try {
        firstField.focus({ preventScroll: true });
      } catch (_e) {}
    }
  }

  function openStageConflictModal(data) {
    var existingItems = Array.isArray(data.existingItems) ? data.existingItems : [];
    var existingSummary =
      existingItems.length > 0
        ? existingItems
            .map(function (it) {
              return (
                (it.sourceLabel || it.source_label || it.sourceKey || "") +
                " " +
                (it.turnsText || "") +
                " (" +
                (it.modeLabel || it.mode || "") +
                ")"
              );
            })
            .join("\n")
        : data.existingSummary || "目标已有待附批次";
    openModal({
      kind: "stage_conflict",
      data: data,
      title: "目标对话已有待附内容",
      bodyHtml:
        '<div class="loa-modal-box"><div class="loa-peek-meta">已在等待（原来的）</div><p class="loa-selectable">' +
        esc(existingSummary) +
        "</p></div>" +
        '<div class="loa-modal-box"><div class="loa-peek-meta">刚拖来的</div><p class="loa-selectable">' +
        esc(data.proposedDesc || "") +
        "</p></div>",
      footHtml:
        '<button type="button" class="loa-btn-sm" data-act="closeModal">保留原来的</button>' +
        '<button type="button" class="loa-btn-sm loa-btn-pri" data-act="confirmReplaceStage">替换</button>',
    });
  }

  function openTaskMessageModal(taskId, isCommander, prefillText, sourceDesc) {
    var task = ui.model && ui.model.itemIndex ? ui.model.itemIndex["task:" + taskId] : null;
    var label = (task && task.title) || taskId;
    var title = (isCommander ? "进展汇报" : "补充指令") + " → " + label;
    var dKey = "modal-msg:" + taskId;
    if (prefillText && !ui.drafts[dKey]) {
      ui.drafts[dKey] = prefillText;
    }
    var curText = ui.drafts[dKey] || prefillText || "";
    openModal({
      kind: "task_message",
      taskId: taskId,
      isCommander: isCommander,
      title: title,
      bodyHtml:
        (sourceDesc
          ? '<div class="loa-modal-origin">来源 · ' + esc(sourceDesc) + "</div>"
          : "") +
        '<textarea class="loa-field" rows="4" id="loaModalMsgText" data-draft-key="' +
        esc(dKey) +
        '" placeholder="输入内容，确认后写入任务信箱…">' +
        esc(curText) +
        "</textarea>" +
        '<p class="loa-peek-muted">仅在确认后写入该任务的信箱，不打断当前执行。</p>',
      footHtml:
        '<button type="button" class="loa-btn-sm" data-act="closeModal">取消</button>' +
        '<button type="button" class="loa-btn-sm loa-btn-pri" data-act="confirmTaskMsgModal">确认投递</button>',
    });
  }

  function openTaskHandoffModal(taskId, targetKey) {
    var src = ui.model && ui.model.itemIndex ? ui.model.itemIndex["task:" + taskId] : null;
    var tgt = ui.model && ui.model.itemIndex ? ui.model.itemIndex["conv:" + targetKey] : null;
    var dKey = "modal-handoff:" + taskId + "->" + targetKey;
    var cached = ui.detailCache["task:" + taskId];
    var defaultBody =
      "任务「" +
      ((src && src.title) || taskId) +
      "」已完成，请参考以下交接要点：\n" +
      ((cached && (cached.resultText || cached.excerpt)) || (src && src.tooltip) || "");
    if (defaultBody.length > 600) defaultBody = defaultBody.slice(0, 600) + "…";
    if (!ui.drafts[dKey]) ui.drafts[dKey] = defaultBody;
    openModal({
      kind: "task_handoff",
      taskId: taskId,
      targetKey: targetKey,
      title: "交接草稿 → " + ((tgt && tgt.title) || targetKey),
      bodyHtml:
        '<div class="loa-modal-origin">来源任务 · ' +
        esc((src && src.title) || taskId) +
        "</div>" +
        '<label class="loa-field-lbl">可编辑交接内容' +
        '<textarea class="loa-field" rows="5" id="loaModalHandoffText" data-draft-key="' +
        esc(dKey) +
        '">' +
        esc(ui.drafts[dKey]) +
        "</textarea></label>" +
        '<p class="loa-peek-muted">确认后将通过 Hub 暂存到目标对话的下一问（不自动发送）；若该任务无关联来源会话，将提示复制。</p>',
      footHtml:
        '<button type="button" class="loa-btn-sm" data-act="copyHandoffDraft">复制草稿</button>' +
        '<button type="button" class="loa-btn-sm" data-act="closeModal">取消</button>' +
        '<button type="button" class="loa-btn-sm loa-btn-pri" data-act="confirmTaskHandoffModal">待附到下一问</button>',
    });
  }

  function openRoundtableCreateModal(cardId, sourceItem) {
    var roster =
      (ui.model && (ui.model.delegateRoster || ui.model.roster)) || [];
    var dKey = "modal-rt:" + (cardId || "root");
    var defTitle = sourceItem ? "复核：" + sourceItem.title : "";
    var defCharter = sourceItem
      ? "请独立复核「" + sourceItem.title + "」的结论、依据与潜在风险。"
      : "";
    if (!ui.drafts[dKey] && defCharter) ui.drafts[dKey] = defCharter;
    var defaultParts = roster
      .filter(function (r) {
        return r && r.cli !== "claude" && r.canonical;
      })
      .slice(0, 2)
      .map(function (r) {
        return r.canonical;
      })
      .join(",");

    openModal({
      kind: "roundtable_create",
      cardId: cardId || "",
      title: "新建圆桌草稿",
      bodyHtml:
        (sourceItem
          ? '<div class="loa-modal-origin">带入材料 · ' + esc(sourceItem.title) + "</div>"
          : "") +
        '<label class="loa-field-lbl">圆桌标题' +
        '<input type="text" class="loa-field" id="loaRtTitle" value="' +
        esc(defTitle) +
        '" placeholder="例如：方案边界复核"></label>' +
        '<label class="loa-field-lbl">议题 / Charter' +
        '<textarea class="loa-field" rows="4" id="loaRtCharter" data-draft-key="' +
        esc(dKey) +
        '" placeholder="说明评审问题与材料…">' +
        esc(ui.drafts[dKey] || "") +
        "</textarea></label>" +
        '<label class="loa-field-lbl">参与评审者（逗号分隔名册项，如 codex,agy）' +
        '<input type="text" class="loa-field" id="loaRtParts" value="' +
        esc(defaultParts || "codex,agy") +
        '"></label>' +
        '<p class="loa-peek-muted">仅创建第 0 轮圆桌章程，不会自动启动任何 CLI。</p>',
      footHtml:
        '<button type="button" class="loa-btn-sm" data-act="closeModal">取消</button>' +
        '<button type="button" class="loa-btn-sm loa-btn-pri" data-act="confirmRoundtableCreate">创建圆桌</button>',
    });
  }

  function openDelegateModalForMonitor(cardId, mode, sourceItem) {
    var roster = (ui.model && (ui.model.roster || ui.model.delegateRoster)) || [];
    var dKey = "modal-del:" + (cardId || "root") + ":" + mode;
    var defBrief = sourceItem
      ? "参考「" +
        sourceItem.title +
        "」" +
        (mode === "commander" ? "，请拆分阶段任务并汇总进展。" : "，请继续跟进核对。")
      : "";
    if (defBrief && !ui.drafts[dKey]) ui.drafts[dKey] = defBrief;
    openModal({
      kind: "monitor_delegate",
      cardId: cardId || "",
      mode: mode,
      title: mode === "commander" ? "委派 Commander" : "委派 Worker",
      bodyHtml:
        (sourceItem
          ? '<div class="loa-modal-origin">带入材料 · ' + esc(sourceItem.title) + "</div>"
          : "") +
        (roster.length > 0
          ? '<label class="loa-field-lbl">目标' +
            '<select class="loa-field" id="loaDelTo">' +
            roster
              .map(function (r) {
                return (
                  '<option value="' +
                  esc(r.canonical) +
                  '">' +
                  esc(r.label || r.canonical) +
                  "</option>"
                );
              })
              .join("") +
            "</select></label>"
          : '<label class="loa-field-lbl">目标<input type="text" class="loa-field" id="loaDelTo" value="codex"></label>') +
        '<label class="loa-field-lbl">任务说明' +
        '<textarea class="loa-field" rows="4" id="loaDelBrief" data-draft-key="' +
        esc(dKey) +
        '" placeholder="说明目标与验收条件…">' +
        esc(ui.drafts[dKey] || "") +
        "</textarea></label>",
      footHtml:
        '<button type="button" class="loa-btn-sm" data-act="closeModal">取消</button>' +
        '<button type="button" class="loa-btn-sm loa-btn-pri" data-act="confirmMonitorDelegate">提交委派</button>',
    });
  }

  function openReopenConfirmModal(sessionKey) {
    var conv = ui.model && ui.model.itemIndex ? ui.model.itemIndex["conv:" + sessionKey] : null;
    openModal({
      kind: "reopen_confirm",
      sessionKey: sessionKey,
      title: "恢复已关闭对话？",
      bodyHtml:
        "<p><strong>" +
        esc((conv && conv.title) || sessionKey) +
        "</strong></p>" +
        '<p class="loa-peek-muted">确认后将在新终端恢复该原会话。</p>',
      footHtml:
        '<button type="button" class="loa-btn-sm" data-act="closeModal">取消</button>' +
        '<button type="button" class="loa-btn-sm loa-btn-pri" data-act="confirmReopenSession">恢复会话</button>',
    });
  }

  function openKeyboardHandoffPicker(srcItemId) {
    var src = ui.model && ui.model.itemIndex ? ui.model.itemIndex[srcItemId] : null;
    if (!src) return;
    var items = Object.keys(ui.model.itemIndex).map(function (k) {
      return ui.model.itemIndex[k];
    });
    var candidates = [];
    for (var i = 0; i < items.length; i++) {
      var cand = items[i];
      var r = Rules.computeDragRoute(src, cand);
      if (r) candidates.push({ target: cand, route: r });
    }
    openModal({
      kind: "keyboard_handoff",
      srcItemId: srcItemId,
      title: "交接 · " + src.title,
      bodyHtml:
        '<div class="loa-stack">' +
        (candidates.length > 0
          ? candidates
              .map(function (c) {
                return (
                  '<button type="button" class="loa-list-pick" data-act="execKeyboardRoute" data-src="' +
                  esc(srcItemId) +
                  '" data-dst="' +
                  esc(c.target.itemId) +
                  '">' +
                  "<strong>" +
                  esc(c.target.title) +
                  "</strong>" +
                  '<span class="loa-peek-sub">' +
                  esc(c.route.ghostText) +
                  "</span></button>"
                );
              })
              .join("")
          : '<p class="loa-peek-muted">暂无可用的接收目标。</p>') +
        "</div>",
      footHtml: '<button type="button" class="loa-btn-sm" data-act="closeModal">关闭</button>',
    });
  }

  // ---- Overflow Menu (`…`) with Style Switcher (总谱 / 紧凑) ----
  function closeMenu() {
    ui.openMenu = null;
    if (menuEl) {
      menuEl.hidden = true;
      menuEl.innerHTML = "";
    }
  }

  function openOverflowMenu(anchorEl) {
    if (!menuEl) return;
    if (
      ui.style === "score" &&
      window.LoaScoreRenderer &&
      typeof window.LoaScoreRenderer.buildMoreMenuItems === "function"
    ) {
      var sm = getScoreModel();
      var scoreItems = window.LoaScoreRenderer.buildMoreMenuItems(
        ui.surface,
        ui.scorePrepared || sm,
        ui.scoreState
      );
      var hasSwitch = scoreItems.some(function (it) {
        return it && it.act === "switchUiStyle";
      });
      if (!hasSwitch) {
        scoreItems = [
          { label: "✓ 总谱风格", act: "switchUiStyle", val: "score" },
          { label: "　 紧凑风格", act: "switchUiStyle", val: "merged" },
          { sep: true },
        ].concat(scoreItems);
      }
      showMenu(scoreItems, anchorEl);
      return;
    }

    var isScore = ui.style === "score";
    var m = ui.model || {};
    var items = [
      {
        label: (isScore ? "✓ " : "　 ") + "总谱风格",
        act: "switchUiStyle",
        val: "score",
      },
      {
        label: (!isScore ? "✓ " : "　 ") + "紧凑风格",
        act: "switchUiStyle",
        val: "merged",
      },
      { sep: true },
    ];
    if (ui.surface === "monitor") {
      items.push({ label: "切换至侧栏", act: "openSidebar" });
      items.push({ label: "刷新套餐额度", act: "refreshUsage" });
      items.push({
        label: m.compact ? "退出紧凑密度" : "切换紧凑密度",
        act: "toggleCompact",
      });
      items.push({
        label: m.finishedExpanded ? "收起已完成" : "展开已完成",
        act: "toggleFinished",
      });
    } else {
      items.push({ label: "打开监视窗", act: "openMonitor" });
      items.push({ label: "＋ 新卡片", act: "createCard" });
      items.push({ label: "环境诊断 (doctor)", act: "runDoctor" });
    }
    items.push({ sep: true });
    items.push({
      label: m.paused ? "恢复桥接" : "暂停桥接",
      act: "togglePause",
    });
    items.push({ label: "打开设置", act: "openSettings" });

    showMenu(items, anchorEl);
  }

  function openScoreCardMenu(anchorEl, cardId) {
    if (
      ui.style === "score" &&
      window.LoaScoreRenderer &&
      typeof window.LoaScoreRenderer.buildCardMenuItems === "function"
    ) {
      var items = window.LoaScoreRenderer.buildCardMenuItems(
        cardId,
        ui.scorePrepared || getScoreModel(),
        ui.scoreState
      );
      showMenu(items, anchorEl);
    }
  }

  function showMenu(items, anchorEl) {
    if (!menuEl) return;
    menuEl.innerHTML = items
      .map(function (it) {
        if (!it) return "";
        if (it.sep) return '<div class="loa-ctx-sep"></div>';
        if (it.kind === "html") return String(it.html || "");
        var attrs =
          'type="button" class="loa-ctx-item" role="menuitem" data-act="' +
          esc(it.act || "") +
          '" data-val="' +
          esc(it.val || "") +
          '"';
        if (it.id != null && it.id !== "") attrs += ' data-id="' + esc(it.id) + '"';
        if (it.action) attrs += ' data-action="' + esc(it.action) + '"';
        if (it.cardId) attrs += ' data-card-id="' + esc(it.cardId) + '"';
        if (it.mode) attrs += ' data-mode="' + esc(it.mode) + '"';
        if (it.cli) attrs += ' data-cli="' + esc(it.cli) + '"';
        if (it.sessionKey) attrs += ' data-session-key="' + esc(it.sessionKey) + '"';
        if (it.memberKey) attrs += ' data-member-key="' + esc(it.memberKey) + '"';
        if (it.taskId) attrs += ' data-task-id="' + esc(it.taskId) + '"';
        if (it.rtId) attrs += ' data-rt-id="' + esc(it.rtId) + '"';
        if (it.tab) attrs += ' data-tab="' + esc(it.tab) + '"';
        if (it.cmd) attrs += ' data-cmd="' + esc(it.cmd) + '"';
        if (it.sourceKey) attrs += ' data-source-key="' + esc(it.sourceKey) + '"';
        if (it.targetKey) attrs += ' data-target-key="' + esc(it.targetKey) + '"';
        return "<button " + attrs + ">" + esc(it.label || "") + "</button>";
      })
      .join("");
    menuEl.hidden = false;
    var rect = anchorEl ? anchorEl.getBoundingClientRect() : { right: window.innerWidth - 10, bottom: 40 };
    var mw = menuEl.offsetWidth || 168;
    var mh = menuEl.offsetHeight || 220;
    var left = Math.max(8, Math.min(window.innerWidth - mw - 8, rect.right - mw));
    var top = Math.max(8, Math.min(window.innerHeight - mh - 8, rect.bottom + 4));
    menuEl.style.left = left + "px";
    menuEl.style.top = top + "px";
    ui.openMenu = { kind: "overflow" };
  }

  function resolveKnownItemId(rawId) {
    if (!rawId) return "";
    if (ui.model && ui.model.itemIndex && ui.model.itemIndex[rawId]) return rawId;
    var mapped = itemIdFromScoreKey(rawId, ui.scorePrepared);
    if (mapped && ui.model && ui.model.itemIndex && ui.model.itemIndex[mapped]) return mapped;
    return rawId;
  }

  function markScoreItemSeen(item) {
    if (!item || !ui.scoreState || !ui.scoreState.seen) return;
    if (item.itemKind === "task" && ui.scorePrepared) {
      var w =
        (item.taskId && ui.scorePrepared.byTask && ui.scorePrepared.byTask[item.taskId]) ||
        (ui.scorePrepared.works && ui.scorePrepared.works[scoreKeyFromItemId(item.itemId, ui.scorePrepared)]);
      if (w && Array.isArray(w.runs)) {
        for (var i = 0; i < w.runs.length; i++) {
          ui.scoreState.seen.add(w.key + (i + 1));
          if (w.runs[i]) w.runs[i].unread = false;
        }
      }
      if (ui.rawPayload && ui.rawPayload.score && Array.isArray(ui.rawPayload.score.tasks)) {
        for (var j = 0; j < ui.rawPayload.score.tasks.length; j++) {
          var t = ui.rawPayload.score.tasks[j];
          if (t && (t.id === item.taskId || (w && (t.workId || t.id) === w.workId))) {
            t.unread = false;
          }
        }
      }
    } else if (item.itemKind === "conversation" && item.sessionKey) {
      item.isUnread = false;
      if (ui.scorePrepared && ui.scorePrepared.convBy && ui.scorePrepared.convBy[item.sessionKey]) {
        ui.scorePrepared.convBy[item.sessionKey].unread = false;
      }
      if (ui.rawPayload && ui.rawPayload.score && Array.isArray(ui.rawPayload.score.convs)) {
        for (var ci = 0; ci < ui.rawPayload.score.convs.length; ci++) {
          var c = ui.rawPayload.score.convs[ci];
          if (c && c.id === item.sessionKey) c.unread = false;
        }
      }
    }
  }

  // ---- Single-click peek vs Double-click open (220 ms arbitration) ----
  function togglePeek(itemId, forceOpen) {
    var resolvedId = resolveKnownItemId(itemId);
    if (!ui.model || !ui.model.itemIndex || !ui.model.itemIndex[resolvedId]) return;
    var item = ui.model.itemIndex[resolvedId];
    var prefix = ui.surface === "sidebar" ? "side " : "mon ";
    var scoreKey = scoreKeyFromItemId(resolvedId, ui.scorePrepared);
    var curOpenId =
      ui.style === "score" && ui.scoreState && ui.scoreState.open
        ? resolveKnownItemId(ui.scoreState.open.replace(/^(?:mon|side)\s+/, ""))
        : ui.openPeekId;
    var opening = forceOpen ? true : curOpenId !== resolvedId;
    ui.openPeekId = opening ? resolvedId : "";
    if (ui.scoreState) {
      ui.scoreState.open = opening && scoreKey ? prefix + scoreKey : null;
    }
    if (opening) {
      var prev = ui.detailCache[resolvedId];
      if (!prev || prev.stale) {
        var stub = { loading: true, kind: item.itemKind };
        ui.detailCache[resolvedId] = stub;
        if (ui.scoreState && ui.scoreState.detailCache) {
          ui.scoreState.detailCache[resolvedId] = stub;
        }
      }
      if (item.itemKind === "conversation" && item.sessionKey) {
        markScoreItemSeen(item);
        post({
          type: "fetchDetail",
          itemKind: "conversation",
          itemId: resolvedId,
          sessionKey: item.sessionKey,
          markRead: true,
        });
      } else if (item.itemKind === "task" && item.taskId) {
        var markRead = Boolean(item.isUnread || item.isFinished);
        if (markRead) markScoreItemSeen(item);
        post({
          type: "fetchDetail",
          itemKind: "task",
          itemId: resolvedId,
          taskId: item.taskId,
          markRead: markRead,
        });
      } else if (item.itemKind === "roundtable" && item.roundtableId) {
        post({
          type: "fetchDetail",
          itemKind: "roundtable",
          itemId: resolvedId,
          rtId: item.roundtableId,
        });
        var rtUi = ui.rawPayload && (ui.rawPayload.roundtableUi || (ui.rawPayload.score && ui.rawPayload.score.roundtableUi));
        var expandedIds = rtUi && Array.isArray(rtUi.expandedIds) ? rtUi.expandedIds : [];
        if (expandedIds.indexOf(item.roundtableId) < 0) {
          post({ type: "roundtableToggle", rtId: item.roundtableId });
        }
      }
    }
    renderIncremental(false);
    if (opening && rootEl) {
      var peekEl = rootEl.querySelector(".loa-peek, .detail");
      if (peekEl) {
        var r = peekEl.getBoundingClientRect();
        if (r.bottom > window.innerHeight || r.top < 0) {
          peekEl.scrollIntoView({ block: "nearest" });
        }
      }
    }
  }

  function handleDoubleActivate(itemId) {
    var resolvedId = resolveKnownItemId(itemId);
    if (!ui.model || !ui.model.itemIndex || !ui.model.itemIndex[resolvedId]) return;
    var item = ui.model.itemIndex[resolvedId];
    if (item.itemKind === "task") {
      if (item.isActive) {
        // Hard rule: running/waiting background task -> ONLY short notice, NEVER open, focus or take over.
        showToast(
          ui.style === "score"
            ? "后台任务没有窗口，单击可以在这里展开"
            : "后台任务仍在执行 · 未跳转，未接管",
          "info"
        );
        return;
      }
      post({ type: "openTask", taskId: item.taskId });
      return;
    }
    if (item.itemKind === "conversation") {
      if (item.isClosed && item.sessionKey) {
        openReopenConfirmModal(item.sessionKey);
        return;
      }
      if (ui.surface === "monitor" && item.sessionKey) {
        post({ type: "openSession", sessionKey: item.sessionKey });
      } else {
        post({
          type: "selectMember",
          rowType: item.rowType || "session",
          sessionKey: item.sessionKey || "",
          termId: item.termId || "",
        });
      }
      return;
    }
    if (item.itemKind === "roundtable") {
      togglePeek(resolvedId);
    }
  }

  // ---- Execute a resolved drag/keyboard route ----
  function executeRoute(srcItemId, route) {
    if (!route || !ui.model || !ui.model.itemIndex) return;
    var src = ui.model.itemIndex[resolveKnownItemId(srcItemId)];
    if (!src) return;

    if (route.kind === "stage_turn") {
      if (route.targetClosed) {
        showToast("目标对话已关闭 · 请先手动恢复原会话", "warn");
        return;
      }
      // Check locally if target already holds a staged batch -> show conflict prompt immediately
      var existing = ui.model.stagedByTarget && ui.model.stagedByTarget[route.targetKey];
      if (existing && existing.status === "staged" && Array.isArray(existing.items) && existing.items.length > 0) {
        openStageConflictModal({
          sourceKey: route.sourceKey,
          targetKey: route.targetKey,
          existingBatchId: existing.batchId || existing.batch_id,
          existingRevision: existing.revision,
          existingItems: existing.items,
          proposedDesc: src.title + " · 最新完整轮 → " + route.targetTitle,
        });
        return;
      }
      post({
        type: "dragStageTurn",
        sourceKey: route.sourceKey,
        targetKey: route.targetKey,
        replace: false,
      });
      showToast("正在暂存最新完整轮到 " + route.targetTitle + "…");
      return;
    }

    if (route.kind === "progress_report" || route.kind === "task_instruction") {
      var cached = ui.detailCache[src.itemId || srcItemId];
      var snippet =
        (cached && (cached.resultText || cached.excerpt || cached.assistantText)) ||
        src.latestPromptPreview ||
        "";
      if (snippet.length > 260) snippet = snippet.slice(0, 260) + "…";
      var prefill = route.isCommander
        ? "【进展汇报】来自「" + src.title + "」：" + (snippet || "请结合该来源更新当前进展与阻塞项。")
        : "【补充指令】参考「" + src.title + "」：" + (snippet || "请先核对这份材料再继续当前步骤。");
      openTaskMessageModal(route.targetId, route.isCommander, prefill, src.title);
      return;
    }

    if (route.kind === "task_handoff") {
      if (route.targetClosed) {
        showToast("目标对话已关闭 · 请先手动恢复原会话", "warn");
        return;
      }
      openTaskHandoffModal(route.sourceTaskId, route.targetKey);
      return;
    }

    if (route.kind === "delegate" || route.kind === "commander") {
      var briefPrefill =
        "参考「" +
        src.title +
        "」" +
        (route.kind === "commander" ? "，请拆分阶段任务并汇总。" : "，请跟进核对。");
      if (ui.surface === "sidebar" && route.cardId) {
        ui.drafts["delegate:brief:" + route.cardId] = briefPrefill;
        post({
          type: "openDelegateForm",
          cardId: route.cardId,
          mode: route.kind,
          prefillBrief: briefPrefill,
        });
      } else {
        openDelegateModalForMonitor(route.cardId, route.kind, src);
      }
      return;
    }

    if (route.kind === "roundtable") {
      if (route.rtId) {
        openModal({
          kind: "rt_comment",
          rtId: route.rtId,
          title: "圆桌轮间留言",
          bodyHtml:
            '<div class="loa-modal-origin">带入材料 · ' +
            esc(src.title) +
            "</div>" +
            '<textarea class="loa-field" rows="4" id="loaRtCommentText">参考「' +
            esc(src.title) +
            "」，请在下轮讨论中核对相关依据。</textarea>",
          footHtml:
            '<button type="button" class="loa-btn-sm" data-act="closeModal">取消</button>' +
            '<button type="button" class="loa-btn-sm loa-btn-pri" data-act="confirmRtCommentModal">添加留言</button>',
        });
      } else {
        openRoundtableCreateModal(route.cardId, src);
      }
    }
  }

  // ---- Pointer Drag & Drop (works across cards, Esc cancels, ghost names action) ----
  var drag = null;
  var clickTimer = null;
  var clickItemId = "";
  var skipNextClick = false;
  var autoScrollTimer = null;

  function cancelPendingClick() {
    clearTimeout(clickTimer);
    clickTimer = null;
    clickItemId = "";
  }

  function getNodeItemId(node) {
    if (!node) return "";
    var explicit = node.getAttribute("data-item");
    if (explicit) return explicit;
    var act = node.getAttribute("data-act");
    var rawId = node.getAttribute("data-id") || "";
    if (!rawId) return "";
    if (act === "work") return resolveKnownItemId(rawId);
    if (act === "rt") return "rt:" + rawId;
    if (act === "conv") return rawId.indexOf("term:") === 0 ? rawId : "conv:" + rawId;
    return "";
  }

  function resolveDropTargetFromElement(srcItem, el) {
    if (!el || !ui.model) return null;
    var actBtn = el.closest("[data-drop-action]");
    if (actBtn) {
      var rAct = Rules.computeDragRoute(srcItem, {
        dropKind: "action",
        actionKind: actBtn.getAttribute("data-drop-action"),
        cardId: actBtn.getAttribute("data-card-id") || "",
        rtId: actBtn.getAttribute("data-rt-id") || "",
      });
      return rAct ? { node: actBtn, route: rAct } : null;
    }
    var itemEl = el.closest('[data-item], [data-act="conv"], [data-act="work"], [data-act="rt"]');
    if (itemEl) {
      var tid = getNodeItemId(itemEl);
      var targetItem = ui.model.itemIndex && ui.model.itemIndex[tid];
      if (!targetItem) return null;
      var rItem = Rules.computeDragRoute(srcItem, targetItem);
      return rItem ? { node: itemEl, route: rItem } : null;
    }
    return null;
  }

  function stopDrag() {
    clearInterval(autoScrollTimer);
    autoScrollTimer = null;
    document.body.classList.remove("loa-dragging");
    var marked = document.querySelectorAll(".loa-drop-possible, .loa-drop-hit, .loa-drag-source");
    for (var i = 0; i < marked.length; i++) {
      marked[i].classList.remove("loa-drop-possible", "loa-drop-hit", "loa-drag-source");
    }
    var ghost = document.getElementById("loa-drag-ghost");
    if (ghost) ghost.remove();
    drag = null;

    // Flush any payload / elapsed update queued while drag was in progress.
    if (ui.pendingPayloadDuringDrag) {
      var p = ui.pendingPayloadDuringDrag;
      ui.pendingPayloadDuringDrag = null;
      ui.pendingElapsedDuringDrag = null;
      ui.rawPayload = p;
      renderIncremental(false);
    } else if (ui.pendingElapsedDuringDrag) {
      var ep = ui.pendingElapsedDuringDrag;
      ui.pendingElapsedDuringDrag = null;
      applyElapsedPatch(ep);
    }
  }

  function updateDragFeedback() {
    if (!drag || !drag.started) return;
    var src = ui.model && ui.model.itemIndex && ui.model.itemIndex[drag.srcId];
    if (!src) return;
    var elUnder = document.elementFromPoint(drag.x, drag.y);
    var resolved = resolveDropTargetFromElement(src, elUnder);
    var prevHits = document.querySelectorAll(".loa-drop-hit");
    for (var i = 0; i < prevHits.length; i++) {
      prevHits[i].classList.remove("loa-drop-hit");
    }
    if (resolved && resolved.node) {
      resolved.node.classList.add("loa-drop-hit");
    }
    var ghost = document.getElementById("loa-drag-ghost");
    if (ghost) {
      ghost.textContent = resolved
        ? "松手 · " + resolved.route.ghostText
        : "拖到对话、运行任务、委派或圆桌 · Esc 取消";
      var gw = ghost.offsetWidth || 200;
      var gh = ghost.offsetHeight || 30;
      ghost.style.left = Math.max(6, Math.min(window.innerWidth - gw - 10, drag.x + 10)) + "px";
      ghost.style.top =
        (drag.y > window.innerHeight - gh - 20 ? drag.y - gh - 10 : drag.y + 14) + "px";
    }
  }

  function findInteractiveItemNode(target) {
    if (!target || !rootEl) return null;
    if (
      target.closest(
        ".loa-peek, .loa-inline-form, .loa-qs-picker, .loa-modal, .loa-ctx-menu, .detail, .qs-picker, .qs-fb, .staged"
      )
    ) {
      return null;
    }
    var node = target.closest('[data-item], [data-act="conv"], [data-act="work"], [data-act="rt"]');
    if (!node) return null;
    var innerCtrl = target.closest("button, a, input, textarea, select");
    if (innerCtrl && innerCtrl !== node) return null;
    return node;
  }

  // Monitor hover emphasis on Score SVG blocks & tracks (.score.pick .part.sel)
  if (rootEl) {
    rootEl.addEventListener("pointerover", function (e) {
      if (ui.style !== "score" || ui.surface !== "monitor" || (drag && drag.started)) return;
      var t = e.target;
      if (!t || t.closest(".detail")) return;
      var hit = t.closest('[data-part], [data-act="work"][data-id]');
      var clean = hit ? hit.getAttribute("data-part") || hit.getAttribute("data-id") || "" : "";
      var works = ui.scorePrepared && ui.scorePrepared.works;
      var nextHover = clean && works && works[clean] ? clean : null;
      if (nextHover !== ui.scoreState.hover) {
        applyScoreHoverClasses(nextHover);
      }
    });
    rootEl.addEventListener("pointerleave", function () {
      if (ui.style !== "score" || ui.surface !== "monitor") return;
      if (ui.scoreState.hover) {
        applyScoreHoverClasses(null);
      }
    });
  }

  document.addEventListener("dragstart", function (e) {
    if (e.target && e.target.closest('[data-item], [data-act="conv"], [data-act="work"], [data-act="rt"]')) {
      e.preventDefault();
    }
  });

  document.addEventListener("pointerdown", function (e) {
    skipNextClick = false;
    if (e.button !== 0 || !e.isPrimary) return;
    if (modalBackdropEl && !modalBackdropEl.hidden) return;
    var node = findInteractiveItemNode(e.target);
    if (!node) {
      cancelPendingClick();
      return;
    }
    var id = getNodeItemId(node);
    if (!id) return;
    if (clickItemId && clickItemId !== id) cancelPendingClick();
    if (clickItemId === id) clearTimeout(clickTimer);
    drag = {
      srcId: id,
      x: e.clientX,
      y: e.clientY,
      startX: e.clientX,
      startY: e.clientY,
      node: node,
      started: false,
      pointerId: e.pointerId,
    };
  });

  document.addEventListener("pointermove", function (e) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    if (!drag.started) {
      if (Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) < 7) return;
      cancelPendingClick();
      skipNextClick = true;
      var src = ui.model && ui.model.itemIndex && ui.model.itemIndex[drag.srcId];
      if (!src) {
        stopDrag();
        return;
      }
      if (src.itemKind === "conversation" && src.turnCount === 0) {
        stopDrag();
        showToast("该对话还没有完整问答可交接", "info");
        return;
      }
      drag.started = true;
      closeMenu();
      try {
        drag.node.setPointerCapture(e.pointerId);
      } catch (_err) {}
      drag.node.classList.add("loa-drag-source");
      document.body.classList.add("loa-dragging");

      // Outline all valid drop targets across all cards!
      var candidates = rootEl.querySelectorAll(
        '[data-item], [data-act="conv"], [data-act="work"], [data-act="rt"], [data-drop-action]'
      );
      for (var i = 0; i < candidates.length; i++) {
        if (resolveDropTargetFromElement(src, candidates[i])) {
          candidates[i].classList.add("loa-drop-possible");
        }
      }
      var ghost = document.createElement("div");
      ghost.id = "loa-drag-ghost";
      ghost.className = "loa-drag-ghost";
      document.body.appendChild(ghost);
      autoScrollTimer = setInterval(function () {
        if (!drag || !drag.started) return;
        if (drag.y < 24) {
          window.scrollBy(0, -12);
          updateDragFeedback();
        } else if (drag.y > window.innerHeight - 24) {
          window.scrollBy(0, 12);
          updateDragFeedback();
        }
      }, 24);
    }
    drag.x = e.clientX;
    drag.y = e.clientY;
    updateDragFeedback();
  });

  document.addEventListener("pointerup", function (e) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    if (!drag.started) {
      drag = null;
      return;
    }
    var srcId = drag.srcId;
    var src = ui.model && ui.model.itemIndex && ui.model.itemIndex[srcId];
    var resolved = src ? resolveDropTargetFromElement(src, document.elementFromPoint(e.clientX, e.clientY)) : null;
    stopDrag();
    if (resolved && resolved.route) {
      executeRoute(srcId, resolved.route);
    }
  });

  document.addEventListener("pointercancel", function () {
    cancelPendingClick();
    if (drag) stopDrag();
  });

  window.addEventListener("blur", function () {
    cancelPendingClick();
    if (drag) stopDrag();
  });

  // ---- Input & Change delegation (preserves drafts immediately) ----
  document.addEventListener("input", function (e) {
    var t = e.target;
    if (!t || t.nodeType !== 1) return;
    var dKey = t.getAttribute("data-draft-key");
    if (dKey) {
      ui.drafts[dKey] = t.value;
    }
    var draftMsg = t.getAttribute("data-draft-msg");
    if (draftMsg === "delegateFormDraft") {
      post({
        type: "delegateFormDraft",
        field: t.getAttribute("data-field") || "",
        value: t.value,
      });
    } else if (draftMsg === "followUpDraft") {
      post({
        type: "followUpDraft",
        taskId: t.getAttribute("data-task-id") || "",
        value: t.value,
      });
    } else if (draftMsg === "sendToTaskDraft") {
      post({
        type: "sendToTaskDraft",
        value: t.value,
      });
    } else if (draftMsg === "quickSendPickerSearch") {
      post({ type: "quickSendPickerSearch", value: t.value });
      renderIncremental(false);
    }
  });

  document.addEventListener("change", function (e) {
    var t = e.target;
    if (!t || t.nodeType !== 1) return;
    var act = t.getAttribute("data-act-change");
    if (act === "delegateFormFieldChange") {
      post({
        type: "delegateFormFieldChange",
        field: t.getAttribute("data-field") || "",
        value: t.value,
      });
    } else if (act === "delegateFormDraft") {
      post({
        type: "delegateFormDraft",
        field: t.getAttribute("data-field") || "",
        value: t.value,
      });
    }
  });

  // ---- Click delegation ----
  document.addEventListener("click", function (e) {
    // Close overflow menu when clicking outside
    if (ui.openMenu && menuEl && !menuEl.contains(e.target) && !e.target.closest('[data-act="openOverflowMenu"]')) {
      closeMenu();
    }

    // Never fire a click right after a drag!
    if (skipNextClick && e.detail) {
      skipNextClick = false;
      e.preventDefault();
      return;
    }

    // Backdrop click closes modal
    if (e.target === modalBackdropEl) {
      closeModal();
      return;
    }

    // Explicit action buttons take priority over item click (unless act is conv/work/rt item row itself)
    var actEl = e.target.closest("[data-act]");
    if (actEl) {
      var actName = actEl.getAttribute("data-act");
      if (actName !== "conv" && actName !== "work" && actName !== "rt") {
        cancelPendingClick();
        e.preventDefault();
        e.stopPropagation();
        dispatchAction(actEl);
        return;
      }
    }

    // Interactive item click vs double-click (220 ms delay)
    var node = findInteractiveItemNode(e.target);
    if (node) {
      var id = getNodeItemId(node);
      if (!id) return;
      if (!e.detail) {
        // Keyboard-synthesized click
        cancelPendingClick();
        togglePeek(id);
        return;
      }
      if (clickItemId === id || e.detail >= 2) {
        cancelPendingClick();
        handleDoubleActivate(id);
        return;
      }
      clickItemId = id;
      clickTimer = setTimeout(function () {
        var targetId = clickItemId;
        clickItemId = "";
        clickTimer = null;
        if (targetId) togglePeek(targetId);
      }, 220);
    }
  });

  document.addEventListener("dblclick", function (e) {
    if (findInteractiveItemNode(e.target)) {
      e.preventDefault();
    }
  });

  // ---- Keyboard accessibility ----
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape") {
      if (drag) {
        cancelPendingClick();
        skipNextClick = true;
        stopDrag();
        return;
      }
      if (ui.openMenu) {
        closeMenu();
        return;
      }
      if (modalBackdropEl && !modalBackdropEl.hidden) {
        closeModal();
        return;
      }
      if (ui.openPeekId || (ui.scoreState && ui.scoreState.open)) {
        ui.openPeekId = "";
        if (ui.scoreState) ui.scoreState.open = null;
        renderIncremental(false);
        return;
      }
    }
    var node = findInteractiveItemNode(e.target);
    if (node && e.target === node && !e.repeat) {
      var id = getNodeItemId(node);
      if (e.key === "Enter") {
        e.preventDefault();
        cancelPendingClick();
        handleDoubleActivate(id);
      } else if (e.key === " ") {
        e.preventDefault();
        cancelPendingClick();
        togglePeek(id);
      }
    }
  });

  function renderConvFullBodyHtml(sessionKey, itemId) {
    var cached = ui.detailCache[itemId] || ui.detailCache["conv:" + sessionKey];
    var conv = ui.scorePrepared && ui.scorePrepared.convBy && ui.scorePrepared.convBy[sessionKey];
    var talk = (cached && cached.digest && Array.isArray(cached.digest.talk) && cached.digest.talk) || (conv && conv.talk) || [];
    if (!talk.length && cached && (cached.userText || cached.assistantText)) {
      var tsSec = (conv && conv.lastEventAt) || ui.scoreNowSec;
      talk = [];
      if (cached.userText) talk.push(["u", tsSec, cached.userText]);
      if (cached.assistantText) talk.push(["a", tsSec, cached.assistantText, ""]);
    }
    if (!talk.length && (!cached || cached.loading)) {
      return '<p class="loa-empty">正在读取对话全文…</p>';
    }
    if (!talk.length) {
      return '<p class="loa-empty">该会话暂无可显示的转录问答。</p>';
    }
    var html = '<div class="loa-full-turns loa-selectable">';
    for (var i = 0; i < talk.length; i++) {
      var ev = talk[i];
      if (!ev) continue;
      var role = ev[0] === "u" ? "用户" : "助手";
      var cls = ev[0] === "u" ? "is-user" : "is-assistant";
      html +=
        '<div class="loa-full-turn ' + cls + '">' +
        '<div class="loa-full-hdr"><b>' + role + '</b> <span class="num">' + esc(Rules.formatTimeAgo(ev[1], ui.scoreNowSec) || "") + "</span></div>" +
        '<pre class="loa-full-txt">' + esc(ev[2] || "") + "</pre>" +
        "</div>";
    }
    html += "</div>";
    return html;
  }

  function renderRtFullBodyHtml(rtId, itemId) {
    var cached = ui.detailCache[itemId] || ui.detailCache["rt:" + rtId];
    var r = ui.scorePrepared && ui.scorePrepared.rtBy && ui.scorePrepared.rtBy[rtId];
    var rounds = (cached && cached.digest && Array.isArray(cached.digest.rounds) && cached.digest.rounds) || (r && r.rounds) || [];
    if (!rounds.length && (!cached || cached.loading)) {
      return '<p class="loa-empty">正在读取圆桌全文…</p>';
    }
    if (!rounds.length) {
      return '<p class="loa-empty">暂无轮次记录。</p>';
    }
    var html = '<div class="loa-full-turns loa-selectable">';
    for (var i = 0; i < rounds.length; i++) {
      var rn = rounds[i];
      if (!rn) continue;
      html += '<div class="loa-full-turn"><div class="loa-full-hdr"><b>R' + esc(rn.n) + " " + esc(rn.title || "") + "</b></div>";
      var entries = Array.isArray(rn.log) ? rn.log : [];
      for (var j = 0; j < entries.length; j++) {
        var entry = entries[j];
        html += '<div class="loa-rt-row"><b>' + esc(entry[1] || "") + "</b> " + esc(entry[2] || "") + "</div>";
      }
      html += "</div>";
    }
    html += "</div>";
    return html;
  }

  function unfoldCardAndOpenItem(scoreIdOrItemId, ds) {
    var resolvedId = resolveKnownItemId(scoreIdOrItemId);
    if ((!resolvedId || !ui.model.itemIndex[resolvedId]) && ds && ds.taskId) {
      resolvedId = "task:" + ds.taskId;
    }
    var scoreKey = scoreKeyFromItemId(resolvedId || scoreIdOrItemId, ui.scorePrepared);
    var prefix = ui.surface === "sidebar" ? "side " : "mon ";
    var cardId = "";
    if (ui.scorePrepared) {
      if (ui.scorePrepared.convBy && ui.scorePrepared.convBy[scoreKey]) {
        cardId = ui.scorePrepared.convBy[scoreKey].card || "loose";
      } else if (ui.scorePrepared.works && ui.scorePrepared.works[scoreKey]) {
        cardId = ui.scorePrepared.works[scoreKey].card || "loose";
      } else if (ui.scorePrepared.rtBy && ui.scorePrepared.rtBy[scoreKey]) {
        cardId = ui.scorePrepared.rtBy[scoreKey].card || "loose";
      }
    }
    if (!cardId && ui.model && ui.model.itemIndex && ui.model.itemIndex[resolvedId]) {
      cardId = ui.model.itemIndex[resolvedId].cardId || "";
    }
    if (cardId) {
      if (ui.surface === "monitor") {
        ui.scoreState.fold.mon[cardId] = false;
        ui.localFold[monFoldKeyForScoreCard(cardId)] = false;
      } else if (ui.scoreState.fold.side[cardId]) {
        ui.scoreState.fold.side[cardId] = false;
        setCardCollapsedInPayload(ui.rawPayload, cardId, false);
        var uSeq = registerOptimisticFold("card:" + cardId, "card", cardId, false, true, true);
        post({ type: "toggleCollapse", cardId: cardId, collapsed: false, foldSeq: uSeq });
      }
    }
    if (resolvedId && ui.model && ui.model.itemIndex && ui.model.itemIndex[resolvedId]) {
      togglePeek(resolvedId, true);
    } else if (scoreKey) {
      ui.scoreState.open = prefix + scoreKey;
      renderIncremental(false);
    }
  }

  // ---- Action Dispatcher (100% coverage of every Monitor & Sidebar message) ----
  function dispatchAction(el) {
    var act = el.getAttribute("data-act");
    var ds = el.dataset || {};

    if (menuEl && menuEl.contains(el)) closeMenu();

    switch (act) {
      case "menu":
        openScoreCardMenu(el, ds.cardId || ds.id || "");
        return;
      case "cmenu": {
        var mcId = ds.sessionKey || ds.id || "";
        if (window.LoaScoreRenderer && mcId) {
          showMenu(
            window.LoaScoreRenderer.buildConvMenuItems(mcId, ui.scorePrepared || getScoreModel(), ui.scoreNowSec, ui.scoreState),
            el
          );
        }
        return;
      }
      case "tmenu": {
        var mwKey = ds.id || scoreKeyFromItemId(ds.taskId ? "task:" + ds.taskId : "", ui.scorePrepared);
        if (window.LoaScoreRenderer && mwKey) {
          showMenu(
            window.LoaScoreRenderer.buildTaskMenuItems(mwKey, ui.scorePrepared || getScoreModel(), ui.scoreNowSec, ui.scoreState),
            el
          );
        }
        return;
      }
      case "rmenu": {
        var mrtId = ds.rtId || ds.id || "";
        if (window.LoaScoreRenderer && mrtId) {
          showMenu(
            window.LoaScoreRenderer.buildRtMenuItems(mrtId, ui.scorePrepared || getScoreModel(), ui.scoreNowSec, ui.scoreState),
            el
          );
        }
        return;
      }
      case "sendmenu": {
        var sConvId = ds.sessionKey || ds.id || "";
        if (window.LoaScoreRenderer && sConvId) {
          showMenu(
            window.LoaScoreRenderer.buildSendMenuItems(sConvId, ui.scorePrepared || getScoreModel(), ui.scoreState),
            el
          );
        }
        return;
      }
      case "openOverflowMenu":
      case "mmore":
        if (ui.openMenu) closeMenu();
        else openOverflowMenu(el);
        return;
      case "switchUiStyle": {
        var nextStyle = ds.val === "merged" ? "merged" : "score";
        closeMenu();
        applyStyle(nextStyle);
        post({ type: "setUiStyle", style: nextStyle });
        return;
      }
      case "closeModal":
        closeModal();
        return;
      case "closePeek":
        ui.openPeekId = "";
        if (ui.scoreState) ui.scoreState.open = null;
        renderIncremental(false);
        return;
      case "toggleMore": {
        var mk = ds.moreKey || "";
        if (mk) {
          ui.openMore[mk] = !ui.openMore[mk];
          renderIncremental(false);
        }
        return;
      }
      case "toggleLocalFold": {
        var fk = ds.foldKey || "";
        if (fk) {
          var defClosed = ds.defaultClosed === "1";
          var cur = Object.prototype.hasOwnProperty.call(ui.localFold, fk)
            ? ui.localFold[fk]
            : defClosed;
          var nextFoldVal = !cur;
          ui.localFold[fk] = nextFoldVal;
          if (fk.indexOf("mon-card:") === 0 && ui.scoreState && ui.scoreState.fold && ui.scoreState.fold.mon) {
            ui.scoreState.fold.mon[scoreCardIdFromMonFoldKey(fk)] = nextFoldVal;
          }
          renderIncremental(false);
        }
        return;
      }
      case "fold": {
        var foldId = ds.id || el.getAttribute("data-id") || "";
        if (foldId.indexOf("side ") === 0) {
          var sfCardId = ds.cardId || foldId.slice(5);
          var sfPrev = Boolean(ui.scoreState.fold.side[sfCardId]);
          var sfNext = !sfPrev;
          ui.scoreState.fold.side[sfCardId] = sfNext;
          setCardCollapsedInPayload(ui.rawPayload, sfCardId, sfNext);
          var sfSeq = registerOptimisticFold("card:" + sfCardId, "card", sfCardId, sfNext, sfPrev, true);
          renderIncremental(false);
          post({ type: "toggleCollapse", cardId: sfCardId, collapsed: sfNext, foldSeq: sfSeq });
        } else if (foldId.indexOf("mon ") === 0) {
          var mfCardId = foldId.slice(4);
          var mfPrev = Boolean(ui.scoreState.fold.mon[mfCardId]);
          var mfNext = !mfPrev;
          ui.scoreState.fold.mon[mfCardId] = mfNext;
          ui.localFold[monFoldKeyForScoreCard(mfCardId)] = mfNext;
          renderIncremental(false);
        }
        return;
      }
      case "unfold": {
        var ufCardId = ds.cardId || ds.id || el.getAttribute("data-id") || "";
        if (ufCardId) {
          var ufPrev = Boolean(ui.scoreState.fold.side[ufCardId]);
          ui.scoreState.fold.side[ufCardId] = false;
          setCardCollapsedInPayload(ui.rawPayload, ufCardId, false);
          var ufSeq = registerOptimisticFold("card:" + ufCardId, "card", ufCardId, false, ufPrev, true);
          renderIncremental(false);
          post({ type: "toggleCollapse", cardId: ufCardId, collapsed: false, foldSeq: ufSeq });
        }
        return;
      }
      case "foldall": {
        if (ui.surface === "sidebar") {
          var sideCards = (ui.scorePrepared && ui.scorePrepared.cards) || [];
          var sideMap = ui.scoreState.fold.side;
          var allSideShut =
            sideCards.length > 0 &&
            sideCards.every(function (c) {
              return Object.prototype.hasOwnProperty.call(sideMap, c.id) ? Boolean(sideMap[c.id]) : Boolean(c.collapsed);
            });
          var targetSideFold = !allSideShut;
          for (var si = 0; si < sideCards.length; si++) {
            var sc = sideCards[si];
            if (!sc || !sc.id) continue;
            var prevSide = Boolean(sideMap[sc.id]);
            sideMap[sc.id] = targetSideFold;
            setCardCollapsedInPayload(ui.rawPayload, sc.id, targetSideFold);
            var faSeq = registerOptimisticFold("card:" + sc.id, "card", sc.id, targetSideFold, prevSide, true);
            post({ type: "toggleCollapse", cardId: sc.id, collapsed: targetSideFold, foldSeq: faSeq });
          }
          renderIncremental(false);
        } else {
          var monMap = ui.scoreState.fold.mon;
          var allCards = (ui.scorePrepared && ui.scorePrepared.mcards) || [];
          var allFolded = allCards.length > 0 && allCards.every(function (c) { return Boolean(monMap[c.id]); });
          var targetFold = !allFolded;
          for (var fi = 0; fi < allCards.length; fi++) {
            var fc = allCards[fi];
            if (!fc) continue;
            monMap[fc.id] = targetFold;
            ui.localFold[monFoldKeyForScoreCard(fc.id)] = targetFold;
          }
          renderIncremental(false);
        }
        return;
      }
      case "win": {
        var wh = Number(ds.hours || ds.id || el.getAttribute("data-id") || 8);
        var cleanWin = wh === 3 || wh === 8 || wh === 24 ? wh : 8;
        ui.scoreState.win = cleanWin;
        if (ui.rawPayload) {
          ui.rawPayload.scoreWindowHours = cleanWin;
          if (ui.rawPayload.score) ui.rawPayload.score.windowHours = cleanWin;
        }
        renderIncremental(false);
        post({ type: "setScoreWindowHours", hours: cleanWin });
        return;
      }
      case "idle":
        ui.scoreState.idle = !ui.scoreState.idle;
        renderIncremental(false);
        return;
      case "tab": {
        var tabRaw = ds.id || el.getAttribute("data-id") || "";
        var tabSp = tabRaw.lastIndexOf(" ");
        if (tabSp > 0) {
          var tCard = tabRaw.slice(0, tabSp);
          var tName = tabRaw.slice(tabSp + 1);
          ui.scoreState.tabs[tCard] = ui.scoreState.tabs[tCard] === tName ? null : tName;
          renderIncremental(false);
        }
        return;
      }
      case "expand": {
        var exKey = ds.id || el.getAttribute("data-id") || "";
        if (exKey) {
          if (ui.scoreState.expanded.has(exKey)) ui.scoreState.expanded.delete(exKey);
          else ui.scoreState.expanded.add(exKey);
          renderIncremental(false);
        }
        return;
      }
      case "round": {
        var rndRaw = ds.id || el.getAttribute("data-id") || "";
        var rndSp = rndRaw.lastIndexOf(" ");
        if (rndSp > 0) {
          ui.scoreState.roundSel[rndRaw.slice(0, rndSp)] = Number(rndRaw.slice(rndSp + 1));
          renderIncremental(false);
        }
        return;
      }
      case "note": {
        var nCardId = ds.cardId || ds.id || "";
        if (nCardId) post({ type: "editCardNote", cardId: nCardId });
        return;
      }
      case "gotoc":
      case "goto": {
        unfoldCardAndOpenItem(ds.id || el.getAttribute("data-id") || "", ds);
        return;
      }
      case "focusApproval": {
        if (ds.taskId) {
          unfoldCardAndOpenItem("task:" + ds.taskId, ds);
          post({ type: "openTask", taskId: ds.taskId });
        } else if (ds.sessionKey) {
          unfoldCardAndOpenItem("conv:" + ds.sessionKey, ds);
          post({ type: "openSession", sessionKey: ds.sessionKey });
        } else {
          unfoldCardAndOpenItem(ds.id || el.getAttribute("data-id") || "", ds);
        }
        return;
      }
      case "readc": {
        var rcId = ds.sessionKey || ds.id || el.getAttribute("data-id") || "";
        if (rcId) {
          var rcItemId = resolveKnownItemId(rcId.indexOf("term:") === 0 ? rcId : "conv:" + rcId);
          var rcItem = ui.model && ui.model.itemIndex && ui.model.itemIndex[rcItemId];
          if (rcItem) markScoreItemSeen(rcItem);
          renderIncremental(false);
          post({
            type: "fetchDetail",
            itemKind: "conversation",
            itemId: rcItemId,
            sessionKey: rcId,
            markRead: true,
          });
        }
        return;
      }
      case "seen": {
        var sWorkKey = ds.id || el.getAttribute("data-id") || "";
        var sTaskId = ds.taskId || "";
        var sItemId = sTaskId ? "task:" + sTaskId : resolveKnownItemId(sWorkKey);
        var sItem = ui.model && ui.model.itemIndex && ui.model.itemIndex[sItemId];
        if (sItem) markScoreItemSeen(sItem);
        renderIncremental(false);
        if (sTaskId) {
          post({
            type: "fetchDetail",
            itemKind: "task",
            itemId: sItemId,
            taskId: sTaskId,
            markRead: true,
          });
        }
        return;
      }
      case "convFull": {
        var cfSk = ds.sessionKey || ds.id || el.getAttribute("data-id") || "";
        var cfItemId = cfSk.indexOf("term:") === 0 ? cfSk : "conv:" + cfSk;
        var cfConv = ui.scorePrepared && ui.scorePrepared.convBy && ui.scorePrepared.convBy[cfSk];
        var cfCached = ui.detailCache[cfItemId];
        if (!cfCached || cfCached.loading || !cfCached.digest) {
          if (!cfCached) ui.detailCache[cfItemId] = { loading: true, kind: "conversation" };
          post({
            type: "fetchDetail",
            itemKind: "conversation",
            itemId: cfItemId,
            sessionKey: cfSk,
            markRead: true,
          });
        }
        openModal({
          kind: "conv_full",
          sessionKey: cfSk,
          itemId: cfItemId,
          title: (cfConv ? cfConv.title : cfSk) + " · 对话全文",
          bodyHtml: '<div id="loaConvFullBody">' + renderConvFullBodyHtml(cfSk, cfItemId) + "</div>",
          footHtml:
            '<button type="button" class="loa-btn-sm" data-act="openMember" data-session-key="' +
            esc(cfSk) +
            '" data-member-key="' +
            esc(cfSk) +
            '">跳到窗口</button>' +
            '<button type="button" class="loa-btn-sm loa-btn-pri" data-act="closeModal">关闭</button>',
        });
        return;
      }
      case "rtFull": {
        var rfId = ds.rtId || ds.id || el.getAttribute("data-id") || "";
        var rfItemId = "rt:" + rfId;
        var rfObj = ui.scorePrepared && ui.scorePrepared.rtBy && ui.scorePrepared.rtBy[rfId];
        var rfCached = ui.detailCache[rfItemId];
        if (!rfCached || rfCached.loading || !rfCached.digest) {
          if (!rfCached) ui.detailCache[rfItemId] = { loading: true, kind: "roundtable" };
          post({
            type: "fetchDetail",
            itemKind: "roundtable",
            itemId: rfItemId,
            rtId: rfId,
          });
        }
        openModal({
          kind: "rt_full",
          rtId: rfId,
          itemId: rfItemId,
          title: (rfObj ? rfObj.title : rfId) + " · 圆桌全文",
          bodyHtml: '<div id="loaRtFullBody">' + renderRtFullBodyHtml(rfId, rfItemId) + "</div>",
          footHtml: '<button type="button" class="loa-btn-sm loa-btn-pri" data-act="closeModal">关闭</button>',
        });
        return;
      }
      case "say":
        showToast("预览示例数据（实时模式可用）", "info");
        return;
      case "confirmReopen":
        if (ds.sessionKey) openReopenConfirmModal(ds.sessionKey);
        return;
      case "reopenSession":
        if (ds.sessionKey) openReopenConfirmModal(ds.sessionKey);
        return;
      case "confirmReopenSession": {
        var sk = ui.activeModal && ui.activeModal.sessionKey;
        closeModal();
        if (sk) post({ type: "reopenSession", sessionKey: sk });
        return;
      }
      case "focusConv":
        if (ui.surface === "monitor" && ds.sessionKey) {
          post({ type: "openSession", sessionKey: ds.sessionKey });
        } else {
          post({
            type: "selectMember",
            rowType: ds.sessionKey ? "session" : "pending_terminal",
            sessionKey: ds.sessionKey || "",
            termId: ds.termId || "",
          });
        }
        return;
      case "openSession": {
        var oSk = ds.sessionKey || ds.id || "";
        if (oSk) {
          var oItem = ui.model && ui.model.itemIndex && ui.model.itemIndex["conv:" + oSk];
          if (oItem && oItem.isClosed) {
            openReopenConfirmModal(oSk);
          } else {
            post({ type: "openSession", sessionKey: oSk });
          }
        }
        return;
      }
      case "openTask":
      case "openTaskResult":
        if (ds.taskId) post({ type: "openTask", taskId: ds.taskId });
        return;
      case "openFollowUp": {
        var fuTid = ds.taskId || "";
        if (!fuTid) return;
        if (ui.surface === "sidebar") {
          post({ type: "taskMenu", taskId: fuTid, action: "followup" });
        } else {
          openModal({
            kind: "followup_modal",
            taskId: fuTid,
            title: "追问新一轮",
            bodyHtml:
              '<textarea class="loa-field" rows="4" id="loaFuText" data-draft-key="modal-fu:' +
              esc(fuTid) +
              '" placeholder="输入新一轮追问指令…">' +
              esc(ui.drafts["modal-fu:" + fuTid] || "") +
              "</textarea>",
            footHtml:
              '<button type="button" class="loa-btn-sm" data-act="closeModal">取消</button>' +
              '<button type="button" class="loa-btn-sm loa-btn-pri" data-act="confirmFollowUpModal">发送追问</button>',
          });
        }
        return;
      }
      case "openTaskMsgModal":
        if (ds.taskId) {
          openTaskMessageModal(ds.taskId, ds.isCommander === "1", "", "");
        }
        return;
      case "confirmTaskMsgModal": {
        if (!ui.activeModal) return;
        var tid = ui.activeModal.taskId;
        var ta = document.getElementById("loaModalMsgText");
        var txt = ta ? ta.value.trim() : "";
        if (!txt) {
          showToast("请输入内容后再投递", "warn");
          return;
        }
        delete ui.drafts["modal-msg:" + tid];
        closeModal();
        if (ui.surface === "monitor") {
          post({ type: "sendTaskMessage", taskId: tid, text: txt });
        } else {
          post({ type: "submitSendToTask", taskId: tid, text: txt });
        }
        showToast("已投递至任务信箱");
        return;
      }
      case "confirmReplaceStage": {
        var d = ui.activeModal && ui.activeModal.data;
        closeModal();
        if (!d) return;
        if (d.handoffTaskId) {
          post({
            type: "dragTaskHandoff",
            taskId: d.handoffTaskId,
            targetKey: d.targetKey,
            text: d.handoffText || "",
            replace: true,
            expectedBatchId: d.existingBatchId,
            expectedRevision: d.existingRevision,
          });
        } else {
          post({
            type: "dragStageTurn",
            sourceKey: d.sourceKey,
            targetKey: d.targetKey,
            replace: true,
            expectedBatchId: d.existingBatchId,
            expectedRevision: d.existingRevision,
          });
        }
        return;
      }
      case "confirmTaskHandoffModal": {
        if (!ui.activeModal) return;
        var hTid = ui.activeModal.taskId;
        var hTgt = ui.activeModal.targetKey;
        var hTa = document.getElementById("loaModalHandoffText");
        var hText = hTa ? hTa.value.trim() : "";
        if (!hText) {
          showToast("交接内容不能为空", "warn");
          return;
        }
        delete ui.drafts["modal-handoff:" + hTid + "->" + hTgt];
        closeModal();
        var ex = ui.model && ui.model.stagedByTarget && ui.model.stagedByTarget[hTgt];
        if (ex && ex.status === "staged" && Array.isArray(ex.items) && ex.items.length > 0) {
          openStageConflictModal({
            handoffTaskId: hTid,
            handoffText: hText,
            targetKey: hTgt,
            existingBatchId: ex.batchId || ex.batch_id,
            existingRevision: ex.revision,
            existingItems: ex.items,
            proposedDesc: "任务交接草稿 (" + hTid + ") → " + hTgt,
          });
          return;
        }
        post({
          type: "dragTaskHandoff",
          taskId: hTid,
          targetKey: hTgt,
          text: hText,
          replace: false,
        });
        return;
      }
      case "copyHandoffDraft": {
        var cTa = document.getElementById("loaModalHandoffText");
        if (cTa && cTa.value) {
          post({ type: "copyText", text: cTa.value, notice: "已复制交接草稿到剪贴板" });
          showToast("已复制交接草稿");
        }
        return;
      }
      case "openHandoffPicker":
        if (ds.itemId) openKeyboardHandoffPicker(ds.itemId);
        return;
      case "execKeyboardRoute": {
        var sId = ds.src;
        var dId = ds.dst;
        closeModal();
        if (ui.model && ui.model.itemIndex && ui.model.itemIndex[sId] && ui.model.itemIndex[dId]) {
          var route = Rules.computeDragRoute(ui.model.itemIndex[sId], ui.model.itemIndex[dId]);
          if (route) executeRoute(sId, route);
        }
        return;
      }
      case "dragStageTurn": {
        var dsSrc = ds.sourceKey || "";
        var dsTgt = ds.targetKey || "";
        if (!dsSrc || !dsTgt) return;
        var tgtConvItem = ui.model && ui.model.itemIndex && ui.model.itemIndex["conv:" + dsTgt];
        if (tgtConvItem && tgtConvItem.isClosed) {
          showToast("目标对话已关闭 · 请先手动恢复原会话", "warn");
          return;
        }
        var existingBatch = ui.model && ui.model.stagedByTarget && ui.model.stagedByTarget[dsTgt];
        if (
          existingBatch &&
          existingBatch.status === "staged" &&
          Array.isArray(existingBatch.items) &&
          existingBatch.items.length > 0
        ) {
          var srcConvItem = ui.model && ui.model.itemIndex && ui.model.itemIndex["conv:" + dsSrc];
          openStageConflictModal({
            sourceKey: dsSrc,
            targetKey: dsTgt,
            existingBatchId: existingBatch.batchId || existingBatch.batch_id,
            existingRevision: existingBatch.revision,
            existingItems: existingBatch.items,
            proposedDesc:
              ((srcConvItem && srcConvItem.title) || dsSrc) +
              " · 最新完整轮 → " +
              ((tgtConvItem && tgtConvItem.title) || dsTgt),
          });
          return;
        }
        post({
          type: "dragStageTurn",
          sourceKey: dsSrc,
          targetKey: dsTgt,
          replace: false,
        });
        return;
      }
      case "openRoundtableCreate":
        openRoundtableCreateModal(ds.cardId || "", null);
        return;
      case "confirmRoundtableCreate": {
        var rTitle = (document.getElementById("loaRtTitle") || {}).value || "";
        var rCharter = (document.getElementById("loaRtCharter") || {}).value || "";
        var rPartsRaw = (document.getElementById("loaRtParts") || {}).value || "";
        var rParts = rPartsRaw
          .split(/[,\s]+/)
          .map(function (x) {
            return x.trim();
          })
          .filter(Boolean);
        if (!rTitle.trim() || !rCharter.trim() || rParts.length === 0) {
          showToast("请填写圆桌标题、议题和至少一位评审者", "warn");
          return;
        }
        var rCardId = (ui.activeModal && ui.activeModal.cardId) || "";
        delete ui.drafts["modal-rt:" + (rCardId || "root")];
        closeModal();
        post({
          type: "createRoundtable",
          cardId: rCardId || undefined,
          title: rTitle.trim(),
          charterText: rCharter.trim(),
          participants: rParts,
        });
        return;
      }
      case "confirmRtCommentModal": {
        var cRtId = ui.activeModal && ui.activeModal.rtId;
        var cTxt = (document.getElementById("loaRtCommentText") || {}).value || "";
        closeModal();
        if (cRtId && cTxt.trim()) {
          post({ type: "roundtableComment", rtId: cRtId, text: cTxt.trim() });
        }
        return;
      }
      case "openMonitorDelegate":
        openDelegateModalForMonitor(ds.cardId || "", ds.mode === "commander" ? "commander" : "delegate", null);
        return;
      case "confirmMonitorDelegate": {
        if (!ui.activeModal) return;
        var mdTo = (document.getElementById("loaDelTo") || {}).value || "";
        var mdBrief = (document.getElementById("loaDelBrief") || {}).value || "";
        if (!mdTo.trim() || !mdBrief.trim()) {
          showToast("请选择目标并填写任务说明", "warn");
          return;
        }
        var mdCard = ui.activeModal.cardId || "";
        var mdMode = ui.activeModal.mode || "delegate";
        delete ui.drafts["modal-del:" + (mdCard || "root") + ":" + mdMode];
        closeModal();
        post({
          type: "submitDelegateForm",
          cardId: mdCard,
          mode: mdMode,
          to: mdTo.trim(),
          briefText: mdBrief.trim(),
        });
        return;
      }
      case "openFollowUpModal": {
        var fTid = ds.taskId || "";
        if (!fTid) return;
        openModal({
          kind: "followup_modal",
          taskId: fTid,
          title: "追问新一轮",
          bodyHtml:
            '<textarea class="loa-field" rows="4" id="loaFuText" data-draft-key="modal-fu:' +
            esc(fTid) +
            '" placeholder="输入新一轮追问指令…">' +
            esc(ui.drafts["modal-fu:" + fTid] || "") +
            "</textarea>",
          footHtml:
            '<button type="button" class="loa-btn-sm" data-act="closeModal">取消</button>' +
            '<button type="button" class="loa-btn-sm loa-btn-pri" data-act="confirmFollowUpModal">发送追问</button>',
        });
        return;
      }
      case "confirmFollowUpModal": {
        var cfTid = ui.activeModal && ui.activeModal.taskId;
        var cfTxt = (document.getElementById("loaFuText") || {}).value || "";
        if (!cfTid || !cfTxt.trim()) {
          showToast("请输入追问内容", "warn");
          return;
        }
        delete ui.drafts["modal-fu:" + cfTid];
        closeModal();
        if (ui.surface === "sidebar") {
          post({ type: "submitFollowUp", taskId: cfTid, briefText: cfTxt.trim() });
        } else {
          post({ type: "sendTaskMessage", taskId: cfTid, text: cfTxt.trim() });
        }
        return;
      }
      case "timelineClick":
        if (ds.taskId) {
          post({ type: "locateTask", taskId: ds.taskId });
          if (ds.itemRef && ui.model && ui.model.itemIndex && ui.model.itemIndex[ds.itemRef]) {
            togglePeek(ds.itemRef);
          }
        } else if (ds.sessionKey) {
          var cId = "conv:" + ds.sessionKey;
          if (ui.model && ui.model.itemIndex && ui.model.itemIndex[cId]) {
            togglePeek(cId);
          }
        }
        return;

      // ---- Direct 1-to-1 TS message forwards (Monitor & Sidebar) ----
      case "toggleFinished": {
        closeMenu();
        var monFinPrev = Boolean(ui.rawPayload && ui.rawPayload.finishedExpanded);
        var monFinNext = !monFinPrev;
        setFinishedExpandedInPayload(ui.rawPayload, "__mon__", monFinNext);
        registerOptimisticFold("finished:__mon__", "finished", "__mon__", monFinNext, monFinPrev, false);
        renderIncremental(false);
        post({ type: "toggleFinished" });
        return;
      }
      case "toggleCompact":
        closeMenu();
        post({ type: "toggleCompact" });
        return;
      case "toggleTreeNode": {
        var tnKey = ds.nodeKey || "";
        if (tnKey) {
          var tnCur = getTreeNodeExpandedInPayload(ui.rawPayload, tnKey);
          if (tnCur === null) tnCur = true;
          var tnNext = !tnCur;
          registerOptimisticFold("tree:" + tnKey, "tree", tnKey, tnNext, tnCur, false);
          applyPendingFoldsToPayload(ui.rawPayload);
          renderIncremental(false);
        }
        post({
          type: "toggleTreeNode",
          nodeKey: tnKey,
          taskId: ds.taskId || "",
        });
        return;
      }
      case "toggleFinishedTasks": {
        var ftKey = ds.nodeKey || "";
        if (ftKey) {
          var ftCur = getFinishedExpandedInPayload(ui.rawPayload, ftKey);
          var ftPrev = Boolean(ftCur);
          var ftNext = !ftPrev;
          setFinishedExpandedInPayload(ui.rawPayload, ftKey, ftNext);
          registerOptimisticFold("finished:" + ftKey, "finished", ftKey, ftNext, ftPrev, false);
          renderIncremental(false);
        }
        post({
          type: "toggleFinishedTasks",
          cardId: ds.cardId || "",
          nodeKey: ftKey,
        });
        return;
      }
      case "toggleWorkRounds":
        post({ type: "toggleWorkRounds", workId: ds.workId || "", taskId: ds.taskId || "" });
        return;
      case "viewRoundResult":
        post({ type: "viewRoundResult", roundId: ds.roundId || "", workId: ds.workId || "" });
        return;
      case "setTimelineWindow": {
        var wHours = Number(ds.hours || 6);
        if (ui.style === "score" && (wHours === 3 || wHours === 8 || wHours === 24)) {
          ui.scoreState.win = wHours;
          renderIncremental(false);
        }
        post({ type: "setTimelineWindow", hours: wHours });
        return;
      }
      case "setTimelineStyle":
        post({ type: "setTimelineStyle", style: ds.style || "color" });
        return;
      case "setTimelineUnit":
        post({ type: "setTimelineUnit", unit: ds.unit || "wpm" });
        return;
      case "toggleQuotaCollapsed": {
        if (ui.rawPayload && ui.rawPayload.quota) {
          var qPrev = Boolean(ui.rawPayload.quota.collapsed);
          var qNext = !qPrev;
          ui.rawPayload.quota.collapsed = qNext;
          registerOptimisticFold("quota", "quota", "quota", qNext, qPrev, false);
          renderIncremental(false);
        }
        post({ type: "toggleQuotaCollapsed" });
        return;
      }
      case "refreshUsage":
        closeMenu();
        post({ type: "refreshUsage" });
        return;
      case "openSettings":
        closeMenu();
        post({
          type: "openSettings",
          deepLink: ds.section ? { section: ds.section } : undefined,
        });
        return;
      case "openTaskPermissions":
        post({ type: "openTaskPermissions", taskId: ds.taskId || "" });
        return;
      case "openMonitor":
        closeMenu();
        post({ type: "openMonitor" });
        return;
      case "openSidebar":
        closeMenu();
        post({ type: "openSidebar" });
        return;
      case "togglePause":
        closeMenu();
        post({ type: "togglePause" });
        return;
      case "createCard":
        closeMenu();
        post({ type: "createCard" });
        return;
      case "toggleCollapse": {
        var tcCardId = ds.cardId || "";
        var tcNext = ds.collapsed !== "true";
        setCardCollapsedInPayload(ui.rawPayload, tcCardId, tcNext);
        if (ui.scoreState && ui.scoreState.fold && ui.scoreState.fold.side) {
          ui.scoreState.fold.side[tcCardId] = tcNext;
        }
        var tcSeq = registerOptimisticFold("card:" + tcCardId, "card", tcCardId, tcNext, !tcNext, true);
        renderIncremental(false);
        post({
          type: "toggleCollapse",
          cardId: tcCardId,
          collapsed: tcNext,
          foldSeq: tcSeq,
        });
        return;
      }
      case "addToCard":
        post({ type: "addToCard", cardId: ds.cardId || "" });
        return;
      case "addExistingToCard":
        post({ type: "addExistingToCard", cardId: ds.cardId || "" });
        return;
      case "newTerminalInCard":
        post({
          type: "newTerminalInCard",
          cardId: ds.cardId || "",
          cli: ds.cli || undefined,
        });
        return;
      case "launchNewCli":
        post({ type: "launchNewCli", cli: ds.cli || "" });
        return;
      case "cardMenu":
        post({
          type: "cardMenu",
          cardId: ds.cardId || "",
          action: ds.action || undefined,
        });
        return;
      case "editCardNote":
        post({ type: "editCardNote", cardId: ds.cardId || "" });
        return;
      case "editSessionNote":
        post({ type: "editSessionNote", sessionKey: ds.sessionKey || "" });
        return;
      case "rowMenu":
        post({
          type: "rowMenu",
          cardId: ds.cardId || "",
          memberKey: ds.memberKey || "",
          action: ds.action || undefined,
        });
        return;
      case "taskMenu":
        post({
          type: "taskMenu",
          taskId: ds.taskId || "",
          action: ds.action || undefined,
        });
        return;
      case "openMember": {
        var omKey = ds.memberKey || ds.sessionKey || ds.id || "";
        if (ui.surface === "monitor") {
          var omSk = ds.sessionKey || omKey;
          var omItem = ui.model && ui.model.itemIndex && ui.model.itemIndex["conv:" + omSk];
          if (omItem && omItem.isClosed) {
            openReopenConfirmModal(omSk);
          } else if (omSk) {
            post({ type: "openSession", sessionKey: omSk });
          }
        } else {
          post({ type: "openMember", memberKey: omKey });
        }
        return;
      }
      case "locateTerminal":
        post({ type: "locateTerminal", sessionKey: ds.sessionKey || "" });
        return;
      case "sendFromSource":
        post({ type: "sendFromSource", sessionKey: ds.sessionKey || "" });
        return;
      case "quickSendMain":
        post({
          type: "quickSendMain",
          cardId: ds.cardId || "",
          sessionKey: ds.sessionKey || "",
          targetKey: ds.targetKey || "",
        });
        return;
      case "toggleQuickSendPicker":
        post({
          type: "toggleQuickSendPicker",
          cardId: ds.cardId || "",
          sessionKey: ds.sessionKey || "",
        });
        return;
      case "closeQuickSendPicker":
        post({ type: "closeQuickSendPicker" });
        return;
      case "quickSendPickTarget":
        post({
          type: "quickSendPickTarget",
          cardId: ds.cardId || "",
          sessionKey: ds.sessionKey || "",
          targetKey: ds.targetKey || "",
        });
        return;
      case "quickSendPinTarget":
        post({
          type: "quickSendPinTarget",
          cardId: ds.cardId || "",
          sessionKey: ds.sessionKey || "",
          targetKey: ds.targetKey || "",
        });
        return;
      case "quickSendChooseContent":
        post({
          type: "quickSendChooseContent",
          sessionKey: ds.sessionKey || "",
          targetKey: ds.targetKey || "",
        });
        return;
      case "quickSendUndo":
        post({ type: "quickSendUndo" });
        return;
      case "quickSendView":
        post({ type: "quickSendView" });
        return;
      case "quickSendCopyClosed":
        post({ type: "quickSendCopyClosed" });
        return;
      case "quickSendJumpTarget":
        post({ type: "quickSendJumpTarget", targetKey: ds.targetKey || "" });
        return;
      case "quickSendDismissFeedback":
        post({ type: "quickSendDismissFeedback" });
        return;
      case "previewItem":
        post({
          type: "previewItem",
          batchId: ds.batchId || "",
          targetKey: ds.targetKey || "",
          itemId: ds.itemId || "",
        });
        return;
      case "editItem":
        post({
          type: "editItem",
          batchId: ds.batchId || "",
          targetKey: ds.targetKey || "",
          itemId: ds.itemId || "",
        });
        return;
      case "unstageItem":
        post({
          type: "unstageItem",
          batchId: ds.batchId || "",
          targetKey: ds.targetKey || "",
          revision: Number(ds.revision || 0),
          itemId: ds.itemId || "",
        });
        return;
      case "goToTarget":
        post({ type: "goToTarget", targetKey: ds.targetKey || "" });
        return;
      case "reconfirmBatch":
        post({
          type: "reconfirmBatch",
          targetKey: ds.targetKey || "",
          batchId: ds.batchId || "",
          revision: Number(ds.revision || 0),
        });
        return;
      case "unstageBatch":
        post({
          type: "unstageBatch",
          targetKey: ds.targetKey || "",
          batchId: ds.batchId || "",
          revision: Number(ds.revision || 0),
        });
        return;
      case "viewReceipt":
        post({ type: "viewReceipt", batchId: ds.batchId || "" });
        return;
      case "copyReceipt":
        post({ type: "copyReceipt", batchId: ds.batchId || "" });
        return;
      case "reverifyReceipt":
        post({ type: "reverifyReceipt", batchId: ds.batchId || "" });
        return;
      case "dismissReceipt":
        post({ type: "dismissReceipt", batchId: ds.batchId || "" });
        return;
      case "roundtableSectionToggle": {
        if (ui.rawPayload) {
          var rtsPrev = Boolean(ui.rawPayload.roundtablesCollapsed);
          var rtsNext = !rtsPrev;
          ui.rawPayload.roundtablesCollapsed = rtsNext;
          registerOptimisticFold("rtsec", "rtsec", "rtsec", rtsNext, rtsPrev, false);
          renderIncremental(false);
        }
        post({ type: "roundtableSectionToggle" });
        return;
      }
      case "roundtableGroupToggle": {
        var rgCardId = ds.cardId || "";
        var rgCurExp = ds.expanded === "true";
        var rgNextExp = !rgCurExp;
        if (ui.rawPayload) {
          if (!ui.rawPayload.roundtableUi) ui.rawPayload.roundtableUi = {};
          if (!ui.rawPayload.roundtableUi.groupExpanded) ui.rawPayload.roundtableUi.groupExpanded = {};
          ui.rawPayload.roundtableUi.groupExpanded[rgCardId] = rgNextExp;
          if (ui.rawPayload.score) {
            if (!ui.rawPayload.score.roundtableUi) ui.rawPayload.score.roundtableUi = {};
            if (!ui.rawPayload.score.roundtableUi.groupExpanded) ui.rawPayload.score.roundtableUi.groupExpanded = {};
            ui.rawPayload.score.roundtableUi.groupExpanded[rgCardId] = rgNextExp;
          }
          registerOptimisticFold("rtgroup:" + rgCardId, "rtgroup", rgCardId, rgNextExp, rgCurExp, false);
          renderIncremental(false);
        }
        post({
          type: "roundtableGroupToggle",
          cardId: rgCardId,
          currentExpanded: rgCurExp,
        });
        return;
      }
      case "roundtableToggle":
        post({ type: "roundtableToggle", rtId: ds.rtId || "" });
        return;
      case "roundtableTab":
        post({ type: "roundtableTab", rtId: ds.rtId || "", tab: ds.tab || "discussion" });
        return;
      case "roundtableSelectParticipant":
        post({
          type: "roundtableSelectParticipant",
          rtId: ds.rtId || "",
          participant: ds.participant || "",
        });
        return;
      case "roundtableCopyCmd":
        post({ type: "roundtableCopyCmd", cmd: ds.cmd || "" });
        showToast("已复制续跑命令");
        return;
      case "roundtableStop":
        post({ type: "roundtableStop", rtId: ds.rtId || "" });
        return;
      case "roundtableExtend":
        post({ type: "roundtableExtend", rtId: ds.rtId || "" });
        return;
      case "roundtableComment":
        post({ type: "roundtableComment", rtId: ds.rtId || "" });
        return;
      case "roundtableDetach":
        post({
          type: "roundtableDetach",
          rtId: ds.rtId || "",
          participant: ds.participant || "",
          taskId: ds.taskId || "",
        });
        return;
      case "openDelegateForm":
        if (ui.surface === "monitor") {
          openDelegateModalForMonitor(
            ds.cardId || "",
            ds.mode === "commander" ? "commander" : "delegate",
            null
          );
        } else {
          post({
            type: "openDelegateForm",
            cardId: ds.cardId || "",
            mode: ds.mode === "commander" ? "commander" : "delegate",
          });
        }
        return;
      case "closeDelegateForm":
        post({ type: "closeDelegateForm" });
        return;
      case "pickDelegateFile":
        post({ type: "pickDelegateFile" });
        return;
      case "clearDelegateFile":
        post({ type: "clearDelegateFile" });
        return;
      case "refreshDelegateRoster":
        post({ type: "refreshDelegateRoster" });
        return;
      case "submitDelegateForm": {
        var sc = ds.cardId || "";
        var sb = ui.drafts["delegate:brief:" + sc];
        var sw = ui.drafts["delegate:cwd:" + sc];
        var toSel = rootEl && rootEl.querySelector('[data-focus-key="delegate:to:' + cssEsc(sc) + '"]');
        var resSel = rootEl && rootEl.querySelector('[data-focus-key="delegate:resume:' + cssEsc(sc) + '"]');
        post({
          type: "submitDelegateForm",
          cardId: sc,
          to: toSel ? toSel.value : undefined,
          briefText: sb,
          cwd: sw,
          resumeValue: resSel ? resSel.value : undefined,
        });
        return;
      }
      case "closeFollowUpBox":
        post({ type: "closeFollowUpBox" });
        return;
      case "submitFollowUp": {
        var ft = ds.taskId || "";
        post({
          type: "submitFollowUp",
          taskId: ft,
          briefText: ui.drafts["followup:" + ft],
        });
        return;
      }
      case "openSendToTask":
        if (ui.surface === "monitor") {
          var otId = ds.taskId || "";
          if (otId) openTaskMessageModal(otId, false, "", "");
        } else {
          post({ type: "openSendToTask", taskId: ds.taskId || "" });
        }
        return;
      case "closeSendToTaskBox":
        post({ type: "closeSendToTaskBox" });
        return;
      case "submitSendToTask": {
        var stid = ds.taskId || "";
        post({
          type: "submitSendToTask",
          taskId: stid,
          text: ui.drafts["sendtotask:" + stid],
        });
        return;
      }
      case "restartExtensionHost":
        post({ type: "restartExtensionHost" });
        return;
      case "openExtensionsView":
        post({ type: "openExtensionsView" });
        return;
      case "runDoctor":
        closeMenu();
        post({ type: "runDoctor" });
        return;
      case "applyHooks":
        post({ type: "applyHooks" });
        return;
      case "installSkills":
        post({ type: "installSkills" });
        return;
      case "openPythonSettings":
        post({ type: "openPythonSettings" });
        return;
    }
  }

  // ---- Incoming Extension Host Messages ----
  window.addEventListener("message", function (ev) {
    var msg = ev.data;
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "state" && msg.payload) {
      if (msg.uiStyle === "score" || msg.uiStyle === "merged" || msg.uiStyle === "tiles") {
        var normMsgStyle = normalizeClientStyle(msg.uiStyle);
        if (normMsgStyle !== ui.style) {
          ui.rawPayload = msg.payload;
          applyPendingFoldsToPayload(ui.rawPayload);
          applyStyle(normMsgStyle);
          return;
        }
      }
      if (drag && drag.started) {
        ui.pendingPayloadDuringDrag = msg.payload;
        return;
      }
      ui.rawPayload = msg.payload;
      applyPendingFoldsToPayload(ui.rawPayload);
      renderIncremental(false);
    } else if (
      msg.type === "setStyle" &&
      (msg.style === "score" || msg.style === "merged" || msg.style === "tiles")
    ) {
      applyStyle(normalizeClientStyle(msg.style));
    } else if (msg.type === "elapsed" && msg.payload) {
      applyElapsedPatch(msg.payload);
    } else if (msg.type === "foldResult") {
      var fKey = msg.cardId ? "card:" + msg.cardId : "";
      var pend = fKey && ui.pendingFolds ? ui.pendingFolds[fKey] : null;
      if (pend && msg.foldSeq != null && msg.foldSeq !== pend.seq) {
        return;
      }
      if (msg.ok) {
        if (pend) delete ui.pendingFolds[fKey];
      } else {
        var revertVal = pend ? Boolean(pend.prev) : Boolean(msg.collapsed);
        if (pend) delete ui.pendingFolds[fKey];
        if (msg.cardId) {
          setCardCollapsedInPayload(ui.rawPayload, msg.cardId, revertVal);
          if (ui.scoreState && ui.scoreState.fold && ui.scoreState.fold.side) {
            ui.scoreState.fold.side[msg.cardId] = revertVal;
          }
        }
        showToast(msg.error || "折叠状态保存失败，已恢复", "warn");
        renderIncremental(false);
      }
    } else if (msg.type === "detailResult" && msg.itemId) {
      var cachedObj = Object.assign({ loading: false }, msg);
      ui.detailCache[msg.itemId] = cachedObj;
      if (ui.scoreState && ui.scoreState.detailCache) {
        ui.scoreState.detailCache[msg.itemId] = cachedObj;
        if (msg.digest && msg.digest.crew && typeof msg.digest.crew === "object") {
          var crewKeys = Object.keys(msg.digest.crew);
          for (var cki = 0; cki < crewKeys.length; cki++) {
            var ck = crewKeys[cki];
            ui.scoreState.detailCache[ck] = {
              loading: false,
              log: msg.digest.crew[ck],
            };
          }
        }
      }
      if (ui.activeModal && ui.activeModal.itemId === msg.itemId) {
        if (ui.activeModal.kind === "conv_full") {
          var cfb = document.getElementById("loaConvFullBody");
          if (cfb) cfb.innerHTML = renderConvFullBodyHtml(ui.activeModal.sessionKey, msg.itemId);
        } else if (ui.activeModal.kind === "rt_full") {
          var rfb = document.getElementById("loaRtFullBody");
          if (rfb) rfb.innerHTML = renderRtFullBodyHtml(ui.activeModal.rtId, msg.itemId);
        }
      }
      renderIncremental(false);
    } else if (msg.type === "stageConflict") {
      openStageConflictModal(msg);
    } else if (msg.type === "stageResult") {
      if (msg.ok) {
        showToast(msg.message || "已待附到目标下一问");
      } else if (msg.unsupported) {
        openModal({
          kind: "unsupported_handoff",
          title: "Hub 暂不支持无来源会话直接待附",
          bodyHtml:
            '<p class="loa-selectable">' +
            esc(msg.message || "该任务没有关联的可暂存会话转录。") +
            "</p>" +
            (msg.draftText
              ? '<textarea class="loa-field" rows="4" id="loaModalHandoffText" readonly>' +
                esc(msg.draftText) +
                "</textarea>"
              : ""),
          footHtml:
            (msg.draftText
              ? '<button type="button" class="loa-btn-sm loa-btn-pri" data-act="copyHandoffDraft">复制交接草稿</button>'
              : "") +
            '<button type="button" class="loa-btn-sm" data-act="closeModal">知道了</button>',
        });
      } else {
        showToast(msg.message || "暂存失败", "warn");
      }
    } else if (msg.type === "taskMessageResult") {
      if (msg.ok) {
        showToast("已投递至任务信箱");
      } else if (!msg.cancelled) {
        showToast(msg.message || "投递失败", "warn");
      }
    } else if (msg.type === "focusWebview") {
      window.focus();
    } else if (msg.type === "scrollToTop") {
      window.scrollTo(0, 0);
    } else if (msg.type === "measureLayout") {
      var cw = document.documentElement.clientWidth || window.innerWidth || 0;
      var sw = document.documentElement.scrollWidth || 0;
      var rsw = rootEl ? rootEl.scrollWidth : sw;
      post({
        type: "layoutMetrics",
        innerWidth: window.innerWidth || 0,
        clientWidth: cw,
        scrollWidth: sw,
        rootScrollWidth: rsw,
        narrowActive: cw < 360,
        overflowX: sw > cw + 1 || rsw > cw + 1,
      });
    } else if (msg.type === "inspectDom") {
      var cw2 = document.documentElement.clientWidth || window.innerWidth || 0;
      var sw2 = document.documentElement.scrollWidth || 0;
      var anims =
        typeof document.getAnimations === "function"
          ? document.getAnimations().filter(function (a) {
              return a.playState === "running";
            }).length
          : 0;
      var visibleTasks = Array.prototype.slice
        .call(rootEl ? rootEl.querySelectorAll('[data-item^="task:"]') : [])
        .map(function (el) {
          return el.getAttribute("data-item").slice(5);
        });
      post({
        type: "domInspection",
        scrollTop: window.scrollY || document.documentElement.scrollTop || 0,
        activeTaskId: ui.openPeekId.indexOf("task:") === 0 ? ui.openPeekId.slice(5) : null,
        activeTag: document.activeElement ? document.activeElement.tagName : null,
        finishedExpanded: Boolean(ui.model && ui.model.finishedExpanded),
        compact: Boolean(ui.model && ui.model.compact),
        collapsedTaskIds: [],
        rowTokens: Object.assign({}, ui.rowTokens),
        visibleTaskIds: visibleTasks,
        runningAnimationCount: anims,
        rightEdgeClipped: sw2 > cw2 + 1,
        maxRightEdge: sw2,
        innerWidth: window.innerWidth || 0,
        clientWidth: cw2,
        scrollWidth: sw2,
        clientHeight: document.documentElement.clientHeight || 0,
        scrollHeight: document.documentElement.scrollHeight || 0,
        overflowX: sw2 > cw2 + 1,
        eventTimeVisibleCount: rootEl ? rootEl.querySelectorAll("[data-elapsed-node]").length : 0,
        bodyClass: document.body ? document.body.className : "",
        backgroundColor: getComputedStyle(document.body).backgroundColor,
        foregroundColor: getComputedStyle(document.body).color,
      });
    }
  });

  function syncVisibility() {
    if (!document.body) return;
    var isHid = Boolean(document.hidden);
    document.body.classList.toggle("loa-hidden", isHid);
  }
  document.addEventListener("visibilitychange", syncVisibility);
  syncVisibility();

  // rAF-debounced ResizeObserver + window resize (keeps Score SVG width and Sidebar responsive layout aligned)
  var resizeRaf = null;
  function handleViewportResize() {
    if (resizeRaf !== null) return;
    var scheduleFn =
      typeof requestAnimationFrame === "function"
        ? requestAnimationFrame
        : function (cb) {
            return setTimeout(cb, 16);
          };
    resizeRaf = scheduleFn(function () {
      resizeRaf = null;
      if (ui.style === "score" && ui.surface === "monitor" && window.LoaScoreRenderer && rootEl) {
        var newW = rootEl.clientWidth || window.innerWidth || 560;
        if (Math.abs((ui.scoreState.width || 0) - newW) > 1) {
          renderIncremental(false);
        } else {
          window.LoaScoreRenderer.drawMonitorSvgs(rootEl, ui.scorePrepared, ui.scoreNowSec, ui.scoreState);
          if (ui.scoreState.hover) applyScoreHoverClasses(ui.scoreState.hover);
        }
      } else if (ui.surface === "sidebar" || ui.style === "score") {
        renderIncremental(false);
      }
    });
  }
  window.addEventListener("resize", handleViewportResize);
  if (typeof ResizeObserver === "function" && rootEl) {
    var ro = new ResizeObserver(function () {
      handleViewportResize();
    });
    ro.observe(rootEl);
  }

  // Expose controlled test API for headless Edge verification (never modifies external state).
  window.__LOA_UI__ = {
    getState: function () {
      return {
        surface: ui.surface,
        style: ui.style,
        openPeekId: ui.openPeekId,
        openMore: ui.openMore,
        localFold: ui.localFold,
        pendingFolds: ui.pendingFolds,
        scoreState: ui.scoreState
          ? {
              win: ui.scoreState.win,
              open: ui.scoreState.open,
              fold: ui.scoreState.fold,
              tabs: ui.scoreState.tabs,
              idle: ui.scoreState.idle,
              hover: ui.scoreState.hover,
              width: ui.scoreState.width,
            }
          : null,
        drafts: ui.drafts,
        dragging: Boolean(drag && drag.started),
        modalKind: ui.activeModal ? ui.activeModal.kind : null,
      };
    },
    setStyle: function (s) {
      applyStyle(s);
    },
    receiveMessage: function (msg) {
      window.dispatchEvent(new MessageEvent("message", { data: msg }));
    },
  };

  // Initial mount
  applyStyle(currentStyle, { preserveScroll: false });
  post({ type: "ready" });
})();
