/* LordOfAgent v0.9.4 — Pure Layout Rules, Normalization & Formatting (UMD)
 * Importable in Node unit tests and loaded directly in VS Code webviews.
 * Zero DOM dependencies, zero fabricated data, zero personal strings.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.LoaLayoutRules = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  var MAX_VISIBLE_WORKERS = 3;

  // Rule 1: Hue = CLI. Each CLI has 3 neighbouring tones chosen by branch.
  // Tuple: [depth0_conv, depth1_commander, depth2_worker, ink]
  var CLI_TONES = {
    claude: [
      ["#a04740", "#793936", "#492729", "#ffb2a8"],
      ["#a14e30", "#7a3a26", "#512c20", "#ffc09a"],
      ["#994155", "#763344", "#4b2432", "#ffafc1"],
    ],
    codex: [
      ["#355fac", "#294984", "#192e57", "#aacaff"],
      ["#206c9c", "#1a547e", "#13354e", "#96dbff"],
      ["#5455ac", "#403e88", "#2c295b", "#c7c1ff"],
    ],
    agy: [
      ["#107563", "#0d584d", "#083b34", "#80efd0"],
      ["#287345", "#1d5936", "#113d29", "#a1efb7"],
      ["#077477", "#0a575b", "#07393f", "#81e9e8"],
    ],
  };

  var CLI_LABELS = {
    claude: "Claude",
    codex: "Codex",
    agy: "agy",
  };

  var CLI_LETTERS = {
    claude: "C",
    codex: "X",
    agy: "A",
  };

  function normalizeCli(raw) {
    var s = String(raw || "").trim().toLowerCase();
    if (s === "codex") return "codex";
    if (s === "agy") return "agy";
    if (s === "claude" || s === "claude_note" || s === "claude_handoff" || s === "note_only") {
      return "claude";
    }
    return "claude";
  }

  function cliLabel(cli) {
    return CLI_LABELS[normalizeCli(cli)] || "Claude";
  }

  function cliLetter(cli) {
    return CLI_LETTERS[normalizeCli(cli)] || "C";
  }

  function escapeHtml(val) {
    return String(val == null ? "" : val)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  // A11: Format cost strings compactly: "$1.3587 + unknown" -> "$1.36+", "$1.3587" -> "$1.36".
  function formatCompactCostText(raw) {
    var s = String(raw == null ? "" : raw).trim();
    if (!s) return "";
    if (/^(?:unknown|额度制(?:，无公开价)?|—|-)$/i.test(s)) return "";
    var plusUnknown = s.match(/^\$(\d+(?:\.\d+)?)\s*\+\s*(?:unknown|额度制.*)$/i);
    if (plusUnknown) {
      var v = Number(plusUnknown[1]);
      if (Number.isFinite(v)) {
        return "$" + v.toFixed(2) + "+";
      }
    }
    var replaced = s.replace(/\$(\d+(?:\.\d+)?)\s*\+\s*(?:unknown|额度制[^,\s·]*)/gi, function (_m, n) {
      var v = Number(n);
      return Number.isFinite(v) ? "$" + v.toFixed(2) + "+" : _m;
    });
    replaced = replaced.replace(/\$(\d+\.\d{3,})/g, function (_m, n) {
      var v = Number(n);
      return Number.isFinite(v) ? "$" + v.toFixed(2) : _m;
    });
    return replaced;
  }

  // Deterministic FNV-1a 32-bit hash for stable IDs/UIDs.
  function stableHash(str) {
    var s = String(str || "");
    var h = 2166136261;
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  // Rule 1: Hue = CLI, 3 neighbouring tones chosen by branch, worker inherits commander tone.
  function resolveBranchTone(cli, stableKey, inheritedBranchIndex) {
    var norm = normalizeCli(cli);
    var palette = CLI_TONES[norm] || CLI_TONES.claude;
    var branchIdx =
      typeof inheritedBranchIndex === "number" &&
      inheritedBranchIndex >= 0 &&
      inheritedBranchIndex < palette.length
        ? inheritedBranchIndex
        : stableHash(norm + ":" + String(stableKey || "")) % palette.length;
    return {
      cli: norm,
      branchIndex: branchIdx,
      values: palette[branchIdx],
    };
  }

  function toneCssVars(tone, depth, opts) {
    var d = depth === 1 ? 1 : depth >= 2 ? 2 : 0;
    var vals = tone.values;
    var isRest = Boolean(opts && opts.resting);
    var isMainIdle = Boolean(opts && opts.mainIdle);
    var isIdleNotClosed = Boolean(opts && opts.idleNotClosed);
    var isMonitor = Boolean(opts && opts.surface === "monitor");

    var surface;
    if (isRest) {
      surface =
        "color-mix(in srgb," +
        vals[1] +
        " " +
        (isIdleNotClosed ? "48%" : "34%") +
        ",#1c242c)";
    } else if (isMainIdle) {
      surface = "color-mix(in srgb," + vals[0] + " 84%,#1c242c)";
    } else if (isMonitor && d === 2) {
      surface = "color-mix(in srgb," + vals[1] + " 52%," + vals[2] + ")";
    } else {
      surface = vals[d];
    }

    var wash = d === 0 ? "36%" : d === 1 ? "29%" : "21%";
    var paper = d === 0 ? "13%" : d === 1 ? "9%" : "6%";
    return {
      surface: surface,
      ink: vals[3],
      rootTint: vals[0],
      wash: wash,
      paper: paper,
      branch: tone.branchIndex,
      depth: d,
    };
  }

  // Rule 3: weight = sqrt(n / max) quantized upward in steps of 0.2, floor 0.4.
  function computeCardWeight(turns24h, maxTurns24h) {
    var n =
      typeof turns24h === "number" && Number.isFinite(turns24h) && turns24h >= 0
        ? turns24h
        : 0;
    var m =
      typeof maxTurns24h === "number" && Number.isFinite(maxTurns24h) && maxTurns24h > 0
        ? maxTurns24h
        : 1;
    var raw = Math.sqrt(n / m);
    var stepped = Math.ceil(raw * 5 - 1e-9) / 5;
    return Math.max(0.4, Math.min(1, Math.round(stepped * 10) / 10));
  }

  function computeHeroHeight(weight) {
    var w =
      typeof weight === "number" && Number.isFinite(weight)
        ? Math.max(0.4, Math.min(1, weight))
        : 0.8;
    return Math.round(92 + 54 * w); // 114px..146px (always > solo commander <= 94px)
  }

  // Rule 3 + A1: Monitor card order follows 24h main-conversation turn weight;
  // unknown 24h count stays null and gets floor weight 0.4; ties keep user card order.
  // Cardless groups always sort after user cards and never get a hero.
  function sortMonitorCards(cards) {
    if (!Array.isArray(cards) || cards.length === 0) {
      return [];
    }
    var knownMax = 0;
    for (var i = 0; i < cards.length; i++) {
      var c0 = cards[i];
      if (!c0 || c0.isCardless) continue;
      var t24 = c0.turns24h;
      if (typeof t24 === "number" && Number.isFinite(t24) && t24 >= 0) {
        if (t24 > knownMax) knownMax = t24;
      }
    }
    var indexed = cards.map(function (c, idx) {
      var isCardless = Boolean(!c || c.isCardless);
      var hasKnown =
        !isCardless &&
        typeof c.turns24h === "number" &&
        Number.isFinite(c.turns24h) &&
        c.turns24h >= 0;
      var w;
      if (isCardless || !hasKnown) {
        w = 0.4; // A1: unknown 24h count gets floor size 0.4
      } else if (knownMax <= 0) {
        w = 0.4;
      } else {
        w = computeCardWeight(c.turns24h, knownMax);
      }
      return {
        card: c,
        idx: idx,
        weight: w,
        isCardless: isCardless,
        hasPositiveKnown: hasKnown && c.turns24h > 0,
      };
    });
    indexed.sort(function (a, b) {
      if (a.isCardless !== b.isCardless) return a.isCardless ? 1 : -1;
      if (b.weight !== a.weight) return b.weight - a.weight;
      if (a.hasPositiveKnown !== b.hasPositiveKnown) return a.hasPositiveKnown ? -1 : 1;
      var oa = typeof a.card.order === "number" ? a.card.order : a.idx;
      var ob = typeof b.card.order === "number" ? b.card.order : b.idx;
      if (oa !== ob) return oa - ob;
      return a.idx - b.idx;
    });
    return indexed.map(function (x) {
      return Object.assign({}, x.card, { weight: x.weight });
    });
  }

  function isActiveTaskStatus(status) {
    return (
      status === "running" ||
      status === "queued" ||
      status === "starting" ||
      status === "waiting_approval" ||
      status === "waiting_user" ||
      status === "cancelling" ||
      status === "stop_unconfirmed"
    );
  }

  function isFinishedTaskStatus(status) {
    return (
      status === "completed" ||
      status === "completed_unconfirmed" ||
      status === "needs_review" ||
      status === "failed" ||
      status === "cancelled" ||
      status === "taken_over"
    );
  }

  // Rule 5: Priority order for workers: failed (0), overdue (1), unread (2), running/active (3), rest (4).
  function workerRank(task) {
    if (!task) return 4;
    if (task.status === "failed") return 0;
    if (task.isOverdue) return 1;
    if (task.isUnread) return 2;
    if (isActiveTaskStatus(task.status)) return 3;
    return 4;
  }

  // Rule 5: At most `maxShown` (3) workers shown; never fold exactly one (if 4 total, show all 4).
  function pickVisibleWorkers(tasks, maxShown) {
    var cap = typeof maxShown === "number" && maxShown > 0 ? maxShown : MAX_VISIBLE_WORKERS;
    if (!Array.isArray(tasks) || tasks.length === 0) {
      return { visible: [], folded: [] };
    }
    var sorted = tasks
      .map(function (t, i) {
        return { t: t, i: i, r: workerRank(t) };
      })
      .sort(function (a, b) {
        return a.r - b.r || a.i - b.i;
      })
      .map(function (x) {
        return x.t;
      });
    // Never fold a single item: the fold line takes the same space.
    if (sorted.length <= cap + 1) {
      return { visible: sorted, folded: [] };
    }
    return {
      visible: sorted.slice(0, cap),
      folded: sorted.slice(cap),
    };
  }

  // Rule 5: Finished and read workers leave the monitor active board (they stay in 已完成).
  function filterMonitorActiveWorkers(tasks) {
    if (!Array.isArray(tasks)) return [];
    return tasks.filter(function (t) {
      if (!t) return false;
      if (isActiveTaskStatus(t.status)) return true;
      if (t.isUnread) return true;
      if (t.status === "failed" && t.isUserOwned !== false && t.isUnread) return true;
      return false;
    });
  }

  // Rule 5: Any number of commanders, two per row, odd last one full width.
  function chunkCommanders(commanders) {
    var rows = [];
    if (!Array.isArray(commanders) || commanders.length === 0) return rows;
    for (var i = 0; i < commanders.length; i += 2) {
      var pair = commanders.slice(i, i + 2);
      rows.push({
        items: pair,
        solo: pair.length === 1,
        rowIndex: Math.floor(i / 2),
      });
    }
    return rows;
  }

  // Rule 6: Sidebar > 3 siblings -> lower-priority extras render as slim 1-line rows IN PLACE.
  // Never slim just 1 sibling (same 3+1 rule as monitor fold).
  function computeSidebarSlimIds(siblings, maxFull) {
    var res = pickVisibleWorkers(siblings, maxFull || MAX_VISIBLE_WORKERS);
    var set = {};
    for (var i = 0; i < res.folded.length; i++) {
      var id = res.folded[i].id || res.folded[i].taskId;
      if (id) set[id] = true;
    }
    return set;
  }

  // Rule 6: Two abreast in sidebar ONLY for exactly two workers whose shortened titles both fit.
  function canPairSidebarWorkers(workers, parentTitle, containerWidthPx) {
    if (!Array.isArray(workers) || workers.length !== 2) return false;
    var w = typeof containerWidthPx === "number" && containerWidthPx > 0 ? containerWidthPx : 360;
    if (w < 270) return false;
    var maxChars = Math.max(8, Math.floor((w - 110) / 15));
    for (var i = 0; i < 2; i++) {
      var t = workers[i];
      if (!t || t.isCommander || t.role === "commander") return false;
      var sh = shortenTitle(t.title || "", parentTitle || "");
      if (displayCharUnits(sh) > maxChars) return false;
    }
    return true;
  }

  function displayCharUnits(str) {
    var s = String(str || "");
    var units = 0;
    for (var i = 0; i < s.length; i++) {
      units += s.charCodeAt(i) > 255 ? 1.8 : 1;
    }
    return units;
  }

  // Rule 7: Drop prefix shared with parent and a following "Stage" (case-insensitive) / delimiter.
  function shortenTitle(title, parentTitle) {
    var raw = String(title || "").trim();
    if (!raw) return "";
    var pRaw = String(parentTitle || "").trim();
    if (!pRaw) return raw;

    var a = raw.split(/\s+/);
    var b = pRaw.split(/\s+/);
    var i = 0;
    while (i < a.length - 1 && i < b.length && a[i].toLowerCase() === b[i].toLowerCase()) {
      i++;
    }
    // Also strip leading punctuation-delimited parent prefix (e.g. "E-06 · ..." vs "E-06 · ...")
    while (i < a.length - 1 && /^(stage|·|:|-|–|—|\|)$/i.test(a[i])) {
      i++;
    }
    var shortened = a.slice(i).join(" ").trim();
    return shortened || raw;
  }

  // Rule 7: Extract real code (e.g. "2C", "A.1", "A.1 & A.3", "E-06") from title; never invent one.
  function extractTaskCode(title) {
    var t = String(title || "").trim();
    if (!t) return "";
    var m1 = t.match(/\bStage\s+([\dA-Z][\w.]*(?:\s*&\s*[A-Z\d][\w.]*)*)/i);
    if (m1 && m1[1]) return m1[1].trim();
    var m2 = t.match(
      /^((?:[A-Z]{1,3}-?\d+[A-Z]?|\d?[A-Z][.\d]+|\d[A-Z])(?:\s*&\s*(?:[A-Z]{1,3}-?\d+[A-Z]?|\d?[A-Z][.\d]+|\d[A-Z]|[A-Z]))*)(?=[\s·:\-]|$)/
    );
    if (m2 && m2[1]) return m2[1].trim();
    return "";
  }

  // Rule 9: Commander waiting for children is calm "调度中", NEVER "stalled".
  function isCommanderWaiting(task, children) {
    if (!task) return false;
    var kids = Array.isArray(children)
      ? children
      : Array.isArray(task.children)
      ? task.children
      : [];
    var activeKids = kids.filter(function (c) {
      return c && isActiveTaskStatus(c.status);
    });
    if (activeKids.length > 0 && isActiveTaskStatus(task.status)) return true;
    if (task.waitingChildLabel && isActiveTaskStatus(task.status)) return true;
    return false;
  }

  function commanderStatusHeadline(task, children) {
    var kids = Array.isArray(children)
      ? children
      : Array.isArray(task && task.children)
      ? task.children
      : [];
    var activeKids = kids.filter(function (c) {
      return c && isActiveTaskStatus(c.status);
    });
    if (task.status === "failed") {
      return "运行失败";
    }
    if (task.status === "waiting_approval") {
      return "等待审批";
    }
    if (task.status === "waiting_user") {
      return "等待处理";
    }
    if (activeKids.length === 1) {
      var code =
        activeKids[0].code ||
        extractTaskCode(activeKids[0].shortTitle || activeKids[0].title || "");
      var lbl = code || activeKids[0].shortTitle || shortenTitle(activeKids[0].title || "", task.title || "");
      return "等 " + (lbl || "1 个子任务");
    }
    if (activeKids.length > 1) {
      return "等 " + activeKids.length + " 个子任务";
    }
    if (task.waitingChildLabel) {
      return "调度中";
    }
    if (task.status === "completed") {
      return "已完成";
    }
    if (task.status === "cancelled") {
      return "已取消";
    }
    return isActiveTaskStatus(task.status) ? "运行中" : task.statusLabel || "已结束";
  }

  // Rule 2: Closed / idle / read-finished items are greyed; idle main conv is only slightly muted.
  function isRestingItem(item) {
    if (!item) return true;
    if (item.kind === "conversation") {
      if (item.isMainConv) {
        return Boolean(item.isClosed);
      }
      return Boolean(item.isClosed || !item.isRunning);
    }
    if (item.kind === "task") {
      if (item.isUnread) return false;
      if (isActiveTaskStatus(item.status)) return false;
      if (item.status === "failed" && item.isUnread) return false;
      return true;
    }
    return false;
  }

  function isMainIdle(item) {
    return Boolean(
      item &&
        item.kind === "conversation" &&
        item.isMainConv &&
        !item.isClosed &&
        !item.isRunning
    );
  }

  // A4: True uniform time-axis sparkline.
  // Covered idle periods sit at 0; missing time intervals (> 1.55 * step) break the path into
  // disjoint segments (NEVER connect sparse buckets with straight diagonal lines across gaps!).
  function buildSparklineSvg(buckets, opts) {
    if (!Array.isArray(buckets) || buckets.length === 0) {
      return "";
    }
    var byTs = {};
    var tsList = [];
    for (var i = 0; i < buckets.length; i++) {
      var b = buckets[i];
      if (!Array.isArray(b) || b.length < 2) continue;
      var ts = Number(b[0]);
      var val = Number(b[1]);
      if (Number.isFinite(ts) && Number.isFinite(val) && val >= 0) {
        if (!Object.prototype.hasOwnProperty.call(byTs, ts)) {
          tsList.push(ts);
          byTs[ts] = val;
        } else {
          byTs[ts] = Math.max(byTs[ts], val);
        }
      }
    }
    if (tsList.length === 0) {
      return "";
    }
    tsList.sort(function (a, b) {
      return a - b;
    });
    var valid = [];
    var maxVal = 0;
    for (var j = 0; j < tsList.length; j++) {
      var v = byTs[tsList[j]];
      valid.push([tsList[j], v]);
      if (v > maxVal) maxVal = v;
    }
    if (maxVal <= 0) {
      return "";
    }

    var stepSec =
      opts && typeof opts.bucketStepSec === "number" && opts.bucketStepSec > 0
        ? opts.bucketStepSec
        : 0;
    if (!stepSec) {
      var minDiff = Infinity;
      for (var d = 1; d < valid.length; d++) {
        var diff = valid[d][0] - valid[d - 1][0];
        if (diff > 0 && diff < minDiff) minDiff = diff;
      }
      stepSec = Number.isFinite(minDiff) ? Math.max(60, Math.min(3600, minDiff)) : 300;
    }

    var W = 200;
    var H = 28;
    var domainStart;
    var domainEnd;
    if (opts && typeof opts.nowSec === "number" && Number.isFinite(opts.nowSec) && opts.nowSec > 0) {
      var winSec =
        typeof opts.windowSec === "number" && Number.isFinite(opts.windowSec) && opts.windowSec > 0
          ? opts.windowSec
          : 6 * 3600;
      domainEnd = Math.max(opts.nowSec, valid[valid.length - 1][0]);
      var earliest = Math.max(domainEnd - 24 * 3600, valid[0][0]);
      domainStart = Math.min(earliest, domainEnd - winSec);
    } else {
      domainStart =
        opts && typeof opts.windowStartSec === "number" && Number.isFinite(opts.windowStartSec)
          ? opts.windowStartSec
          : valid.length === 1
          ? valid[0][0] - stepSec * 5
          : valid[0][0];
      domainEnd =
        opts && typeof opts.windowEndSec === "number" && Number.isFinite(opts.windowEndSec)
          ? opts.windowEndSec
          : valid[valid.length - 1][0];
    }
    var span = Math.max(stepSec, domainEnd - domainStart);

    // Split into contiguous time-axis runs; break whenever gap > 1.55 * stepSec.
    var gapLimit = stepSec * 1.55;
    var runs = [];
    var curRun = [valid[0]];
    for (var k = 1; k < valid.length; k++) {
      if (valid[k][0] - valid[k - 1][0] > gapLimit) {
        runs.push(curRun);
        curRun = [valid[k]];
      } else {
        curRun.push(valid[k]);
      }
    }
    runs.push(curRun);

    // Idle time between buckets is known zero usage: drop to the baseline, stay flat, rise again.
    var filled = [];
    for (var g = 0; g < valid.length; g++) {
      if (g > 0 && valid[g][0] - valid[g - 1][0] > gapLimit) {
        filled.push([valid[g - 1][0] + stepSec * 0.5, 0], [valid[g][0] - stepSec * 0.5, 0]);
      }
      filled.push(valid[g]);
    }
    if (domainEnd - valid[valid.length - 1][0] > gapLimit) {
      filled.push([valid[valid.length - 1][0] + stepSec * 0.5, 0], [domainEnd, 0]);
    }
    var segmentCount = runs.length;
    runs = [filled];

    var svgParts = [];
    var lastLivePt = null;
    var barW = Math.max(2.6, Math.min(7.5, (stepSec / span) * (W - 6)));

    for (var rIdx = 0; rIdx < runs.length; rIdx++) {
      var run = runs[rIdx];
      var pts = [];
      for (var pIdx = 0; pIdx < run.length; pIdx++) {
        var x = 3 + ((run[pIdx][0] - domainStart) / span) * (W - 6);
        x = Math.max(3, Math.min(W - 3, x));
        var norm = run[pIdx][1] <= 0 ? 0 : Math.sqrt(run[pIdx][1] / maxVal);
        var y = run[pIdx][1] <= 0 ? H - 2 : H - 2 - norm * (H - 6);
        pts.push([Number(x.toFixed(1)), Number(y.toFixed(1)), run[pIdx][1]]);
      }
      if (pts.length === 1) {
        var sp = pts[0];
        if (sp[2] > 0) {
          var bh = Math.max(2.2, H - 2 - sp[1]);
          svgParts.push(
            '<rect class="spark-bar" x="' +
              Math.max(1, sp[0] - barW * 0.5).toFixed(1) +
              '" y="' +
              sp[1].toFixed(1) +
              '" width="' +
              barW.toFixed(1) +
              '" height="' +
              bh.toFixed(1) +
              '" rx="1" fill="currentColor" opacity="0.82"/>'
          );
          lastLivePt = sp;
        }
      } else {
        var lineD =
          "M" +
          pts
            .map(function (pt) {
              return pt[0] + "," + pt[1];
            })
            .join(" L");
        var areaD =
          "M" +
          pts[0][0] +
          "," +
          H +
          " L" +
          pts
            .map(function (pt) {
              return pt[0] + "," + pt[1];
            })
            .join(" L") +
          " L" +
          pts[pts.length - 1][0] +
          "," +
          H +
          " Z";
        svgParts.push('<path class="spark-area" d="' + areaD + '" fill="currentColor" opacity="0.16"/>');
        svgParts.push(
          '<path class="spark-line" fill="none" d="' +
            lineD +
            '" stroke="currentColor" stroke-width="1.45" vector-effect="non-scaling-stroke"/>'
        );
        lastLivePt = pts[pts.length - 1];
      }
    }

    if (svgParts.length === 0) {
      return "";
    }
    var cls = escapeHtml((opts && opts.className) || "loa-spark");
    var isLive = Boolean(opts && opts.live && lastLivePt);
    return (
      '<svg class="' +
      cls +
      '" data-segments="' +
      segmentCount +
      '" viewBox="0 0 ' +
      W +
      " " +
      H +
      '" preserveAspectRatio="none" aria-hidden="true">' +
      svgParts.join("") +
      (isLive
        ? // Zero-length round-capped stroke: stays circular although the viewBox is stretched.
          '<path class="live" d="M' +
          lastLivePt[0] +
          "," +
          lastLivePt[1] +
          'h0.01" fill="none" stroke="currentColor" stroke-width="5.5" stroke-linecap="round" vector-effect="non-scaling-stroke"/>'
        : "") +
      "</svg>"
    );
  }

  function computeQuotaElapsedPercent(resetsAtMs, windowMinutes, nowMs) {
    var rMs =
      typeof resetsAtMs === "string" && resetsAtMs.trim()
        ? Date.parse(resetsAtMs)
        : resetsAtMs;
    if (typeof rMs !== "number" || !Number.isFinite(rMs)) {
      return null;
    }
    var winMin =
      typeof windowMinutes === "number" && Number.isFinite(windowMinutes) && windowMinutes > 0
        ? windowMinutes
        : 300;
    var now = typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : Date.now();
    var frac = 1 - (rMs - now) / (winMin * 60000);
    return Math.max(0, Math.min(100, Math.round(frac * 100)));
  }

  // Drag routing rules (shared across both styles and both views).
  function computeDragRoute(src, target) {
    if (!src || !target) return null;
    if (target.dropKind === "action") {
      if (target.actionKind === "delegate") {
        return {
          kind: "delegate",
          cardId: target.cardId || src.cardId || "",
          ghostText: "带入材料 · 委派 Worker",
        };
      }
      if (target.actionKind === "commander") {
        return {
          kind: "commander",
          cardId: target.cardId || src.cardId || "",
          ghostText: "带入材料 · 委派 Commander",
        };
      }
      if (target.actionKind === "roundtable") {
        return {
          kind: "roundtable",
          cardId: target.cardId || src.cardId || "",
          rtId: target.rtId || "",
          ghostText: target.rtId ? "带入材料 · 圆桌留言" : "带入材料 · 新建圆桌草稿",
        };
      }
      return null;
    }

    if (!target.itemId || src.itemId === target.itemId) return null;

    if (target.itemKind === "task") {
      if (!isActiveTaskStatus(target.status)) return null;
      var isCmd = Boolean(target.isCommander || target.role === "commander");
      return {
        kind: isCmd ? "progress_report" : "task_instruction",
        targetId: target.taskId || target.itemId,
        targetTitle: target.title || "",
        isCommander: isCmd,
        ghostText:
          (isCmd ? "写进展汇报" : "写补充指令") +
          " → " +
          (target.shortTitle || target.title || target.itemId),
      };
    }

    if (target.itemKind === "conversation") {
      if (!target.sessionKey && !target.termId) return null;
      if (src.itemKind === "conversation") {
        if (src.turnCount === 0) return null;
        var turnTag =
          typeof src.turnCount === "number" && src.turnCount > 0
            ? "第 " + src.turnCount + " 轮问答"
            : "最新完整轮问答";
        return {
          kind: "stage_turn",
          sourceKey: src.sessionKey,
          targetKey: target.sessionKey || (target.termId ? "term:" + target.termId : ""),
          targetClosed: Boolean(target.isClosed),
          targetTitle: target.title || "",
          ghostText: "待附" + turnTag + " → " + (target.title || target.sessionKey),
        };
      }
      if (src.itemKind === "task") {
        if (!isFinishedTaskStatus(src.status)) return null;
        return {
          kind: "task_handoff",
          sourceTaskId: src.taskId || src.itemId,
          targetKey: target.sessionKey || (target.termId ? "term:" + target.termId : ""),
          targetClosed: Boolean(target.isClosed),
          targetTitle: target.title || "",
          ghostText: "写交接草稿 → " + (target.title || target.sessionKey),
        };
      }
    }

    return null;
  }

  function buildHeatBucketIndex(timeline) {
    var byTask = {};
    var bySession = {};
    if (!timeline || !Array.isArray(timeline.lanes)) {
      return { byTask: byTask, bySession: bySession };
    }
    for (var i = 0; i < timeline.lanes.length; i++) {
      var lane = timeline.lanes[i];
      if (!lane || !Array.isArray(lane.rows)) continue;
      for (var j = 0; j < lane.rows.length; j++) {
        var row = lane.rows[j];
        if (!row) continue;
        var hp = row.heatProfile;
        var buckets = hp && Array.isArray(hp.buckets) && hp.buckets.length > 0 ? hp.buckets : null;
        var stepSec = (hp && Number(hp.bucketStepSec)) || 300;
        if (!buckets && Array.isArray(row.segments)) {
          for (var s = row.segments.length - 1; s >= 0; s--) {
            var shp = row.segments[s] && row.segments[s].heatProfile;
            if (shp && Array.isArray(shp.buckets) && shp.buckets.length > 0) {
              buckets = shp.buckets;
              stepSec = Number(shp.bucketStepSec) || 300;
              break;
            }
          }
        }
        if (row.rowKind === "conversation" && row.sessionKey) {
          bySession[row.sessionKey] = {
            buckets: buckets || [],
            bucketStepSec: stepSec,
            totalDisplay: row.ownTotalDisplay || "",
            durationText: row.durationText || "",
            row: row,
          };
        } else if (row.taskId) {
          byTask[row.taskId] = {
            buckets: buckets || [],
            bucketStepSec: stepSec,
            totalDisplay: row.ownTotalDisplay || "",
            durationText: row.durationText || "",
            row: row,
          };
        }
      }
    }
    return { byTask: byTask, bySession: bySession };
  }

  // Normalize a task tree node (works for BOTH MonitorWebviewTreeNodePayload and SidebarTaskTreeNode).
  function normalizeTaskNode(raw, opts) {
    var row = raw && raw.row ? raw.row : raw || {};
    var taskId = String(row.taskId || raw.taskId || "");
    var workId = String(row.workId || raw.workId || taskId);
    var cli = normalizeCli(row.cli || row.cliLabel || raw.cli || raw.cliLabel);
    var cardId = opts.cardId || row.cardId || raw.cardId || null;
    var cardName = opts.cardName || row.cardName || raw.cardName || "";
    var parentTitle = opts.parentTitle || "";
    var title = String(row.title || raw.title || taskId);
    var rawKids = Array.isArray(raw.children) ? raw.children : [];
    var flatRawKids = [];
    for (var rk = 0; rk < rawKids.length; rk++) {
      var rch = rawKids[rk];
      if (!rch) continue;
      if (rch.kind === "finished_summary" && Array.isArray(rch.children)) {
        for (var fci = 0; fci < rch.children.length; fci++) {
          flatRawKids.push({ node: rch.children[fci], inFinishedFold: true });
        }
      } else {
        flatRawKids.push({ node: rch, inFinishedFold: Boolean(opts.inFinishedFold) });
      }
    }
    var hasKids = flatRawKids.length > 0;
    var roleRaw = String(row.role || raw.role || "").toLowerCase();
    var isCmd = roleRaw === "commander" || (hasKids && roleRaw !== "worker");
    var depth = opts.depth != null ? opts.depth : isCmd ? 1 : 2;
    var stableKey = workId || taskId || title;
    var tone = resolveBranchTone(
      cli,
      stableKey,
      typeof opts.inheritedBranch === "number" ? opts.inheritedBranch : undefined
    );
    var childInheritedBranch = isCmd ? tone.branchIndex : opts.inheritedBranch;

    var children = flatRawKids.map(function (entry) {
      return normalizeTaskNode(entry.node, {
        cardId: cardId,
        cardName: cardName,
        parentTitle: title,
        depth: depth + 1,
        inheritedBranch: childInheritedBranch,
        heatIndex: opts.heatIndex,
        inFinishedFold: entry.inFinishedFold,
      });
    });

    var status = String(row.status || raw.status || "running");
    var waitingKids = isCommanderWaiting(
      { status: status, waitingChildLabel: row.waitingChildLabel || raw.waitingChildLabel },
      children
    );
    // Rule 9: Commander waiting for children is calm "调度中", NEVER "stalled".
    var suspectedStall = waitingKids ? false : Boolean(row.suspectedStall || raw.suspectedStall);
    var heatEntry = (opts.heatIndex && opts.heatIndex.byTask && opts.heatIndex.byTask[taskId]) || null;
    var directBuckets =
      Array.isArray(row.heatBuckets) && row.heatBuckets.length > 0
        ? row.heatBuckets
        : heatEntry
        ? heatEntry.buckets
        : [];
    var isUnread = Boolean(row.isUnread || raw.isUnread);
    var deadlineAt = row.deadlineAt || raw.deadlineAt || null;
    var nowMs = typeof opts.nowMs === "number" && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
    var deadlineMs = typeof deadlineAt === "string" && deadlineAt.trim() ? Date.parse(deadlineAt) : NaN;
    var isOverdue = Boolean(
      row.isOverdue ||
        raw.isOverdue ||
        (isActiveTaskStatus(status) && Number.isFinite(deadlineMs) && nowMs > deadlineMs)
    );
    var overrunText = String(row.overrunText || raw.overrunText || "");
    if (isOverdue && !overrunText && Number.isFinite(deadlineMs) && nowMs > deadlineMs) {
      var ovSec = Math.max(1, Math.floor((nowMs - deadlineMs) / 1000));
      var ovMin = Math.floor(ovSec / 60);
      var ovHr = Math.floor(ovMin / 60);
      overrunText = ovHr > 0 ? "+" + ovHr + "h " + (ovMin % 60) + "m" : ovMin > 0 ? "+" + ovMin + "m" : "+" + ovSec + "s";
    }
    var bucketStepSec = (heatEntry && heatEntry.bucketStepSec) || 300;
    var rawCostText =
      (row.usage && row.usage.costText) ||
      (raw.usage && raw.usage.costText) ||
      row.costSummaryText ||
      raw.costSummaryText ||
      "";
    var compactCostText = formatCompactCostText(rawCostText);
    var usageNorm = row.usage || raw.usage || null;
    if (usageNorm && typeof usageNorm === "object" && usageNorm.costText) {
      usageNorm = Object.assign({}, usageNorm, {
        costText: formatCompactCostText(usageNorm.costText),
      });
    }

    var node = {
      kind: "task",
      itemKind: "task",
      toneSlot: typeof row.toneSlot === "number" ? row.toneSlot : null,
      itemId: "task:" + taskId,
      nodeKey: String(raw.nodeKey || "task:" + taskId),
      taskId: taskId,
      workId: workId,
      cardId: cardId,
      cardName: cardName,
      cli: cli,
      cliLabel: cliLabel(cli),
      model: String(row.model || raw.model || ""),
      role: isCmd ? "commander" : roleRaw || "worker",
      roleLabel: isCmd ? "Commander" : roleRaw === "reviewer" ? "Reviewer" : "Worker",
      isCommander: isCmd,
      title: title,
      shortTitle: shortenTitle(title, parentTitle),
      code: extractTaskCode(shortenTitle(title, parentTitle)) || extractTaskCode(title),
      parentTitle: parentTitle,
      status: status,
      statusLabel: waitingKids
        ? "调度中"
        : String(row.statusLabel || raw.statusLabel || ""),
      statusTone: waitingKids
        ? "info"
        : String(row.statusTone || raw.statusTone || "muted"),
      waitingChildren: waitingKids,
      waitingHeadline: isCmd ? commanderStatusHeadline({ status: status, title: title, waitingChildLabel: row.waitingChildLabel || raw.waitingChildLabel }, children) : "",
      suspectedStall: suspectedStall,
      isActive: isActiveTaskStatus(status),
      isFinished: isFinishedTaskStatus(status),
      isUnread: isUnread,
      isUserOwned: row.isUserOwned !== false && raw.isUserOwned !== false,
      inFinishedFold: Boolean(opts.inFinishedFold || raw.inFinishedFold),
      isOverdue: isOverdue,
      overrunText: overrunText,
      etaSummaryText: String(row.etaSummaryText || raw.etaSummaryText || ""),
      deadlineAt: deadlineAt,
      extensionsCount: Number(row.extensionsCount || raw.extensionsCount || 0),
      elapsedText: String(row.elapsedText || raw.elapsedText || ""),
      lastEventText: String(row.lastEventText || raw.lastEventText || ""),
      tooltip: String(row.tooltip || raw.tooltip || title),
      usage: usageNorm,
      costText: compactCostText,
      totalDisplay: (heatEntry && heatEntry.totalDisplay) || compactCostText || "",
      buckets: directBuckets,
      bucketStepSec: bucketStepSec,
      timelineRow: (heatEntry && heatEntry.row) || null,
      roundBadgeText: String(row.roundBadgeText || raw.roundBadgeText || ""),
      queuedRoundCount: Number(row.queuedRoundCount || raw.queuedRoundCount || 0),
      rounds: Array.isArray(row.rounds) ? row.rounds : Array.isArray(raw.rounds) ? raw.rounds : [],
      roundsExpanded: Boolean(raw.roundsExpanded || row.roundsExpanded),
      highlightedRoundId: raw.highlightedRoundId || row.highlightedRoundId || null,
      inboxUnackedCount: Number(row.inboxUnackedCount || raw.inboxUnackedCount || 0),
      inboxDeliveredCount: Number(row.inboxDeliveredCount || raw.inboxDeliveredCount || 0),
      inboxTotalCount: Number(row.inboxTotalCount || raw.inboxTotalCount || 0),
      inboxHoverText: String(row.inboxHoverText || raw.inboxHoverText || ""),
      canSendMessage: Boolean(row.canSendMessage || raw.canSendMessage || row.canSendUnified || raw.canSendUnified),
      canFollowUp: Boolean(row.canFollowUp || raw.canFollowUp),
      canCancel: Boolean(row.canCancel || raw.canCancel),
      canTakeOver: Boolean(row.canTakeOver || raw.canTakeOver),
      isNoteTask: Boolean(row.isNoteTask || raw.isNoteTask),
      partialPermissionDenied: Boolean(row.partialPermissionDenied || raw.partialPermissionDenied),
      permissionWarning: String(row.permissionWarning || raw.permissionWarning || ""),
      policyDeniedDeepLink: row.policyDeniedDeepLink || raw.policyDeniedDeepLink || null,
      isExpanded: raw.isExpanded !== false,
      hasChildren: children.length > 0,
      children: children,
      tone: tone,
      depth: isCmd ? 1 : 2,
      resting: false,
      timelineSegments: (heatEntry && heatEntry.row && heatEntry.row.segments) || [],
    };
    node.resting = isRestingItem(node);
    return node;
  }

  // A5: Assign distinct neighbouring tones by stable sibling order per CLI (never hash luck!).
  // Workers inherit their commander's tone index; first Claude tone is always terracotta (#a04740, idx 0).
  function applyToneToTaskSubtree(task, branchIndex) {
    if (!task) return;
    task.tone = resolveBranchTone(task.cli, task.workId || task.taskId, branchIndex);
    var kids = Array.isArray(task.children) ? task.children : [];
    for (var i = 0; i < kids.length; i++) {
      applyToneToTaskSubtree(kids[i], branchIndex);
    }
  }

  function assignSiblingTaskTones(tasks) {
    if (!Array.isArray(tasks) || tasks.length === 0) return;
    var counter = { claude: 0, codex: 0, agy: 0 };
    for (var i = 0; i < tasks.length; i++) {
      var tk = tasks[i];
      if (!tk) continue;
      var cli = normalizeCli(tk.cli);
      var idx = (typeof tk.toneSlot === "number" ? tk.toneSlot : counter[cli]) % 3;
      counter[cli] += 1;
      applyToneToTaskSubtree(tk, idx);
    }
  }

  function isClosedZeroTurnNoiseConv(conv) {
    if (!conv || !conv.isClosed) return false;
    var noTurns = conv.turnCount === 0 || conv.turnCount === null;
    if (!noTurns) return false;
    if (conv.stagedBatch || conv.receiptBatch) return false;
    if (Array.isArray(conv.activeTasks) && conv.activeTasks.length > 0) return false;
    if (
      Array.isArray(conv.finishedTasks) &&
      conv.finishedTasks.some(function (f) {
        return f && f.isUnread;
      })
    ) {
      return false;
    }
    return true;
  }

  var ALERT_PRIORITY = {
    waiting_approval: 0,
    failed: 1,
    waiting_user: 1,
    unread_reply: 2,
    unread_completed: 3,
    overdue: 4,
    suspectedStall: 5,
  };

  function classifyAlertKind(item) {
    if (!item) return null;
    if (item.kind === "conversation") {
      if (item.status === "waiting_for_approval" || item.approvalPending) {
        return "waiting_approval";
      }
      if (item.isUnread) {
        return "unread_reply";
      }
      return null;
    }
    var st = String(item.status || "");
    if (st === "waiting_approval") return "waiting_approval";
    if (st === "waiting_user") return "waiting_user";
    if (st === "failed") return "failed";
    if (item.isFinished && item.isUnread && item.isUserOwned !== false) {
      return "unread_completed";
    }
    if (item.isOverdue && isActiveTaskStatus(st)) return "overdue";
    if (item.suspectedStall && !item.waitingChildren && st === "running") {
      return "suspectedStall";
    }
    return null;
  }

  function compareAlertPriority(a, b) {
    var pa = a && Object.prototype.hasOwnProperty.call(ALERT_PRIORITY, a.kind)
      ? ALERT_PRIORITY[a.kind]
      : 99;
    var pb = b && Object.prototype.hasOwnProperty.call(ALERT_PRIORITY, b.kind)
      ? ALERT_PRIORITY[b.kind]
      : 99;
    if (pa !== pb) return pa - pb;
    return Number((b && b.timestampMs) || 0) - Number((a && a.timestampMs) || 0);
  }

  function collectMonitorAlerts(model) {
    if (!model) return [];
    var alerts = [];
    var seen = {};
    var kindLabel = {
      waiting_approval: "待审批",
      waiting_user: "待处理",
      failed: "失败",
      unread_reply: "未读回复",
      unread_completed: "未读完成",
      overdue: "超时",
      suspectedStall: "疑似停滞",
    };
    function pushItem(item, cardName) {
      if (!item || !item.itemId || seen[item.itemId]) return;
      var k = classifyAlertKind(item);
      if (!k) return;
      seen[item.itemId] = true;
      var ts = 0;
      if (item.lastEventIso) {
        var parsed = Date.parse(item.lastEventIso);
        if (Number.isFinite(parsed)) ts = parsed;
      }
      alerts.push({
        kind: k,
        priority: ALERT_PRIORITY[k],
        label: kindLabel[k] || k,
        itemId: item.itemId,
        cardName: cardName || item.cardName || "",
        title: item.shortTitle || item.title || item.taskId || item.itemId,
        timestampMs: ts,
      });
    }
    var attnRows = Array.isArray(model.attentionRows) ? model.attentionRows : [];
    for (var ai = 0; ai < attnRows.length; ai++) {
      pushItem(attnRows[ai], attnRows[ai].cardName);
    }
    function walkTask(t, cardName) {
      if (!t) return;
      if (!t.isFinished || t.isUnread || t.status === "failed") {
        pushItem(t, cardName);
      }
      var kids = Array.isArray(t.children) ? t.children : [];
      for (var ki = 0; ki < kids.length; ki++) walkTask(kids[ki], cardName);
    }
    var cards = Array.isArray(model.cards) ? model.cards : [];
    for (var ci = 0; ci < cards.length; ci++) {
      var c = cards[ci];
      var convs = Array.isArray(c.allConvs) ? c.allConvs : [];
      for (var cvi = 0; cvi < convs.length; cvi++) {
        if (
          convs[cvi].status === "waiting_for_approval" ||
          convs[cvi].approvalPending ||
          convs[cvi].isUnread
        ) {
          pushItem(convs[cvi], c.cardName);
        }
      }
      var cmds = Array.isArray(c.commanders) ? c.commanders : [];
      for (var cmi = 0; cmi < cmds.length; cmi++) walkTask(cmds[cmi], c.cardName);
      var dirs = Array.isArray(c.directWorkers) ? c.directWorkers : [];
      for (var dwi = 0; dwi < dirs.length; dwi++) walkTask(dirs[dwi], c.cardName);
    }
    alerts.sort(compareAlertPriority);
    return alerts;
  }

  function normalizeMonitorPayload(payload) {
    var p = payload || {};
    var nowMs = typeof p.nowMs === "number" && Number.isFinite(p.nowMs) ? p.nowMs : Date.now();
    var heatIndex = buildHeatBucketIndex(p.timeline);
    var rawGroups = Array.isArray(p.cardGroups) ? p.cardGroups : [];
    var turns24hByCard = p.turns24hByCard || {};
    var cardOrderById = p.cardOrderById || {};
    var sessionMeta = p.sessionMetaByKey || {};
    var stagedByTarget = p.stagedByTarget || {};
    var receiptsByTarget = p.receiptsByTarget || {};
    var roundtables = (Array.isArray(p.roundtables) ? p.roundtables : []).map(function (rt) {
      return Object.assign({}, rt, {
        costSummaryText: formatCompactCostText(rt.costSummaryText),
      });
    });

    var allExtraFinished = [];

    var cards = rawGroups.map(function (g, gIdx) {
      var cardId = g.cardId || null;
      var isCardless = !cardId;
      var cardName = String(g.cardName || "未归属");
      var convs = [];
      var directTasks = [];
      var finishedTasks = [];

      var nodes = Array.isArray(g.nodes) ? g.nodes : [];
      for (var i = 0; i < nodes.length; i++) {
        var n = nodes[i];
        if (!n) continue;
        if (n.kind === "conversation") {
          var sKey = String(n.sessionKey || "");
          var sMeta = sessionMeta[sKey] || {};
          var cli = normalizeCli(n.cli || n.cliLabel);
          var tone = resolveBranchTone(cli, sKey || n.title || cardId || ("c" + i), 0);
          var activeKids = [];
          var finKids = [];
          var rawChildren = Array.isArray(n.children) ? n.children : [];
          for (var j = 0; j < rawChildren.length; j++) {
            var ch = rawChildren[j];
            if (!ch) continue;
            if (ch.kind === "finished_summary") {
              var fch = Array.isArray(ch.children) ? ch.children : [];
              for (var f = 0; f < fch.length; f++) {
                finKids.push(
                  normalizeTaskNode(fch[f], {
                    cardId: cardId,
                    cardName: cardName,
                    parentTitle: n.title || "",
                    heatIndex: heatIndex,
                    inFinishedFold: true,
                    nowMs: nowMs,
                  })
                );
              }
            } else {
              activeKids.push(
                normalizeTaskNode(ch, {
                  cardId: cardId,
                  cardName: cardName,
                  parentTitle: n.title || "",
                  heatIndex: heatIndex,
                  nowMs: nowMs,
                })
              );
            }
          }
          var hSess = heatIndex.bySession[sKey] || null;
          var sessBuckets =
            (hSess && Array.isArray(hSess.buckets) && hSess.buckets.length > 0
              ? hSess.buckets
              : Array.isArray(sMeta.buckets)
              ? sMeta.buckets
              : []);
          var sessStepSec =
            (hSess && hSess.bucketStepSec) ||
            (typeof sMeta.bucketStepSec === "number" ? sMeta.bucketStepSec : 300);
          var isRunning = n.status === "running" || n.status === "working" || n.status === "waiting_for_approval";
          var convObj = {
            kind: "conversation",
            itemKind: "conversation",
            itemId: "conv:" + sKey,
            nodeKey: String(n.nodeKey || "session:" + sKey),
            sessionKey: sKey,
            cardId: cardId,
            cardName: cardName,
            cli: cli,
            cliLabel: cliLabel(cli),
            title: String(n.title || sKey),
            isMainConv: !isCardless && convs.length === 0,
            status: String(n.status || "idle"),
            statusLabel: String(n.statusLabel || (n.isClosed ? "已关闭" : isRunning ? "运行中" : "空闲")),
            statusTone: String(n.statusTone || "muted"),
            isClosed: Boolean(n.isClosed),
            isRunning: isRunning,
            isUnread: Boolean(n.isUnread || n.hasMainUnseenReply),
            elapsedText: String(n.elapsedText || ""),
            lastEventText: String(n.lastEventText || ""),
            turnCount:
              typeof sMeta.turnCount === "number" && Number.isFinite(sMeta.turnCount)
                ? sMeta.turnCount
                : null,
            latestPromptPreview: String(sMeta.latestPromptPreview || ""),
            note: String(sMeta.note || ""),
            totalDisplay: (hSess && hSess.totalDisplay) || "",
            buckets: sessBuckets,
            bucketStepSec: sessStepSec,
            tooltip: String(n.tooltip || n.title || sKey),
            activeTasks: activeKids,
            finishedTasks: finKids,
            stagedBatch: stagedByTarget[sKey] || null,
            receiptBatch: receiptsByTarget[sKey] || null,
            tone: tone,
            depth: 0,
            resting: false,
            mainIdle: false,
          };
          // A9: Hide closed 0-turn noise conversations
          if (isClosedZeroTurnNoiseConv(convObj)) {
            if (finKids.length > 0) allExtraFinished = allExtraFinished.concat(finKids);
            continue;
          }
          convObj.isMainConv = !isCardless && convs.length === 0;
          convObj.resting = isRestingItem(convObj);
          convObj.mainIdle = isMainIdle(convObj);
          convs.push(convObj);
        } else if (n.kind === "finished_summary") {
          var dfc = Array.isArray(n.children) ? n.children : [];
          for (var d = 0; d < dfc.length; d++) {
            finishedTasks.push(
              normalizeTaskNode(dfc[d], {
                cardId: cardId,
                cardName: cardName,
                parentTitle: "",
                heatIndex: heatIndex,
                inFinishedFold: true,
                nowMs: nowMs,
              })
            );
          }
        } else if (n.kind === "task") {
          directTasks.push(
            normalizeTaskNode(n, {
              cardId: cardId,
              cardName: cardName,
              parentTitle: "",
              heatIndex: heatIndex,
              nowMs: nowMs,
            })
          );
        }
      }

      // Separate Commanders vs direct Workers under this card.
      var commanders = [];
      var directWorkers = [];
      var allFinished = finishedTasks.slice();

      function classifyTasks(list) {
        for (var tIdx = 0; tIdx < list.length; tIdx++) {
          var tk = list[tIdx];
          if (tk.isCommander) {
            commanders.push(tk);
          } else {
            directWorkers.push(tk);
          }
        }
      }
      for (var cIdx = 0; cIdx < convs.length; cIdx++) {
        classifyTasks(convs[cIdx].activeTasks);
        allFinished = allFinished.concat(convs[cIdx].finishedTasks);
      }
      classifyTasks(directTasks);

      // Surface unread finished tasks (e.g. unread completed/failed tasks) on the active board,
      // while finished & read tasks stay strictly in finishedTasks (Rule 5).
      var seenCmdIds = {};
      var seenDirIds = {};
      for (var sc = 0; sc < commanders.length; sc++) seenCmdIds[commanders[sc].taskId] = true;
      for (var sd = 0; sd < directWorkers.length; sd++) seenDirIds[directWorkers[sd].taskId] = true;
      for (var fi = 0; fi < allFinished.length; fi++) {
        var ft = allFinished[fi];
        if (!ft || !ft.isUnread) continue;
        if (ft.isCommander) {
          if (!seenCmdIds[ft.taskId]) {
            commanders.push(ft);
            seenCmdIds[ft.taskId] = true;
          }
        } else if (!seenDirIds[ft.taskId]) {
          directWorkers.push(ft);
          seenDirIds[ft.taskId] = true;
        }
      }

      // Collect finished children under commanders into allFinished as well so "已完成" is complete.
      function collectFinChildren(tList) {
        for (var ti = 0; ti < tList.length; ti++) {
          var tItem = tList[ti];
          var kids = tItem.children || [];
          for (var ki = 0; ki < kids.length; ki++) {
            if (kids[ki].isFinished) {
              allFinished.push(kids[ki]);
            }
            collectFinChildren([kids[ki]]);
          }
        }
      }
      collectFinChildren(commanders);

      var cardRts = roundtables.filter(function (rt) {
        return cardId ? rt.cardId === cardId : !rt.cardId;
      });

      var rawT24 = cardId && Object.prototype.hasOwnProperty.call(turns24hByCard, cardId)
        ? turns24hByCard[cardId]
        : null;
      var orderNum =
        cardId && typeof cardOrderById[cardId] === "number"
          ? cardOrderById[cardId]
          : gIdx;

      return {
        groupKey: String(g.groupKey || cardId || "__unattached__"),
        cardId: cardId,
        isCardless: isCardless,
        cardName: cardName,
        order: orderNum,
        turns24h: typeof rawT24 === "number" && Number.isFinite(rawT24) ? rawT24 : null,
        weight: 0.4,
        runningCount: Number(g.runningCount || 0),
        queuedCount: Number(g.queuedCount || 0),
        attentionCount: Number(g.attentionCount || 0),
        finishedCount: Number(g.finishedCount || allFinished.length),
        totalCount: Number(g.totalCount || 0),
        // A9: Cardless groups NEVER get a hero; all their convs render as compact peers.
        mainConv: !isCardless && convs.length > 0 ? convs[0] : null,
        peerConvs: isCardless ? convs : convs.slice(1),
        allConvs: convs,
        commanders: commanders,
        directWorkers: directWorkers,
        finishedTasks: allFinished,
        roundtables: cardRts,
      };
    });

    // Merge cardsSnapshot so task-less cards & peer conversations also appear on Monitor
    var cardsSnap = Array.isArray(p.cardsSnapshot) ? p.cardsSnapshot : [];
    function buildConvFromSnap(cs, cardId, cardName, isMain) {
      var sKey = String(cs.sessionKey || "");
      var sMeta = sessionMeta[sKey] || {};
      var cli = normalizeCli(cs.cli);
      var tone = resolveBranchTone(cli, sKey || cs.title || cardId || "c", 0);
      var hSess = heatIndex.bySession[sKey] || null;
      var sessBuckets =
        (hSess && Array.isArray(hSess.buckets) && hSess.buckets.length > 0
          ? hSess.buckets
          : Array.isArray(sMeta.buckets)
          ? sMeta.buckets
          : []);
      var sessStepSec =
        (hSess && hSess.bucketStepSec) ||
        (typeof sMeta.bucketStepSec === "number" ? sMeta.bucketStepSec : 300);
      var isClosed = Boolean(cs.isClosed || cs.status === "closed");
      var isRunning = !isClosed && (cs.status === "running" || cs.status === "working" || cs.status === "waiting_for_approval");
      var obj = {
        kind: "conversation",
        itemKind: "conversation",
        itemId: "conv:" + sKey,
        nodeKey: "session:" + sKey,
        sessionKey: sKey,
        cardId: cardId,
        cardName: cardName,
        cli: cli,
        cliLabel: cliLabel(cli),
        title: String(cs.title || sKey),
        isMainConv: isMain,
        status: isClosed ? "closed" : String(cs.status || "idle"),
        statusLabel: isClosed ? "已关闭" : isRunning ? "运行中" : "空闲",
        statusTone: isRunning ? "info" : "muted",
        isClosed: isClosed,
        isRunning: isRunning,
        isUnread: Boolean(cs.isUnread),
        elapsedText: "",
        lastEventText: "",
        turnCount:
          typeof cs.turnCount === "number" && Number.isFinite(cs.turnCount)
            ? cs.turnCount
            : typeof sMeta.turnCount === "number"
            ? sMeta.turnCount
            : null,
        latestPromptPreview: String(cs.latestPromptPreview || sMeta.latestPromptPreview || ""),
        note: String(cs.note || sMeta.note || ""),
        totalDisplay: (hSess && hSess.totalDisplay) || "",
        buckets: sessBuckets,
        bucketStepSec: sessStepSec,
        tooltip: String(cs.title || sKey),
        activeTasks: [],
        finishedTasks: [],
        stagedBatch: stagedByTarget[sKey] || null,
        receiptBatch: receiptsByTarget[sKey] || null,
        tone: tone,
        depth: 0,
        resting: false,
        mainIdle: false,
      };
      obj.resting = isRestingItem(obj);
      obj.mainIdle = isMainIdle(obj);
      return obj;
    }

    var cardsById = {};
    for (var bi = 0; bi < cards.length; bi++) {
      if (cards[bi].cardId) cardsById[cards[bi].cardId] = cards[bi];
    }
    for (var si = 0; si < cardsSnap.length; si++) {
      var snapCard = cardsSnap[si];
      if (!snapCard || !snapCard.cardId) continue;
      var snapConvs = Array.isArray(snapCard.conversations) ? snapCard.conversations : [];
      var existingCard = cardsById[snapCard.cardId];
      if (existingCard) {
        var presentKeys = {};
        for (var pk = 0; pk < existingCard.allConvs.length; pk++) {
          presentKeys[existingCard.allConvs[pk].sessionKey] = true;
        }
        for (var sck = 0; sck < snapConvs.length; sck++) {
          var scObj = snapConvs[sck];
          if (!scObj || !scObj.sessionKey || presentKeys[scObj.sessionKey]) continue;
          var built = buildConvFromSnap(
            scObj,
            snapCard.cardId,
            existingCard.cardName,
            existingCard.allConvs.length === 0
          );
          if (isClosedZeroTurnNoiseConv(built)) continue;
          built.isMainConv = existingCard.allConvs.length === 0;
          built.resting = isRestingItem(built);
          built.mainIdle = isMainIdle(built);
          existingCard.allConvs.push(built);
          presentKeys[scObj.sessionKey] = true;
        }
        existingCard.mainConv = existingCard.allConvs.length > 0 ? existingCard.allConvs[0] : null;
        existingCard.peerConvs = existingCard.allConvs.slice(1);
      } else {
        var newConvs = [];
        for (var nci = 0; nci < snapConvs.length; nci++) {
          var nc = buildConvFromSnap(snapConvs[nci], snapCard.cardId, snapCard.cardName, newConvs.length === 0);
          if (isClosedZeroTurnNoiseConv(nc)) continue;
          nc.isMainConv = newConvs.length === 0;
          nc.resting = isRestingItem(nc);
          nc.mainIdle = isMainIdle(nc);
          newConvs.push(nc);
        }
        var rawT24s = Object.prototype.hasOwnProperty.call(turns24hByCard, snapCard.cardId)
          ? turns24hByCard[snapCard.cardId]
          : null;
        var cardRtsNew = roundtables.filter(function (rt) {
          return rt.cardId === snapCard.cardId;
        });
        var created = {
          groupKey: "card:" + snapCard.cardId,
          cardId: snapCard.cardId,
          isCardless: false,
          cardName: String(snapCard.cardName || snapCard.cardId),
          order: typeof snapCard.order === "number" ? snapCard.order : cards.length,
          turns24h: typeof rawT24s === "number" && Number.isFinite(rawT24s) ? rawT24s : null,
          weight: 0.4,
          runningCount: 0,
          queuedCount: 0,
          attentionCount: 0,
          finishedCount: 0,
          totalCount: 0,
          mainConv: newConvs.length > 0 ? newConvs[0] : null,
          peerConvs: newConvs.slice(1),
          allConvs: newConvs,
          commanders: [],
          directWorkers: [],
          finishedTasks: [],
          roundtables: cardRtsNew,
        };
        cards.push(created);
        cardsById[snapCard.cardId] = created;
      }
    }

    // A9: Drop completely empty cardless groups (after filtering out closed 0-turn noise),
    // keeping their finished tasks indexed for lookup.
    var keptCards = [];
    for (var kc = 0; kc < cards.length; kc++) {
      var cand = cards[kc];
      if (cand.isCardless) {
        var activeDir = filterMonitorActiveWorkers(cand.directWorkers);
        var hasContent =
          cand.peerConvs.length > 0 ||
          cand.commanders.length > 0 ||
          activeDir.length > 0 ||
          cand.roundtables.length > 0;
        if (!hasContent) {
          if (cand.finishedTasks.length > 0) {
            allExtraFinished = allExtraFinished.concat(cand.finishedTasks);
          }
          continue;
        }
      }
      keptCards.push(cand);
    }

    // Apply Rule 3 + A1: Monitor card order by 24h main-conversation turn weight (ties keep user order).
    var orderedCards = sortMonitorCards(keptCards);

    // A5: Assign distinct neighbouring tones by stable display/sibling order per CLI!
    // First Claude hero is always terracotta (#a04740, index 0).
    var heroCliIdx = { claude: 0, codex: 0, agy: 0 };
    // Assigned in the user's card order (as in the sidebar), so a tone survives weight changes and matches across views.
    var toneCards = orderedCards.slice().sort(function (a, b) {
      return (typeof a.order === "number" ? a.order : 1e6) - (typeof b.order === "number" ? b.order : 1e6);
    });
    for (var oci = 0; oci < toneCards.length; oci++) {
      var oCard = toneCards[oci];
      var mainToneIdxByCli = { claude: 0, codex: 0, agy: 0 };
      if (oCard.mainConv) {
        var hCli = normalizeCli(oCard.mainConv.cli);
        var hIdx = heroCliIdx[hCli] % 3;
        heroCliIdx[hCli] += 1;
        oCard.mainConv.tone = resolveBranchTone(hCli, oCard.mainConv.sessionKey, hIdx);
        mainToneIdxByCli[hCli] = (hIdx + 1) % 3;
      }
      // Peer convs get distinct sibling tones per CLI (offset from hero if same CLI)
      var peerCliIdx = {
        claude: mainToneIdxByCli.claude,
        codex: mainToneIdxByCli.codex,
        agy: mainToneIdxByCli.agy,
      };
      for (var pci = 0; pci < oCard.peerConvs.length; pci++) {
        var pc = oCard.peerConvs[pci];
        var pCli = normalizeCli(pc.cli);
        var pIdx = peerCliIdx[pCli] % 3;
        peerCliIdx[pCli] += 1;
        pc.tone = resolveBranchTone(pCli, pc.sessionKey, pIdx);
      }
      // Sibling commanders get distinct tones per CLI; workers inherit their commander's tone!
      assignSiblingTaskTones(oCard.commanders);
      assignSiblingTaskTones(oCard.directWorkers);
    }

    var attentionRows = Array.isArray(p.attentionRows)
      ? p.attentionRows.map(function (r) {
          return normalizeTaskNode(r, {
            cardId: r.cardId || null,
            cardName: r.cardName || "",
            heatIndex: heatIndex,
            nowMs: nowMs,
          });
        })
      : [];

    var itemIndex = {};
    function indexTask(t) {
      if (!t) return;
      itemIndex[t.itemId] = t;
      for (var i = 0; i < t.children.length; i++) indexTask(t.children[i]);
    }
    for (var ci = 0; ci < orderedCards.length; ci++) {
      var cd = orderedCards[ci];
      for (var k = 0; k < cd.allConvs.length; k++) itemIndex[cd.allConvs[k].itemId] = cd.allConvs[k];
      for (var cm = 0; cm < cd.commanders.length; cm++) indexTask(cd.commanders[cm]);
      for (var dw = 0; dw < cd.directWorkers.length; dw++) indexTask(cd.directWorkers[dw]);
      for (var fn = 0; fn < cd.finishedTasks.length; fn++) indexTask(cd.finishedTasks[fn]);
    }
    for (var ef = 0; ef < allExtraFinished.length; ef++) {
      indexTask(allExtraFinished[ef]);
    }

    var bdConvKeys = {};
    var bdTaskIds = {};
    var runningBreakdown = {
      conversations: 0,
      commanders: 0,
      workers: 0,
      roundtables: 0,
      overdue: 0,
    };
    function countTaskBreakdown(t) {
      if (!t || !t.taskId || bdTaskIds[t.taskId]) return;
      bdTaskIds[t.taskId] = true;
      if (t.status === "running") {
        if (t.isCommander) runningBreakdown.commanders += 1;
        else runningBreakdown.workers += 1;
      }
      if (t.isActive && t.isOverdue) {
        runningBreakdown.overdue += 1;
      }
      var kids = Array.isArray(t.children) ? t.children : [];
      for (var k = 0; k < kids.length; k++) countTaskBreakdown(kids[k]);
    }
    for (var bi = 0; bi < orderedCards.length; bi++) {
      var bCard = orderedCards[bi];
      for (var bci = 0; bci < bCard.allConvs.length; bci++) {
        var bcv = bCard.allConvs[bci];
        var bKey = bcv.sessionKey || bcv.itemId;
        if (bKey && !bdConvKeys[bKey]) {
          bdConvKeys[bKey] = true;
          if (bcv.isRunning) runningBreakdown.conversations += 1;
        }
      }
      for (var bcm = 0; bcm < bCard.commanders.length; bcm++) {
        countTaskBreakdown(bCard.commanders[bcm]);
      }
      for (var bdw = 0; bdw < bCard.directWorkers.length; bdw++) {
        countTaskBreakdown(bCard.directWorkers[bdw]);
      }
    }
    for (var bri = 0; bri < roundtables.length; bri++) {
      if (!roundtables[bri].isTerminal) runningBreakdown.roundtables += 1;
    }

    return {
      surface: "monitor",
      version: Number(p.version || 0),
      nowMs: nowMs,
      paused: Boolean(p.paused),
      totalTaskCount: Number(p.totalTaskCount || 0),
      attentionCount: Number(p.attentionCount || 0),
      attentionRows: attentionRows,
      runningCount: Number(p.runningCount || 0),
      queuedCount: Number(p.queuedCount || 0),
      runningBreakdown: runningBreakdown,
      finishedCount: Number(p.finishedCount || 0),
      finishedFailedCount: Number(p.finishedFailedCount || 0),
      finishedUnreadCount: Number(p.finishedUnreadCount || 0),
      finishedExpanded: Boolean(p.finishedExpanded),
      compact: Boolean(p.compact),
      locateTaskId: p.locateTaskId || null,
      timelineWindowHours: p.timelineWindowHours || 6,
      timelineStyle: p.timelineStyle || "color",
      timelineUnit: p.timelineUnit || "wpm",
      timeline: p.timeline || null,
      quota: p.quota || null,
      roundtables: roundtables,
      roundtablesCollapsed: Boolean(p.roundtablesCollapsed),
      roundtablesSummaryText: String(p.roundtablesSummaryText || ""),
      roundtableUi: p.roundtableUi || { expandedIds: [], tabs: {}, selectedParticipants: {} },
      cards: orderedCards,
      itemIndex: itemIndex,
      roster: Array.isArray(p.roster) ? p.roster : [],
      supportsDelegation: p.supportsDelegation !== false,
      recentHandoffs: Array.isArray(p.recentHandoffs) ? p.recentHandoffs : [],
      stagedByTarget: stagedByTarget,
      receiptsByTarget: receiptsByTarget,
    };
  }

  function normalizeSidebarConvNode(conv, cardId, cardName, isMain, heatIndex, stagedByTarget, receiptsByTarget) {
    var row = conv.memberRow || {};
    var sKey = conv.sessionKey || null;
    var termId = row.termId || null;
    var itemId = sKey ? "conv:" + sKey : "term:" + String(termId || row.memberKey || "");
    var cli = normalizeCli(row.cli);
    var tone = resolveBranchTone(cli, sKey || termId || row.label || cardId);
    var activeTasks = (Array.isArray(conv.activeTaskTree) ? conv.activeTaskTree : []).map(function (t) {
      return normalizeTaskNode(t, {
        cardId: cardId,
        cardName: cardName,
        parentTitle: row.label || "",
        heatIndex: heatIndex,
      });
    });
    var finishedTasks = (Array.isArray(conv.finishedTaskTree) ? conv.finishedTaskTree : []).map(function (t) {
      return normalizeTaskNode(t, {
        cardId: cardId,
        cardName: cardName,
        parentTitle: row.label || "",
        heatIndex: heatIndex,
        inFinishedFold: true,
      });
    });
    var isRunning =
      row.statusKind === "running" || row.statusKind === "waiting_for_approval";
    var isClosed = row.statusKind === "closed";
    var hSess = sKey && heatIndex.bySession ? heatIndex.bySession[sKey] : null;
    var targetKey = sKey || (termId ? "term:" + termId : "");

    var obj = {
      kind: "conversation",
      itemKind: "conversation",
      itemId: itemId,
      nodeKey: String(conv.nodeKey || itemId),
      memberKey: String(row.memberKey || itemId),
      rowType: row.rowType || "session",
      sessionKey: sKey,
      termId: termId,
      cardId: cardId,
      cardName: cardName,
      cli: cli,
      cliLabel: cliLabel(cli),
      title: String(row.label || sKey || termId || ""),
      note: String(row.note || ""),
      turnCount:
        typeof row.turnCount === "number" && Number.isFinite(row.turnCount)
          ? row.turnCount
          : null,
      turnCountText: String(row.turnCountText || ""),
      status: String(row.statusKind || "idle"),
      statusLabel: String(row.statusText || ""),
      statusDetail: String(row.statusDetail || ""),
      statusTone: String(row.statusTone || "muted"),
      isMainConv: isMain,
      isClosed: isClosed,
      isRunning: isRunning,
      isUnread: Boolean(row.showBlueDot),
      isSelected: Boolean(row.isSelected),
      isPendingReopen: Boolean(row.isPendingReopen),
      canSend: Boolean(row.canSend),
      canReopen: Boolean(row.canReopen),
      canLocate: Boolean(row.canLocate),
      canOpenTerminal: Boolean(row.canOpenTerminal),
      quickSend: row.quickSend || null,
      reopenNotices: Array.isArray(row.reopenNotices) ? row.reopenNotices : [],
      latestPromptPreview: String(row.latestPromptPreview || ""),
      latestPromptFull: String(row.latestPromptFull || ""),
      promptAgeText: String(row.promptAgeText || ""),
      distinctShortId: row.distinctShortId || null,
      tooltip: String(row.hoverTooltip || row.label || ""),
      isExpanded: conv.isExpanded !== false,
      activeTasks: activeTasks,
      finishedTasks: finishedTasks,
      finishedCount: Number(conv.finishedCount || finishedTasks.length),
      finishedFailedCount: Number(conv.finishedFailedCount || 0),
      finishedUnreadCount: Number(conv.finishedUnreadCount || 0),
      finishedNodeKey: String(conv.finishedNodeKey || ""),
      finishedExpanded: Boolean(conv.finishedExpanded),
      finishedShowBubbledUnread: Boolean(conv.finishedShowBubbledUnread),
      buckets: (hSess && hSess.buckets) || [],
      bucketStepSec: (hSess && hSess.bucketStepSec) || 300,
      stagedBatch: (targetKey && stagedByTarget[targetKey]) || null,
      receiptBatch: (targetKey && receiptsByTarget[targetKey]) || null,
      tone: tone,
      depth: 0,
      resting: false,
      mainIdle: false,
    };
    obj.resting = isRestingItem(obj);
    obj.mainIdle = isMainIdle(obj);
    return obj;
  }

  function normalizeSidebarPayload(payload) {
    var p = payload || {};
    var vm = p.viewModel || {};
    var heatIndex = { byTask: {}, bySession: {} };
    var stagedByTarget = {};
    var receiptsByTarget = {};
    var rawCards = Array.isArray(vm.cards) ? vm.cards : [];
    for (var bci = 0; bci < rawCards.length; bci++) {
      var pbs = Array.isArray(rawCards[bci].pendingBatches) ? rawCards[bci].pendingBatches : [];
      for (var pbi = 0; pbi < pbs.length; pbi++) {
        var b = pbs[pbi];
        if (!b || !b.targetKey) continue;
        if (b.status === "staged") {
          stagedByTarget[b.targetKey] = b;
        } else {
          receiptsByTarget[b.targetKey] = b;
        }
      }
    }

    var allRoundtables = (Array.isArray(p.roundtables) ? p.roundtables : []).map(function (rt) {
      return Object.assign({}, rt, {
        costSummaryText: formatCompactCostText(rt.costSummaryText),
      });
    });
    var itemIndex = {};
    function indexTask(t) {
      if (!t) return;
      itemIndex[t.itemId] = t;
      for (var i = 0; i < t.children.length; i++) indexTask(t.children[i]);
    }

    function promoteUnreadFinished(activeList, finList) {
      var act = activeList.slice();
      var fin = [];
      for (var i = 0; i < finList.length; i++) {
        var ft = finList[i];
        if (ft && ft.isUnread) {
          act.push(ft);
        } else {
          fin.push(ft);
        }
      }
      return { active: act, finished: fin };
    }

    // Rule 3: Sidebar order NEVER changes by itself (strictly preserves vm.cards order).
    // A5: Assign distinct neighbouring tones by stable sibling order per CLI.
    var sbHeroCliIdx = { claude: 0, codex: 0, agy: 0 };
    var cards = rawCards.map(function (c) {
      var cardPeerCliIdx = { claude: 0, codex: 0, agy: 0 };
      var convs = (Array.isArray(c.conversationNodes) ? c.conversationNodes : []).map(function (cn, idx) {
        var obj = normalizeSidebarConvNode(
          cn,
          c.cardId,
          c.name,
          idx === 0,
          heatIndex,
          stagedByTarget,
          receiptsByTarget
        );
        var splitConv = promoteUnreadFinished(obj.activeTasks, obj.finishedTasks);
        obj.activeTasks = splitConv.active;
        obj.finishedTasks = splitConv.finished;
        // Preserve host-reported finishedCount when finished tree was lazily deferred while collapsed!
        obj.finishedCount = Math.max(
          splitConv.finished.length,
          Number(cn.finishedCount || 0) - (obj.activeTasks.length - (Array.isArray(cn.activeTaskTree) ? cn.activeTaskTree.length : 0))
        );
        var cCli = normalizeCli(obj.cli);
        if (idx === 0) {
          var hIdx = sbHeroCliIdx[cCli] % 3;
          sbHeroCliIdx[cCli] += 1;
          obj.tone = resolveBranchTone(cCli, obj.itemId, hIdx);
          cardPeerCliIdx[cCli] = (hIdx + 1) % 3;
        } else {
          var pIdx = cardPeerCliIdx[cCli] % 3;
          cardPeerCliIdx[cCli] += 1;
          obj.tone = resolveBranchTone(cCli, obj.itemId, pIdx);
        }
        assignSiblingTaskTones(obj.activeTasks);
        itemIndex[obj.itemId] = obj;
        for (var a = 0; a < obj.activeTasks.length; a++) indexTask(obj.activeTasks[a]);
        for (var f = 0; f < obj.finishedTasks.length; f++) indexTask(obj.finishedTasks[f]);
        return obj;
      });
      var rawDirectActive = (Array.isArray(c.cardDirectActiveTree) ? c.cardDirectActiveTree : []).map(function (t) {
        var nt = normalizeTaskNode(t, { cardId: c.cardId, cardName: c.name, parentTitle: "", heatIndex: heatIndex });
        indexTask(nt);
        return nt;
      });
      var rawDirectFinished = (Array.isArray(c.cardDirectFinishedTree) ? c.cardDirectFinishedTree : []).map(function (t) {
        var nt = normalizeTaskNode(t, { cardId: c.cardId, cardName: c.name, parentTitle: "", heatIndex: heatIndex, inFinishedFold: true });
        indexTask(nt);
        return nt;
      });
      var splitDir = promoteUnreadFinished(rawDirectActive, rawDirectFinished);
      var directActive = splitDir.active;
      var directFinished = splitDir.finished;
      assignSiblingTaskTones(directActive);
      var cardRts = allRoundtables.filter(function (rt) {
        return rt.cardId === c.cardId;
      });
      return {
        cardId: c.cardId,
        cardName: c.name,
        note: String(c.note || ""),
        order: Number(c.order || 0),
        collapsed: Boolean(c.collapsed),
        collapsedSummary: String(c.collapsedSummary || ""),
        hasUnreadTasks: Boolean(c.hasUnreadTasks),
        unreadTaskCount: Number(c.unreadTaskCount || 0),
        defaultCwd: String(c.defaultCwd || ""),
        conversations: convs,
        cardDirectActive: directActive,
        cardDirectFinished: directFinished,
        cardDirectFinishedCount: Math.max(directFinished.length, Number(c.cardDirectFinishedCount || 0)),
        cardDirectFinishedFailedCount: Number(c.cardDirectFinishedFailedCount || 0),
        cardDirectFinishedNodeKey: String(c.cardDirectFinishedNodeKey || ""),
        cardDirectFinishedExpanded: Boolean(c.cardDirectFinishedExpanded),
        cardDirectFinishedShowBubbledUnread: Boolean(c.cardDirectFinishedShowBubbledUnread),
        pendingBatches: Array.isArray(c.pendingBatches) ? c.pendingBatches : [],
        recentHandoffs: Array.isArray(c.recentHandoffs) ? c.recentHandoffs : [],
        roundtables: cardRts,
      };
    });

    var ungroupedConvs = (Array.isArray(vm.ungroupedConversations) ? vm.ungroupedConversations : []).map(function (cn) {
      var obj = normalizeSidebarConvNode(cn, "", "未归属", false, heatIndex, stagedByTarget, receiptsByTarget);
      itemIndex[obj.itemId] = obj;
      for (var a = 0; a < obj.activeTasks.length; a++) indexTask(obj.activeTasks[a]);
      for (var f = 0; f < obj.finishedTasks.length; f++) indexTask(obj.finishedTasks[f]);
      return obj;
    });
    var ungroupedDirectActive = (Array.isArray(vm.ungroupedDirectActiveTree) ? vm.ungroupedDirectActiveTree : []).map(function (t) {
      var nt = normalizeTaskNode(t, { cardId: "", cardName: "未归属", parentTitle: "", heatIndex: heatIndex });
      indexTask(nt);
      return nt;
    });
    var ungroupedDirectFinished = (Array.isArray(vm.ungroupedDirectFinishedTree) ? vm.ungroupedDirectFinishedTree : []).map(function (t) {
      var nt = normalizeTaskNode(t, { cardId: "", cardName: "未归属", parentTitle: "", heatIndex: heatIndex, inFinishedFold: true });
      indexTask(nt);
      return nt;
    });
    var ownerUnverifiedActive = (Array.isArray(vm.ownerUnverifiedActiveTree) ? vm.ownerUnverifiedActiveTree : []).map(function (t) {
      var nt = normalizeTaskNode(t, { cardId: "", cardName: "归属待核对", parentTitle: "", heatIndex: heatIndex });
      indexTask(nt);
      return nt;
    });
    var ownerUnverifiedFinished = (Array.isArray(vm.ownerUnverifiedFinishedTree) ? vm.ownerUnverifiedFinishedTree : []).map(function (t) {
      var nt = normalizeTaskNode(t, { cardId: "", cardName: "归属待核对", parentTitle: "", heatIndex: heatIndex, inFinishedFold: true });
      indexTask(nt);
      return nt;
    });

    var ungroupedRts = allRoundtables.filter(function (rt) {
      return !rt.cardId;
    });

    return {
      surface: "sidebar",
      version: Number(p.version || 0),
      nowMs: typeof p.nowMs === "number" && Number.isFinite(p.nowMs) ? p.nowMs : Date.now(),
      paused: Boolean(vm.paused),
      activeTargetKey: vm.activeTargetKey || null,
      restartBannerText: String(p.restartBannerText || ""),
      readiness: p.readiness || null,
      installedClis: p.installedClis || null,
      launchClis: Array.isArray(p.launchClis) ? p.launchClis : ["claude", "codex", "agy"],
      supportsDelegation: p.supportsDelegation !== false,
      cards: cards,
      ungrouped: {
        hasTasks: Boolean(vm.hasUngroupedTasks),
        conversations: ungroupedConvs,
        directActive: ungroupedDirectActive,
        directFinished: ungroupedDirectFinished,
        finishedCount: Number(vm.ungroupedFinishedCount || 0),
        finishedFailedCount: Number(vm.ungroupedFinishedFailedCount || 0),
        finishedNodeKey: String(vm.ungroupedFinishedNodeKey || ""),
        finishedExpanded: Boolean(vm.ungroupedFinishedExpanded),
        finishedShowBubbledUnread: Boolean(vm.ungroupedFinishedShowBubbledUnread),
        roundtables: ungroupedRts,
      },
      ownerUnverified: {
        hasTasks: Boolean(vm.hasOwnerUnverifiedTasks),
        active: ownerUnverifiedActive,
        finished: ownerUnverifiedFinished,
        finishedCount: Number(vm.ownerUnverifiedFinishedCount || 0),
        finishedNodeKey: String(vm.ownerUnverifiedFinishedNodeKey || ""),
        finishedExpanded: Boolean(vm.ownerUnverifiedFinishedExpanded),
      },
      openDelegateForm: p.openDelegateForm || null,
      delegateRoster: Array.isArray(p.delegateRoster) ? p.delegateRoster : [],
      delegateResumeOptions: Array.isArray(p.delegateResumeOptions) ? p.delegateResumeOptions : [],
      rosterUnavailable: Boolean(p.rosterUnavailable),
      openFollowUp: p.openFollowUp || null,
      openSendToTask: p.openSendToTask || null,
      openQuickSendPicker: p.openQuickSendPicker || null,
      quickSendPickerTargets: Array.isArray(p.quickSendPickerTargets) ? p.quickSendPickerTargets : [],
      quickSendFeedback: p.quickSendFeedback || null,
      roundtableUi: p.roundtableUi || { groupExpanded: {}, expandedIds: [], tabs: {}, selectedParticipants: {} },
      itemIndex: itemIndex,
      stagedByTarget: stagedByTarget,
      receiptsByTarget: receiptsByTarget,
    };
  }

  function normalizePayload(surface, payload) {
    return surface === "sidebar"
      ? normalizeSidebarPayload(payload)
      : normalizeMonitorPayload(payload);
  }

  return {
    MAX_VISIBLE_WORKERS: MAX_VISIBLE_WORKERS,
    CLI_TONES: CLI_TONES,
    normalizeCli: normalizeCli,
    cliLabel: cliLabel,
    cliLetter: cliLetter,
    escapeHtml: escapeHtml,
    formatCompactCostText: formatCompactCostText,
    stableHash: stableHash,
    resolveBranchTone: resolveBranchTone,
    toneCssVars: toneCssVars,
    computeCardWeight: computeCardWeight,
    computeHeroHeight: computeHeroHeight,
    sortMonitorCards: sortMonitorCards,
    isActiveTaskStatus: isActiveTaskStatus,
    isFinishedTaskStatus: isFinishedTaskStatus,
    workerRank: workerRank,
    pickVisibleWorkers: pickVisibleWorkers,
    filterMonitorActiveWorkers: filterMonitorActiveWorkers,
    chunkCommanders: chunkCommanders,
    computeSidebarSlimIds: computeSidebarSlimIds,
    canPairSidebarWorkers: canPairSidebarWorkers,
    shortenTitle: shortenTitle,
    extractTaskCode: extractTaskCode,
    isCommanderWaiting: isCommanderWaiting,
    commanderStatusHeadline: commanderStatusHeadline,
    isRestingItem: isRestingItem,
    isMainIdle: isMainIdle,
    buildSparklineSvg: buildSparklineSvg,
    computeQuotaElapsedPercent: computeQuotaElapsedPercent,
    computeDragRoute: computeDragRoute,
    ALERT_PRIORITY: ALERT_PRIORITY,
    classifyAlertKind: classifyAlertKind,
    compareAlertPriority: compareAlertPriority,
    collectMonitorAlerts: collectMonitorAlerts,
    normalizeMonitorPayload: normalizeMonitorPayload,
    normalizeSidebarPayload: normalizeSidebarPayload,
    normalizePayload: normalizePayload,
  };
});
