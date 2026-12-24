/* LordOfAgent — "总谱" (score) Renderer (UMD)
 * One renderer for the sidebar and the monitor, supporting both frozen replay models and live ScoreModel payloads.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    var inst = null;
    try {
      inst = require("./instruments.js");
    } catch (_err) {
      inst = typeof globalThis !== "undefined" ? globalThis.LoaInstruments : null;
    }
    module.exports = factory(inst);
  } else {
    root.LoaScoreRenderer = factory(root.LoaInstruments);
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function (Instruments) {
  "use strict";

  var HOUR_SEC = 3600;
  var DAY_SEC = 86400;
  var BUCKET_SEC = 900;
  var TRACK_HEIGHT = 22;
  var FUTURE_SHARE = 0.13;

  var CLI_LABELS = {
    claude: "Claude",
    codex: "Codex",
    agy: "agy",
  };

  var STATUS_LABELS = {
    run: "运行中",
    wait: "待批准",
    waiting_user: "待处理",
    queued: "排队中",
    completed: "完成",
    failed: "失败",
    cancelled: "已取消",
    limit: "达 12h 上限",
  };

  var VOTE_LABELS = {
    qualify: "保留意见",
    reject: "反对",
    abstain: "弃权",
  };

  var ICON_PATHS = {
    plus: "M8 3v10M3 8h10",
    more: "M3.5 8h.1M8 8h.1M12.5 8h.1",
    gear: "M8 5.6a2.4 2.4 0 100 4.8 2.4 2.4 0 000-4.8M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M12.6 3.4l-1.4 1.4M4.8 11.2l-1.4 1.4",
    board: "M2 4h7M2 8h11M2 12h5M13 2v12",
    side: "M2 3h12v10H2zM6 3v10",
    send: "M2 8h11M9 4l4 4-4 4",
    fold: "M4 6l4-3 4 3M4 10l4 3 4-3",
  };

  var STATUS_GLYPHS = {
    run: '<i class="g-dot"></i>',
    late: '<svg viewBox="0 0 12 12"><circle cx="6" cy="6" r="4.6"/><path d="M6 3.4V6l1.8 1.2"/></svg>',
    done: '<svg viewBox="0 0 12 12"><path d="M2 6.4l2.8 2.8L10 3.4"/></svg>',
    bad: '<svg viewBox="0 0 12 12"><path d="M3 3l6 6M9 3l-6 6"/></svg>',
    off: '<svg viewBox="0 0 12 12"><circle cx="6" cy="6" r="4.4"/><path d="M3 9l6-6"/></svg>',
    wait: '<svg viewBox="0 0 12 12"><path d="M3 5.5h6V10H3zM4.3 5.5V4a1.7 1.7 0 013.4 0v1.5"/></svg>',
  };

  var INSTRUMENT_SAY = {
    overdue: function (t) { return "超 " + formatInstDuration(-t.left); },
    eta: function (t) { return "剩 " + formatInstDuration(t.left); },
    rate: function (_t, m) { return formatCompactCount(m.rate) + "/分"; },
    tokens: function (t) { return formatCompactCount(t.tokens); },
    cost: function (t) { return "周 " + t.share.toFixed(1) + "%"; },
    stall: function (t) { return "静默 " + formatInstDuration(t.age); },
    approval: function () { return "待批准"; },
    input: function () { return "待处理"; },
    queued: function () { return "排队中"; },
    elapsed: function (t) { return (t.talk ? "本轮 " : "已用 ") + formatInstDuration(t.elapsed); },
  };

  var INSTRUMENT_WHY = {
    overdue: "超过预计时间",
    eta: "距预计完成",
    rate: "用量明显偏高",
    tokens: "累计用量偏高",
    cost: "周额度占比偏高",
    stall: "长时间无新事件",
    approval: "待批准",
    input: "等待用户输入",
    queued: "排队等待执行",
    elapsed: "已用时间",
  };

  /* -------------------- Formatting & Utilities -------------------- */

  function escapeHtml(value) {
    return String(value == null ? "" : value).replace(/[&<>"]/g, function (ch) {
      return {
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
      }[ch];
    });
  }

  function pad2(n) {
    return String(Math.floor(Math.max(0, n))).padStart(2, "0");
  }

  function formatHM(sec) {
    if (!Number.isFinite(sec)) return "";
    var d = new Date(sec * 1000);
    return pad2(d.getHours()) + ":" + pad2(d.getMinutes());
  }

  function formatMD(sec) {
    if (!Number.isFinite(sec)) return "";
    var d = new Date(sec * 1000);
    return (d.getMonth() + 1) + "." + pad2(d.getDate());
  }

  function formatDuration(sec) {
    var s = Math.max(0, Number(sec) || 0);
    var h = Math.floor(s / HOUR_SEC);
    var m = Math.floor((s % HOUR_SEC) / 60);
    if (h > 0) return h + "h" + (m > 0 ? " " + m + "m" : "");
    if (m > 0) return m + "m";
    return "不到 1m";
  }

  function formatInstDuration(sec) {
    var n = Math.max(0, Number(sec) || 0);
    if (n >= 36000) return Math.round(n / HOUR_SEC) + "h";
    if (n >= HOUR_SEC) return (n / HOUR_SEC).toFixed(1).replace(".0", "") + "h";
    return Math.max(1, Math.floor(n / 60)) + "m";
  }

  function formatQuotaLeft(sec) {
    var s = Math.max(60, Number(sec) || 0);
    if (s >= DAY_SEC) {
      return Math.floor(s / DAY_SEC) + "天" + Math.floor((s % DAY_SEC) / HOUR_SEC) + "时";
    }
    if (s >= HOUR_SEC) {
      return Math.floor(s / HOUR_SEC) + "时" + Math.floor((s % HOUR_SEC) / 60) + "分";
    }
    return Math.max(1, Math.floor(s / 60)) + "分";
  }

  function formatCompactCount(n) {
    var v = Number(n) || 0;
    if (v >= 1e6) return (v / 1e6).toFixed(1) + "M";
    if (v >= 1000) return Math.round(v / 1000) + "k";
    return String(Math.round(v));
  }

  function textWidthApprox(str) {
    var sum = 0;
    var s = String(str || "");
    for (var i = 0; i < s.length; i++) {
      sum += s.charCodeAt(i) > 0x2e80 ? 12.4 : 6.7;
    }
    return sum;
  }

  function clipTextWidth(str, maxW) {
    var out = "";
    var w = 0;
    var s = String(str || "");
    for (var i = 0; i < s.length; i++) {
      var ch = s[i];
      w += ch.charCodeAt(0) > 0x2e80 ? 12.4 : 6.7;
      if (w > maxW - 8) return out.trim() + "…";
      out += ch;
    }
    return out;
  }

  function renderLogo(cli, size) {
    var s = size || 16;
    var c = CLI_LABELS[cli] ? cli : "claude";
    if (c === "codex") {
      return (
        '<span class="logo x" data-cli="codex" role="img" aria-label="Codex" ' +
        'style="width:' + s + "px;height:" + s + 'px"></span>'
      );
    }
    var pathD =
      c === "claude"
        ? "M12 1v22M1 12h22M6 2.5l12 19M2.5 6l19 12M18 2.5l-12 19M21.5 6l-19 12"
        : "M2 18C7 16 8 5 12 5s5 11 10 13M7 16l5-3 5 3";
    return (
      '<svg class="logo" data-cli="' + c + '" role="img" aria-label="' + CLI_LABELS[c] +
      '" width="' + s + '" height="' + s + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
      'stroke-width="' + (c === "claude" ? 2.4 : 2) + '" stroke-linecap="round" stroke-linejoin="round">' +
      '<path d="' + pathD + '"/></svg>'
    );
  }

  function renderIconButton(iconKey, title, act, id, extraClass, extraAttrs) {
    var strokeW = iconKey === "more" ? 2.6 : 1.5;
    return (
      '<button class="ic' + (extraClass ? " " + extraClass : "") + '" data-act="' + escapeHtml(act) +
      '"' + (id != null && id !== "" ? ' data-id="' + escapeHtml(id) + '"' : "") +
      (extraAttrs ? " " + extraAttrs : "") +
      ' title="' + escapeHtml(title) + '" aria-label="' + escapeHtml(title) + '">' +
      '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="' +
      strokeW + '" stroke-linecap="round" stroke-linejoin="round"><path d="' + ICON_PATHS[iconKey] + '"/></svg></button>'
    );
  }

  /* -------------------- Title Parsing & Data Preparation -------------------- */

  function stripTitlePrefix(title, parentTitle) {
    var s = String(title || "")
      .replace(/^(LoA )?0\.9\.\d /, "")
      .replace(/^LoA /, "")
      .replace(/^Worker Follow-up: /, "");
    if (parentTitle) {
      var m = String(parentTitle).match(/^([A-Z]+-\d+)/);
      if (m && s.indexOf(m[1]) === 0) {
        s = s.slice(m[1].length).trim();
      }
    }
    return s;
  }

  function parseCodeName(title, parentTitle) {
    var s = stripTitlePrefix(title, parentTitle);
    var m = s.match(/^Stage (\w+(?:\.\d)?(?:-\w+)?(?: & \w+(?:\.\d)?)?)\s*(?:\([^)]*\))?:?\s*(.*)$/);
    // "Stage D.1 (Gradients) & D.2 (Smoothness)"
    var two = s.match(/^Stage (\w+(?:\.\d)?) \(([^)]*)\) & (\w+(?:\.\d)?) \(([^)]*)\)$/);
    if (two) {
      return { code: two[1] + " & " + two[3], name: two[2] + " / " + two[4] };
    }
    if (m) {
      return {
        code: /^\d+$/.test(m[1]) ? "Stage " + m[1] : m[1],
        name: m[2] || m[1],
      };
    }
    return { code: "", name: s };
  }

  function computeThresholds(model) {
    var provided = model && model.instrumentThresholds;
    var out = {};
    var percentile = function (arr, q) {
      if (!arr.length) return 0;
      return arr[Math.min(arr.length - 1, Math.floor(q * arr.length))];
    };
    var tasks = Array.isArray(model && model.tasks) ? model.tasks : [];
    var convs = Array.isArray(model && model.convs) ? model.convs : [];

    Object.keys(CLI_LABELS).forEach(function (cli) {
      if (provided && provided[cli]) {
        out[cli] = {
          rate_p75: Number(provided[cli].rate_p75) || 0,
          rate_p50: Number(provided[cli].rate_p50) || 0,
          total_p75: Number(provided[cli].total_p75) || 0,
        };
        return;
      }
      var allItems = tasks.concat(convs).filter(function (t) { return t && t.cli === cli; });
      var rates = [];
      for (var i = 0; i < allItems.length; i++) {
        var b = allItems[i].b || [];
        for (var j = 0; j < b.length; j++) {
          rates.push(b[j][1] / 15);
        }
      }
      rates.sort(function (a, b) { return a - b; });

      var totals = [];
      for (var ti = 0; ti < tasks.length; ti++) {
        if (tasks[ti].cli !== cli) continue;
        var sum = 0;
        var tb = tasks[ti].b || [];
        for (var k = 0; k < tb.length; k++) sum += tb[k][1];
        if (sum > 0) totals.push(sum);
      }
      totals.sort(function (a, b) { return a - b; });

      out[cli] = {
        rate_p75: percentile(rates, 0.75),
        rate_p50: percentile(rates, 0.5),
        total_p75: percentile(totals, 0.75),
      };
    });
    return out;
  }

  /**
   * Build normalized runtime structures (grouped works, cards, loose, thresholds) from ScoreModel.
   */
  function prepare(model, nowSec, _state) {
    var m = model || { now: Math.floor(Date.now() / 1000), cards: [], convs: [], tasks: [], rts: [], quota: [], hand: [] };
    if (m.__isPrepared) return m;

    var tasks = Array.isArray(m.tasks) ? m.tasks : [];
    var convs = Array.isArray(m.convs) ? m.convs : [];
    var rawCards = Array.isArray(m.cards) ? m.cards : [];
    var rts = Array.isArray(m.rts) ? m.rts : [];
    var hand = Array.isArray(m.hand) ? m.hand : [];
    var quota = Array.isArray(m.quota) ? m.quota : [];
    var staged = Array.isArray(m.staged) ? m.staged : [];

    // Precompute sessions with follow-up rounds for frozen-mode grouping parity.
    var followUpSessSet = new Set();
    for (var fi = 0; fi < tasks.length; fi++) {
      var ft = tasks[fi];
      if (/Follow-up|round 2/.test(ft.title || "") && ft.sess) {
        followUpSessSet.add(ft.sess);
      }
    }

    var works = {};
    var worksList = [];
    for (var i = 0; i < tasks.length; i++) {
      var t = tasks[i];
      var key;
      if (t.workId) {
        key = (t.role === "commander" ? "C:" : "W:") + t.workId;
      } else {
        var groupBySess =
          t.role === "commander" ||
          /Follow-up|round 2/i.test(t.title || "") ||
          (t.sess && followUpSessSet.has(t.sess));
        key = (t.role === "commander" ? "C" : "W") + (groupBySess ? t.sess : t.id);
      }
      if (!works[key]) {
        works[key] = {
          key: key,
          workId: t.workId || null,
          cli: t.cli,
          role: t.role,
          card: t.card || null,
          owner: t.owner || null,
          parent: t.parent || "",
          runs: [],
        };
        worksList.push(works[key]);
      }
      works[key].runs.push(t);
    }

    var byTask = {};
    for (var wi = 0; wi < worksList.length; wi++) {
      var w = worksList[wi];
      w.runs.sort(function (a, b) { return a.st - b.st; });
      for (var ri = 0; ri < w.runs.length; ri++) {
        byTask[w.runs[ri].id] = w;
      }
    }

    for (var wj = 0; wj < worksList.length; wj++) {
      var wk = worksList[wj];
      wk.parentW = byTask[wk.parent] || null;
      wk.st = wk.runs[0].st;
      wk.title = wk.runs[0].title || "";
      var parsed = parseCodeName(wk.title, wk.parentW && wk.parentW.title);
      wk.code = parsed.code;
      wk.name = parsed.name;
      if (wk.role === "commander") {
        var cmMatch = wk.title.match(/^([A-Z]+-\d+) (.*)$/);
        wk.code = cmMatch ? cmMatch[1] : "";
        wk.name = cmMatch ? cmMatch[2] : wk.title;
      }
      var bucketSum = {};
      for (var rk = 0; rk < wk.runs.length; rk++) {
        var rb = wk.runs[rk].b || [];
        for (var bk = 0; bk < rb.length; bk++) {
          var bTime = rb[bk][0];
          bucketSum[bTime] = (bucketSum[bTime] || 0) + rb[bk][1];
        }
      }
      wk.b = Object.keys(bucketSum)
        .map(function (k) { return [Number(k), bucketSum[k]]; })
        .sort(function (a, b) { return a[0] - b[0]; });
    }

    // Assign stable tones to commanders sorted by start time; workers inherit parent tone.
    var cmdSorted = worksList
      .filter(function (w) { return w.role === "commander"; })
      .sort(function (a, b) { return a.st - b.st; });
    for (var ci = 0; ci < cmdSorted.length; ci++) {
      cmdSorted[ci].tone = ci % 3;
    }
    for (var wt = 0; wt < worksList.length; wt++) {
      var item = worksList[wt];
      if (item.role !== "commander") {
        item.tone = item.parentW ? item.parentW.tone : 0;
      }
    }

    var convBy = {};
    for (var cvIdx = 0; cvIdx < convs.length; cvIdx++) {
      convBy[convs[cvIdx].id] = convs[cvIdx];
    }

    var rtBy = {};
    for (var rIdx = 0; rIdx < rts.length; rIdx++) {
      rtBy[rts[rIdx].id] = rts[rIdx];
    }

    // All conversations in a card are peers in card order (never conv-under-conv).
    var cards = rawCards.map(function (c, idx) {
      return {
        id: c.id,
        name: c.name,
        order: c.order,
        collapsed: c.collapsed,
        note: c.note,
        defaultCwd: c.defaultCwd,
        convs: convs.filter(function (v) { return v.card === c.id; }),
        isLoose: false,
        m: idx % 2,
      };
    });

    var loose = convs.filter(function (v) { return !v.card; });
    var looseCard = {
      id: "loose",
      name: "自由 CLI",
      convs: loose,
      isLoose: true,
      m: 0,
    };

    var mcards = loose.length ? cards.concat([looseCard]) : cards.slice();
    var cardBy = {};
    for (var cbi = 0; cbi < cards.length; cbi++) {
      cardBy[cards[cbi].id] = cards[cbi];
    }

    var dataNow = Number.isFinite(m.now) ? m.now : Number.isFinite(nowSec) ? nowSec : Math.floor(Date.now() / 1000);

    return {
      __isPrepared: true,
      model: m,
      dataNow: dataNow,
      convs: convs,
      convBy: convBy,
      tasks: tasks,
      works: works,
      worksList: worksList,
      byTask: byTask,
      rts: rts,
      rtBy: rtBy,
      quota: quota,
      hand: hand,
      staged: staged,
      cards: cards,
      cardBy: cardBy,
      loose: loose,
      looseCard: looseCard,
      mcards: mcards,
      thresholds: computeThresholds(m),
    };
  }

  function ensurePrepared(modelOrPrepared, nowSec, state) {
    if (modelOrPrepared && modelOrPrepared.__isPrepared) return modelOrPrepared;
    return prepare(modelOrPrepared, nowSec, state);
  }

  function resolveNowSec(prepared, nowSec) {
    if (Number.isFinite(nowSec)) return nowSec;
    return prepared.dataNow;
  }

  function resolveWindowHours(prepared, state) {
    var raw = (state && state.win) || (prepared.model && prepared.model.windowHours) || 8;
    return raw === 3 || raw === 24 ? raw : 8;
  }

  /* -------------------- Core Runtime Queries -------------------- */

  function workAt(work, nowSec, state) {
    if (!work || !Array.isArray(work.runs)) return null;
    var rs = work.runs.filter(function (r) { return r.st <= nowSec; });
    if (!rs.length) return null;
    var r = rs[rs.length - 1];
    var run = !r.en || r.en > nowSec;
    var late = run && r.dl && nowSec > r.dl;
    var st;
    if (run && ((state && state.approve === work.key) || r.status === "waiting_approval")) {
      st = "wait";
    } else if (run && r.status === "waiting_user") {
      st = "waiting_user";
    } else if (run && r.status === "queued") {
      st = "queued";
    } else if (run) {
      st = "run";
    } else if (r.status === "failed" && /timeout/i.test(r.err || "")) {
      st = "limit";
    } else if (r.status === "completed_unconfirmed") {
      st = "completed";
    } else {
      st = r.status;
    }
    return {
      r: r,
      st: st,
      run: run,
      late: late ? nowSec - r.dl : 0,
      el: Math.max(0, (run ? nowSec : r.en) - r.st),
      n: rs.length,
    };
  }

  function rateAt(buckets, nowSec) {
    if (!Array.isArray(buckets) || !buckets.length) return 0;
    var k = Math.floor((nowSec - 1) / BUCKET_SEC) * BUCKET_SEC;
    for (var i = 0; i < buckets.length; i++) {
      if (buckets[i][0] === k) return buckets[i][1] / 15;
    }
    return 0;
  }

  function isConvRunning(conv, nowSec) {
    if (!conv) return false;
    if (typeof conv.liveRunning === "boolean") {
      return conv.liveRunning;
    }
    return rateAt(conv.b, nowSec) > 0;
  }

  function isConvClosed(conv, prepared, nowSec) {
    if (!conv || !conv.closed) return false;
    if (isConvRunning(conv, nowSec)) return false;
    if (prepared.model && prepared.model.live) return true;
    return nowSec >= prepared.dataNow - HOUR_SEC;
  }

  function isConvUnread(conv) {
    return Boolean(conv && conv.unread);
  }

  function turnsAt(conv, nowSec) {
    if (!conv) return 0;
    var base = Number(conv.turns) || 0;
    var futureAsks = (conv.asks || []).filter(function (a) { return a[0] > nowSec; }).length;
    return Math.max(0, base - futureAsks);
  }

  function lastConvActivity(conv, nowSec) {
    var bLast = null;
    var buckets = conv && conv.b ? conv.b : [];
    for (var i = buckets.length - 1; i >= 0; i--) {
      if (buckets[i][0] < nowSec) {
        bLast = Math.min(nowSec, buckets[i][0] + BUCKET_SEC);
        break;
      }
    }
    var evLast = conv && conv.lastEventAt && conv.lastEventAt <= nowSec ? conv.lastEventAt : null;
    if (bLast && evLast) return Math.max(bLast, evLast);
    return bLast || evLast || null;
  }

  function kidsOf(work, prepared, nowSec, state) {
    return prepared.worksList.filter(function (k) {
      return k.parentW === work && Boolean(workAt(k, nowSec, state));
    });
  }

  function directOf(card, prepared, nowSec, state) {
    return prepared.worksList.filter(function (w) {
      return w.card === card.id && w.role !== "commander" && !w.parentW && Boolean(workAt(w, nowSec, state));
    });
  }

  function cmdsOf(card, prepared, nowSec, state) {
    return prepared.worksList.filter(function (w) {
      return w.card === card.id && w.role === "commander" && Boolean(workAt(w, nowSec, state));
    });
  }

  function convsOf(card) {
    return card && Array.isArray(card.convs) ? card.convs : [];
  }

  function hostOf(work, card) {
    var list = convsOf(card);
    if (!list.length) return null;
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === work.owner) return list[i];
    }
    return list[0];
  }

  function isOpenedItem(state, id) {
    var open = state && state.open;
    return Boolean(open && open.endsWith(" " + id));
  }

  function inWindow(work, prepared, nowSec, state) {
    var T = resolveNowSec(prepared, nowSec);
    var win = resolveWindowHours(prepared, state);
    var a = workAt(work, T, state);
    if (!a) return false;
    if (a.run || (a.r.en != null && a.r.en > T - win * HOUR_SEC) || isOpenedItem(state, work.key)) {
      return true;
    }
    if (work.role === "commander") {
      return kidsOf(work, prepared, T, state).some(function (k) {
        return inWindow(k, prepared, T, state);
      });
    }
    return false;
  }

  function isTaskUnread(work, prepared, nowSec, state) {
    if (!work || work.parentW) return false;
    var a = workAt(work, nowSec, state);
    if (!a || a.run) return false;
    if (prepared.model && prepared.model.live) {
      // Tasks dispatched by a conversation or commander (userOwned === false or parentW) never count as user unread.
      if (work.runs.some(function (r) { return r.userOwned === false; })) return false;
      return work.runs.some(function (r) { return Boolean(r.unread); });
    }
    var seen = state && state.seen;
    return nowSec - a.r.en < 1800 && !(seen && seen.has(work.key + a.n));
  }

  function workLabel(w) {
    if (!w) return "";
    if (w.code) {
      return (w.parentW ? w.parentW.code + " · " : "") + w.code + " " + w.name;
    }
    return w.name;
  }

  function rtEndSec(r, nowSec) {
    if (r.en != null) return r.en;
    return Math.max(nowSec + 180, r.st + 600);
  }

  function rtLive(r, nowSec) {
    if (!r || r.isTerminal) return false;
    return r.st <= nowSec && (r.en == null || r.en > nowSec);
  }

  function rtAt(r, nowSec) {
    var over = (r.en != null && r.en <= nowSec) || Boolean(r.isTerminal);
    var rounds = Array.isArray(r.rounds) ? r.rounds : [];
    var ns = rounds.filter(function (n) { return n.st != null && n.st <= nowSec; });
    var n = ns.length ? ns[ns.length - 1] : null;
    var whoSet = {};
    ["claude", "agy", "codex"].forEach(function (k) {
      if (rounds.some(function (x) { return x.at && x.at[k] !== undefined; })) {
        whoSet[k] = true;
      }
      if (Array.isArray(r.participants) && r.participants.some(function (p) { return p.cli === k; })) {
        whoSet[k] = true;
      }
    });
    var who = ["claude", "agy", "codex"].filter(function (k) { return whoSet[k]; });
    var done = function (k) {
      return over || (Boolean(n) && n.at && n.at[k] != null && n.at[k] <= nowSec);
    };
    var wait = who.filter(function (k) { return !done(k); });
    var pts = Array.isArray(r.pts) ? r.pts : [];
    var keep = new Set(
      over
        ? pts.reduce(function (acc, p) { return acc.concat(Object.keys(p[2] || {})); }, [])
        : []
    );
    var odd = over ? pts.filter(function (p) { return Object.keys(p[2] || {}).length > 0; }).length : 0;
    return {
      over: over,
      n: n,
      ns: ns,
      who: who,
      done: done,
      wait: wait,
      keep: keep,
      odd: odd,
      all: Boolean(n) && !wait.length,
    };
  }

  /**
   * Bug 3 priority order:
   * 0: waiting_approval (待批准)
   * 1: failed / limit / waiting_user (失败 / 达时限 / 待处理)
   * 2: unread_reply (未读回复)
   * 3: unread_completed (未读完成)
   * 4: overdue (超时, live mode)
   */
  function computeNeeds(modelOrPrepared, nowSec, state) {
    var prepared = ensurePrepared(modelOrPrepared, nowSec, state);
    var T = resolveNowSec(prepared, nowSec);
    var st = state || {};
    var isLive = Boolean(prepared.model && prepared.model.live);
    var seen = st.seen;
    var items = [];

    // Work alerts
    for (var i = 0; i < prepared.worksList.length; i++) {
      var w = prepared.worksList[i];
      var a = workAt(w, T, st);
      if (!a) continue;

      if (a.st === "wait") {
        var summary =
          (a.r && a.r.approvalSummary) ||
          (st.approve === w.key ? workLabel(w) + " 请求读取沙盒外文件" : workLabel(w));
        items.push({
          tier: 0,
          w: w,
          what: "待批准",
          txt: summary,
          ok: true,
          stAt: a.r.st,
        });
        continue;
      }

      if (a.st === "waiting_user") {
        items.push({
          tier: 1,
          w: w,
          what: "待处理",
          txt: workLabel(w),
          ok: false,
          stAt: a.r.st,
        });
        continue;
      }

      var unread = isTaskUnread(w, prepared, T, st);
      if (!a.run && (a.st === "failed" || a.st === "limit")) {
        var showFailed = isLive
          ? !w.parentW &&
            w.runs.every(function (r) { return r.userOwned !== false; }) &&
            (a.r.unread === true || (a.r.unread === undefined && T - a.r.en < 1800 && !(seen && seen.has(w.key + a.n))))
          : unread;
        if (showFailed) {
          items.push({
            tier: 1,
            w: w,
            what: a.st === "limit" ? "达时限" : "失败",
            txt: workLabel(w),
            ok: false,
            stAt: a.r.en || a.r.st,
          });
          continue;
        }
      }

      if (!a.run && unread) {
        items.push({
          tier: 3,
          w: w,
          what: "未读完成",
          txt: workLabel(w),
          ok: false,
          stAt: a.r.en || a.r.st,
        });
        continue;
      }

      if (isLive && a.run && a.late > 0) {
        items.push({
          tier: 4,
          w: w,
          what: "超时",
          txt: workLabel(w),
          late: a.late,
          ok: false,
          isOverdue: true,
          stAt: a.r.dl || a.r.st,
        });
      }
    }

    // Conversation alerts
    for (var ci = 0; ci < prepared.convs.length; ci++) {
      var c = prepared.convs[ci];
      if (c.approvalPending) {
        items.push({
          tier: 0,
          c: c,
          what: "待批准",
          txt: c.approvalSummary || c.title,
          ok: true,
          stAt: c.lastEventAt || 0,
        });
      } else if (isConvUnread(c)) {
        items.push({
          tier: 2,
          c: c,
          what: "未读回复",
          txt: c.title,
          ok: false,
          stAt: c.lastEventAt || 0,
        });
      }
    }

    items.sort(function (a, b) {
      if (a.tier !== b.tier) return a.tier - b.tier;
      return (b.stAt || 0) - (a.stAt || 0);
    });
    return items;
  }

  function computeRunningSummary(modelOrPrepared, nowSec, state) {
    var prepared = ensurePrepared(modelOrPrepared, nowSec, state);
    var T = resolveNowSec(prepared, nowSec);
    var runTasks = prepared.worksList.filter(function (w) {
      var a = workAt(w, T, state);
      return Boolean(a && a.run);
    });
    var commanders = runTasks.filter(function (w) { return w.role === "commander"; }).length;
    var workers = runTasks.length - commanders;
    var conversations = prepared.convs.filter(function (c) { return isConvRunning(c, T); }).length;
    var roundtables = prepared.rts.filter(function (r) { return rtLive(r, T); }).length;
    var overdue = runTasks.filter(function (w) {
      var a = workAt(w, T, state);
      return Boolean(a && a.late > 0);
    }).length;

    return {
      conversations: conversations,
      commanders: commanders,
      workers: workers,
      roundtables: roundtables,
      overdue: overdue,
      totalRunning: conversations + runTasks.length + roundtables,
    };
  }

  /* -------------------- Monitor Geometry & SVG Overlays -------------------- */

  function computeGeometry(width) {
    var w = Number(width) > 0 ? Number(width) : 560;
    var G = Math.round(Math.min(220, Math.max(166, w * 0.375)));
    var X0 = G + 4;
    var LW = Math.max(120, w - X0 - 10);
    var XN = Math.round(X0 + LW - Math.max(56, LW * FUTURE_SHARE));
    return { w: w, G: G, X0: X0, LW: LW, XN: XN };
  }

  function timeToX(t, T, win, geo) {
    return geo.XN - ((T - t) / (win * HOUR_SEC)) * (geo.XN - geo.X0);
  }

  function computeTicks(T, win, geo) {
    var step = win <= 3 ? 0.5 : win <= 8 ? 2 : 6;
    var d = new Date(T * 1000);
    d.setMinutes(0, 0, 0);
    var stepH = Math.max(1, step);
    d.setHours(d.getHours() - (d.getHours() % stepH) + stepH * 2);
    var ticks = [];
    for (var t = d.getTime() / 1000; t > T - win * HOUR_SEC; t -= step * HOUR_SEC) {
      var xPos = timeToX(t, T, win, geo);
      if (xPos <= geo.X0 + geo.LW - 12 && xPos > geo.X0 + 12) {
        ticks.push(t);
      }
    }
    return ticks;
  }

  function renderCurveArea(buckets, st, en, y, h, cls, T, win, geo) {
    if (!Array.isArray(buckets) || !buckets.length) return "";
    var endT = Math.min(T, en || T);
    var startT = Math.max(st || 0, T - win * HOUR_SEC);
    if (endT <= startT) return "";
    var hasAny = buckets.some(function (v) { return v[0] + BUCKET_SEC > startT && v[0] < endT; });
    if (!hasAny) return "";

    var maxVal = 1;
    var map = new Map();
    for (var i = 0; i < buckets.length; i++) {
      if (buckets[i][1] > maxVal) maxVal = buckets[i][1];
      map.set(buckets[i][0], buckets[i][1]);
    }

    var pts = [[timeToX(startT, T, win, geo), 0]];
    for (var k = Math.floor(startT / BUCKET_SEC) * BUCKET_SEC; k < endT; k += BUCKET_SEC) {
      var v = map.get(k) || 0;
      var c = Math.min(endT, Math.max(startT, k + 450));
      pts.push([timeToX(c, T, win, geo), v ? Math.max(0.06, Math.sqrt(v / maxVal)) : 0]);
    }
    pts.push([timeToX(endT, T, win, geo), pts[pts.length - 1][1] * (en && en <= T ? 0 : 1)]);

    var coords = pts.map(function (pt) { return [pt[0], y + h - pt[1] * h]; });
    var d = "M" + coords[0][0].toFixed(1) + "," + coords[0][1].toFixed(1);
    for (var p = 1; p < coords.length; p++) {
      var prev = coords[p - 1];
      var cur = coords[p];
      var mx = (prev[0] + cur[0]) / 2;
      d +=
        "C" + mx.toFixed(1) + " " + prev[1].toFixed(1) +
        " " + mx.toFixed(1) + " " + cur[1].toFixed(1) +
        " " + cur[0].toFixed(1) + " " + cur[1].toFixed(1);
    }
    var xEnd = timeToX(endT, T, win, geo).toFixed(1);
    var xStart = timeToX(startT, T, win, geo).toFixed(1);
    return (
      '<path class="curve ' + (cls || "") + '" d="' + d + "L" + xEnd + " " + (y + h) +
      "L" + xStart + " " + (y + h) + 'Z"/>' +
      (cls ? "" : '<path class="curve-l" d="' + d + '"/>')
    );
  }

  function packWorkers(ws, prepared, T, win, geo, state) {
    var go = function (showLabels) {
      var tracks = [];
      ws.slice().sort(function (a, b) { return a.st - b.st; }).forEach(function (w) {
        var a = workAt(w, T, state);
        var visibleRun = null;
        for (var i = 0; i < w.runs.length; i++) {
          var r = w.runs[i];
          if (!r.en || r.en > T - win * HOUR_SEC) {
            visibleRun = r;
            break;
          }
        }
        var x1 = Math.max(geo.X0, timeToX(visibleRun ? visibleRun.st : w.st, T, win, geo));
        var x2 = Math.max(x1 + 5, timeToX(a.run ? T : a.r.en, T, win, geo));
        var full =
          w.code && w.name !== w.code && x2 - x1 > textWidthApprox(w.code + " " + w.name) + 16
            ? w.code + " " + w.name
            : w.code || w.name;
        var wantLabel = showLabels || a.run || isTaskUnread(w, prepared, T, state);
        var txt = full;
        var tw = textWidthApprox(full) + 10;
        var inside = x2 - x1 > tw + (a.run ? 8 : 2);
        var out = false;
        var end = x2;

        if (!inside) {
          out = wantLabel;
          if (wantLabel) {
            if (tw > 130) {
              txt = clipTextWidth(full, 120);
              tw = 130;
            }
            end = x2 + tw + (a.late ? 0 : 4);
          } else {
            txt = "";
          }
        }

        var flip = out && (a.run || end > geo.XN + 2);
        if (flip && x1 - tw > geo.X0) {
          end = x2;
        } else if (flip) {
          txt = "";
          out = false;
          end = x2;
        }

        var startSpan = flip && out ? x1 - tw : x1;
        var planX = a.run && a.r.dl ? Math.min(geo.X0 + geo.LW, timeToX(a.r.dl, T, win, geo)) : 0;
        var trackIdx = -1;
        for (var ti = 0; ti < tracks.length; ti++) {
          if (tracks[ti] + 5 <= startSpan) {
            trackIdx = ti;
            break;
          }
        }
        if (trackIdx < 0) {
          tracks.push(0);
          trackIdx = tracks.length - 1;
        }
        tracks[trackIdx] = Math.max(end, planX);
        w._layout = {
          x1: x1,
          x2: x2,
          txt: txt,
          out: out,
          flip: Boolean(flip && out),
          i: trackIdx,
          tw: tw,
          a: a,
        };
      });
      return tracks.length;
    };

    var nTracks = go(true);
    if (nTracks <= 4) {
      ws.forEach(function (w) {
        w._layout.y = w._layout.i * TRACK_HEIGHT;
        w._layout.h = TRACK_HEIGHT - 4;
      });
      return nTracks * TRACK_HEIGHT;
    }

    var all = ws;
    var primary = all.filter(function (w) {
      var a = workAt(w, T, state);
      return a.run || isTaskUnread(w, prepared, T, state) || (a.r.en - a.r.st > win * HOUR_SEC * 0.12);
    });
    ws = primary;
    nTracks = go(false);
    ws.forEach(function (w) {
      w._layout.y = w._layout.i * TRACK_HEIGHT;
      w._layout.h = TRACK_HEIGHT - 4;
    });
    var topHeight = nTracks * TRACK_HEIGHT;

    var secondary = all.filter(function (w) { return primary.indexOf(w) < 0; });
    ws = secondary;
    var nSecondary = ws.length ? go(false) : 0;
    ws.forEach(function (w) {
      w._layout.txt = "";
      w._layout.y = topHeight + w._layout.i * 11;
      w._layout.h = 8;
    });
    return topHeight + nSecondary * 11;
  }

  /* -------------------- Instruments Integration -------------------- */

  function ratesAt(buckets, st, T) {
    var map = new Map(buckets || []);
    var end = Math.floor(T / BUCKET_SEC) * BUCKET_SEC;
    var rates = [];
    for (var i = 16; i >= 1; i--) {
      var k = end - i * BUCKET_SEC;
      rates.push(k + BUCKET_SEC <= st ? null : (map.get(k) || 0) / 15);
    }
    return { rates: rates, sampleAge: T - end, bucketSec: BUCKET_SEC };
  }

  function quietDuration(buckets, eventTimes, T) {
    var maxT = 0;
    for (var i = 0; i < buckets.length; i++) {
      if (buckets[i][0] < T) {
        var bEnd = Math.min(T, buckets[i][0] + BUCKET_SEC);
        if (bEnd > maxT) maxT = bEnd;
      }
    }
    for (var j = 0; j < eventTimes.length; j++) {
      if (eventTimes[j] != null && eventTimes[j] <= T && eventTimes[j] > maxT) {
        maxT = eventTimes[j];
      }
    }
    return Math.max(0, T - maxT);
  }

  function logAt(work, T, state) {
    var a = workAt(work, T, state);
    if (!a) return [];
    var tid = a.r ? a.r.id : "";
    var cache = state && state.detailCache;
    var cached = cache && (cache[work.key] || (tid && cache["task:" + tid]));
    var rawLog = (a.r && Array.isArray(a.r.log) && a.r.log.length ? a.r.log : cached && cached.digest && cached.digest.log) || null;
    if ((!rawLog || !rawLog.length) && cache && tid) {
      var cacheKeys = Object.keys(cache);
      for (var ci = 0; ci < cacheKeys.length; ci++) {
        var entry = cache[cacheKeys[ci]];
        if (entry && entry.digest && entry.digest.crew && Array.isArray(entry.digest.crew[tid])) {
          rawLog = entry.digest.crew[tid];
          break;
        }
      }
    }
    return (rawLog || []).filter(function (line) { return line[0] <= T; });
  }

  function quietOfWork(work, T, state) {
    var a = workAt(work, T, state);
    var filteredBuckets = (work.b || []).filter(function (v) { return v[0] >= a.r.st - BUCKET_SEC; });
    var times = [a.r.st].concat(logAt(work, T, state).map(function (l) { return l[0]; }));
    if (a.r.lastWriteAt != null) times.push(a.r.lastWriteAt);
    return quietDuration(filteredBuckets, times, T);
  }

  function signalOf(obj, prepared, T, state, avoid, variant) {
    if (!Instruments || typeof Instruments.snapshot !== "function") return null;
    var lockMap = (state && state.lock) || {};
    var sigMap = (state && state.sig) || {};
    var taskInput;

    if (obj.key) {
      var a = workAt(obj, T, state);
      if (!a || !a.run) return null;
      var eta = a.r.dl ? a.r.dl - a.r.st : null;
      var age = quietOfWork(obj, T, state);
      var totalAll = (obj.b || []).reduce(function (n, b) { return n + b[1]; }, 0);
      var tok = (obj.b || []).filter(function (b) { return b[0] < T; }).reduce(function (n, b) { return n + b[1]; }, 0);
      var shareTotal = obj.runs.reduce(function (n, r) { return n + (r.share || 0); }, 0);
      var shareNow = shareTotal * (totalAll ? tok / totalAll : 0);
      var statusStr =
        a.st === "wait"
          ? "waiting_approval"
          : a.st === "waiting_user"
          ? "waiting_user"
          : a.st === "queued"
          ? "queued"
          : "running";
      // Bug 5: commander with active children NEVER triggers stall.
      var hasActiveKids = kidsOf(obj, prepared, T, state).some(function (k) {
        return Boolean(workAt(k, T, state)?.run);
      });
      var rateObj = ratesAt(obj.b, a.r.st, T);
      taskInput = {
        id: obj.key,
        cli: obj.cli,
        status: statusStr,
        elapsed: a.el,
        left: a.r.dl ? a.r.dl - T : null,
        estimate: eta,
        overdue: Boolean(a.late),
        age: age,
        stalled: age > Math.max(900, 0.25 * (eta || 0)) && !hasActiveKids,
        tokens: tok,
        share: shareNow,
        cost: shareNow ? 1 : null,
        rates: rateObj.rates,
        sampleAge: rateObj.sampleAge,
        bucketSec: rateObj.bucketSec,
      };
    } else {
      if (!isConvRunning(obj, T)) return null;
      var lastAsk = (obj.asks || []).filter(function (v) { return v[0] <= T; }).slice(-1)[0];
      var convRateObj = ratesAt(obj.b, 0, T);
      taskInput = {
        id: obj.id,
        cli: obj.cli,
        talk: 1,
        status: obj.approvalPending ? "waiting_approval" : "running",
        elapsed: lastAsk ? T - lastAsk[0] : null,
        rates: convRateObj.rates,
        sampleAge: convRateObj.sampleAge,
        bucketSec: convRateObj.bucketSec,
      };
    }

    var h = prepared.thresholds[taskInput.cli] || { rate_p75: 8000, rate_p50: 6000, total_p75: 500000 };
    var snap = Instruments.snapshot(
      taskInput,
      {
        highRate: h.rate_p75,
        leaveRate: h.rate_p50,
        highTotal: h.total_p75,
        lockedVariants: lockMap,
        avoid: avoid,
        variant: variant,
      },
      sigMap[taskInput.id]
    );
    sigMap[taskInput.id] = snap;
    if (!INSTRUMENT_SAY[snap.kind]) return null;

    var ks = obj.key && snap.kind === "elapsed" ? kidsOf(obj, prepared, T, state) : [];
    if (ks.length) {
      var doneCount = ks.filter(function (k) { return workAt(k, T, state)?.st === "completed"; }).length;
      return {
        kind: "kids",
        variant: 0,
        art: Instruments.ring(doneCount / ks.length),
        txt: "✓ " + doneCount + "/" + ks.length,
        tip: "派出 " + ks.length + " 个，做完 " + doneCount + " 个",
      };
    }

    var full = INSTRUMENT_SAY[snap.kind](taskInput, snap);
    var isDigital = snap.art.indexOf("digital") >= 0;
    var shortTxt =
      isDigital && / /.test(full)
        ? ({ "超": "超时", "剩": "剩余" }[full.split(" ")[0]] || full.split(" ")[0])
        : full;
    return {
      kind: snap.kind,
      variant: snap.variant,
      art: snap.art,
      full: full,
      txt: shortTxt,
      tip: INSTRUMENT_WHY[snap.kind] + "：" + full + (snap.side.length ? "\n" + snap.side.join(" · ") : ""),
    };
  }

  function restOf(conv, used, prepared, T) {
    if (!Instruments || typeof Instruments.talkFigure !== "function") return null;
    var dayAgo = T - DAY_SEC;
    var last = lastConvActivity(conv, T);
    if (!last || last < dayAgo) return null;
    var nTurns =
      conv.turns24h != null
        ? conv.turns24h
        : (conv.asks || []).filter(function (q) { return q[0] <= T && q[0] > dayAgo; }).length;
    var share = T >= prepared.dataNow - HOUR_SEC ? conv.share : null;
    var fig = Instruments.talkFigure(
      {
        facts: {
          share: share,
          lastAt: !nTurns && last > dayAgo ? last * 1000 : null,
          turns24h: nTurns,
        },
        curve: { buckets: (conv.b || []).filter(function (b) { return b[0] < T; }) },
      },
      T * 1000,
      used
    );
    if (!fig) return null;
    var txtMap = {
      clock: fig.value.split(" ")[0],
      share: "周 " + fig.value,
      turns: "轮 / 24h",
      hours: "24h 分布",
    };
    return {
      kind: "rest",
      art: fig.art,
      txt: txtMap[fig.kind] || "",
      tip: fig.top + (fig.value ? "：" + fig.value : ""),
    };
  }

  function renderInstrumentSvg(m, x, y, w) {
    var art = m.art.replace("<svg ", '<svg x="' + x + '" y="' + (y - 28) + '" width="' + w + '" height="28" preserveAspectRatio="xMinYMid meet" ');
    return (
      '<g class="inst i-' + m.kind + '"><title>' + escapeHtml(m.tip) + "</title>" +
      '<rect x="' + x + '" y="' + (y - 28) + '" width="' + w + '" height="46" fill="transparent" style="pointer-events:auto"/>' +
      art + '<text class="num" x="' + x + '" y="' + (y + 14) + '">' + escapeHtml(m.txt) + "</text></g>"
    );
  }

  function renderInstrumentBox(m) {
    if (!m) return '<span class="ib"></span>';
    return (
      '<span class="ib inst i-' + m.kind + '" title="' + escapeHtml(m.tip) + '">' +
      m.art + '<span class="num">' + escapeHtml(m.txt) + "</span></span>"
    );
  }

  function renderLiveEdge(obj, y, yInst, prepared, T, geo, state) {
    var m = signalOf(obj, prepared, T, state);
    var dot = '<circle class="live" cx="' + geo.XN + '" cy="' + y + '" r="4"/>';
    if (!m) return dot;
    var availW = Math.min(48, geo.X0 + geo.LW - geo.XN - 9);
    return dot + renderInstrumentSvg(m, geo.XN + 9, yInst, Math.max(24, availW));
  }

  /* -------------------- Shared Rendering Helpers -------------------- */

  function renderTallySummary(ws, nowSec, state) {
    var states = ws.map(function (w) { return workAt(w, nowSec, state); }).filter(Boolean);
    var countBy = function (k) { return states.filter(function (v) { return v.st === k; }).length; };
    var late = states.filter(function (v) { return v.late > 0; }).length;
    var groups = [
      ["wait", countBy("wait"), "待批准"],
      ["run", Math.max(0, countBy("run") + countBy("waiting_user") + countBy("queued") - late), "运行中"],
      ["late", late, "超时"],
      ["done", countBy("completed"), "完成"],
      ["bad", countBy("failed") + countBy("limit"), "失败"],
      ["off", countBy("cancelled"), "取消"],
    ].filter(function (g) { return g[1] > 0; });

    return (
      '<span class="tally" role="img" aria-label="' +
      escapeHtml(groups.map(function (g) { return g[1] + " 个" + g[2]; }).join("，")) +
      '" title="' + escapeHtml(groups.map(function (g) { return g[1] + " 个" + g[2]; }).join("\n")) + '">' +
      groups.map(function (g) { return '<span class="g-' + g[0] + '">' + STATUS_GLYPHS[g[0]] + g[1] + "</span>"; }).join("") +
      "</span>"
    );
  }

  function renderWorkerBlock(w, y, prepared, T, geo, state) {
    var p = w._layout;
    var a = p.a;
    var h = p.h;
    var cls = a.st === "wait" ? "run wait" : a.run ? "run" : a.st === "cancelled" ? "x" : "";
    var taskId = a.r ? a.r.id : "";
    var s =
      '<g class="' + cls + '" data-act="work" data-id="' + escapeHtml(w.key) +
      '" data-item="task:' + escapeHtml(taskId) + '" data-task-id="' + escapeHtml(taskId) +
      '" data-tone="' + w.tone + '" data-cli="' + w.cli + '" tabindex="0" role="button" aria-label="' +
      escapeHtml(workLabel(w) + " " + (STATUS_LABELS[a.st] || a.st)) + '">' +
      "<title>" + escapeHtml(w.title) + "\n" + (STATUS_LABELS[a.st] || a.st) + " · " + formatDuration(a.el) + "</title>";

    s +=
      '<rect class="hit" x="' + (p.x1 - 2) + '" y="' + (y - 2) + '" width="' +
      Math.max(14, p.x2 - p.x1 + 4) + '" height="' + (h + 4) + '" fill="transparent"/>' +
      '<rect class="blk" x="' + p.x1 + '" y="' + y + '" width="' + (p.x2 - p.x1) + '" height="' + h + '" rx="3"/>';

    if (a.st !== "cancelled") {
      s += renderCurveArea(w.b, w.st, a.run ? null : a.r.en, y + 1, h - 1, "blk-c", T, resolveWindowHours(prepared, state), geo);
    }

    var win = resolveWindowHours(prepared, state);
    var sig = a.run && !a.late ? signalOf(w, prepared, T, state, null, 0) : null;
    var tail = a.run && a.r.dl > T ? Math.min(geo.X0 + geo.LW, timeToX(a.r.dl, T, win, geo)) : 0;

    if (a.run && a.r.dl && a.r.dl > T) {
      var dlX = timeToX(a.r.dl, T, win, geo);
      var capX = Math.min(geo.X0 + geo.LW, dlX);
      s +=
        '<path class="plan" d="M' + p.x2 + " " + (y + 0.5) + "H" + capX +
        (dlX <= geo.X0 + geo.LW ? "V" + (y + h - 0.5) : "M" + (geo.X0 + geo.LW) + " " + (y + h - 0.5)) +
        "H" + p.x2 + '"/>';
    }

    if (a.late) {
      var xLate = Math.max(p.x1, timeToX(a.r.dl, T, win, geo));
      s +=
        '<rect x="' + xLate + '" y="' + y + '" width="' + Math.max(2, p.x2 - xLate) +
        '" height="' + h + '" rx="3" fill="url(#hatch)"/>' +
        '<text class="lbl" style="fill:var(--late);font-weight:600" x="' + (geo.XN + 7) +
        '" y="' + (y + 13) + '" data-live-late data-dl="' + a.r.dl + '">超 ' +
        formatDuration(a.late).replace(" ", "") + "</text>";
    } else if (a.run && sig) {
      var ix = tail <= geo.XN || tail > geo.XN + 58 ? geo.XN + 8 : Math.min(tail + 4, geo.X0 + geo.LW - 46);
      var dg = sig.art.indexOf("digital") >= 0;
      s +=
        '<g class="inst mini i-' + sig.kind + '"><title>' + escapeHtml(sig.tip) + "</title>" +
        (dg ? "" : sig.art.replace("<svg ", '<svg x="' + ix + '" y="' + (y + 2) + '" width="22" height="14" preserveAspectRatio="xMinYMid meet" ')) +
        '<text class="num" x="' + (dg ? geo.XN + 8 : ix + 24) + '" y="' + (y + 13) + '">' +
        escapeHtml(dg ? sig.full.replace(" ", "") : sig.txt.replace(/^\D+ /, "").replace("/分", "")) +
        "</text></g>";
    }

    if (a.run) {
      s += '<circle class="live" cx="' + p.x2 + '" cy="' + (y + h / 2) + '" r="3.5"/>';
    } else if (a.st === "failed" || a.st === "limit") {
      s += '<rect x="' + (p.x2 - 2.5) + '" y="' + y + '" width="2.5" height="' + h + '" fill="var(--bad)"/>';
    } else if (a.st === "completed") {
      s += '<rect class="end" x="' + (p.x2 - 2) + '" y="' + y + '" width="2" height="' + h + '"/>';
    }

    if (isTaskUnread(w, prepared, T, state)) {
      s += '<rect class="ring" x="' + (p.x1 - 2) + '" y="' + (y - 2) + '" width="' + (p.x2 - p.x1 + 4) + '" height="' + (h + 4) + '" rx="4"/>';
    }

    if (p.txt) {
      s += p.out
        ? '<text class="lbl out" x="' + (p.flip ? p.x1 - 5 : p.x2 + 5) + '" text-anchor="' + (p.flip ? "end" : "start") + '" y="' + (y + 13) + '">' + escapeHtml(p.txt) + "</text>"
        : '<text class="lbl" x="' + (p.x1 + 6) + '" y="' + (y + 13) + '">' + escapeHtml(p.txt) + "</text>";
    }
    return s + "</g>";
  }

  /* -------------------- Roundtables & Seats & Braids -------------------- */

  function rtPhase(n) {
    if (!n) return "准备议题";
    return "第 " + n.n + " 轮 · " + (n.n === 1 ? "独立作答" : "交叉复核");
  }

  function rtName(r) {
    return String(r.title || "").replace(/^[a-z][\w-]{1,20}: /, "");
  }

  function renderSeats(r, z, nowSec) {
    var q = rtAt(r, nowSec);
    var big = z >= 52;
    var m = Math.max(1, q.who.length);
    var pointAt = function (deg, radius) {
      var rad = (deg * Math.PI) / 180;
      return [50 + radius * Math.cos(rad), (m === 3 ? 55 : 50) + radius * Math.sin(rad)];
    };
    var degOf = function (i) { return -90 + (360 / m) * i; };
    var R = 36;
    var gap = z < 34 ? 30 : z < 52 ? 31 : 28;

    var arcs = q.who.map(function (k, i) {
      var s = pointAt(degOf(i) + gap, R);
      var e = pointAt(degOf(i) + 360 / m - gap, R);
      return (
        '<path d="M' + s[0].toFixed(1) + "," + s[1].toFixed(1) + "A" + R + " " + R + " 0 0 1 " +
        e[0].toFixed(1) + "," + e[1].toFixed(1) + '" fill="none" stroke="var(--' + k +
        ')" stroke-width="' + (big ? 3 : 4) + '" stroke-linecap="round"' +
        (q.done(k) ? "" : ' stroke-opacity=".22"') + "/>"
      );
    }).join("");

    var mid = q.over
      ? q.odd
        ? "<b>" + q.odd + "</b>" + (big ? "<small>项保留</small>" : "")
        : '<svg class="ok" viewBox="0 0 12 12"><path d="M2 6.4l2.8 2.8L10 3.4"/></svg>'
      : q.n
      ? "<b>R" + q.n.n + "</b>" + (big ? "<small>" + (m - q.wait.length) + "/" + m + "</small>" : "")
      : "";

    var seatsHtml = q.who.map(function (k, i) {
      var p = pointAt(degOf(i), R);
      var on = q.done(k);
      var tip =
        CLI_LABELS[k] + "：" +
        (q.over ? (q.keep.has(k) ? "保留意见" : "同意") : on ? "已提交" : "作答中");
      return (
        '<span class="seat ' + (on ? "" : "off") + '" data-cli="' + k +
        '" style="left:' + p[0] + "%;top:" + p[1] + '%" title="' + escapeHtml(tip) + '">' +
        (z < 34 ? '<i class="pt"></i>' : renderLogo(k, Math.round(z * (big ? 0.24 : 0.29)))) +
        (on ? "" : '<i class="wr"></i>') +
        (q.keep.has(k) && z >= 34 ? '<i class="kp"></i>' : "") +
        "</span>"
      );
    }).join("");

    var aria = q.over
      ? q.odd ? q.odd + " 项保留" : "达成一致"
      : rtPhase(q.n) + "，" + (m - q.wait.length) + "/" + m + " 已提交";

    return (
      '<span class="seats ' + (q.over ? "over" : "going") + '" style="--z:' + z + 'px" role="img" aria-label="' +
      escapeHtml(aria) + '"><svg viewBox="0 0 100 100">' + arcs + '</svg><span class="mid" style="top:' +
      (m === 3 ? 55 : 50) + '%">' + mid + "</span>" + seatsHtml + "</span>"
    );
  }

  function rtLineSummary(r, nowSec) {
    var q = rtAt(r, nowSec);
    if (q.over) {
      return (r.rounds ? r.rounds.length : 0) + " 轮 · " + (q.odd ? '<span class="late">' + q.odd + " 项保留</span>" : "达成一致");
    }
    if (!q.n) return "准备议题";
    var m = q.who.length;
    return (
      rtPhase(q.n) + " · " +
      (q.all
        ? "汇总中"
        : (m - q.wait.length) + "/" + m + " 已提交，等 " +
          q.wait.map(function (k) { return '<b class="hue" data-cli="' + k + '">' + CLI_LABELS[k] + "</b>"; }).join("、"))
    );
  }

  function rtWaitSummary(r, nowSec) {
    var q = rtAt(r, nowSec);
    if (!q.n) return "准备议题";
    if (q.all) return "汇总中";
    return (
      "等 " +
      q.wait.map(function (k) { return '<b class="hue" data-cli="' + k + '">' + CLI_LABELS[k] + "</b>"; }).join("、") +
      ' <span data-live-dur data-start="' + q.n.st + '">' + formatDuration(nowSec - q.n.st) + "</span>"
    );
  }

  /* Usage of every participant over the same time axis, laid over each other. Each curve is scaled to its own
     peak: the point is who worked when, and token rates of different CLIs are not comparable. */
  function renderRtCurves(r, xFn, y, h, T, big) {
    var cv = r.cv || {};
    var out = "";
    ["claude", "codex", "agy"].forEach(function (k) {
      var c = cv[k];
      if (!c || !Array.isArray(c.b) || !c.b.length) return;
      var end = Math.min(T, rtEndSec(r, T));
      var raw = c.step || BUCKET_SEC;
      // Buckets narrower than a few pixels only read as noise, so sum neighbours first.
      var step = raw * Math.max(1, Math.ceil(6 / Math.max(0.01, xFn(r.st + raw) - xFn(r.st))));
      var map = new Map();
      c.b.forEach(function (v) {
        var slot = Math.floor(v[0] / step) * step;
        map.set(slot, (map.get(slot) || 0) + v[1]);
      });
      var peak = Math.max.apply(null, [1].concat(Array.from(map.values())));
      var pts = [[xFn(r.st), y + h]];
      for (var t = Math.floor(r.st / step) * step; t < end; t += step) {
        var v = map.get(t) || 0;
        var mid = Math.min(end, Math.max(r.st, t + step / 2));
        pts.push([xFn(mid), y + h - (v ? Math.max(0.06, Math.sqrt(v / peak)) : 0) * h]);
      }
      pts.push([xFn(end), rtLive(r, T) ? pts[pts.length - 1][1] : y + h]);
      var d = "M" + pts[0][0].toFixed(1) + " " + pts[0][1].toFixed(1);
      for (var i = 1; i < pts.length; i++) {
        var a = pts[i - 1];
        var b = pts[i];
        var mx = ((a[0] + b[0]) / 2).toFixed(1);
        d += "C" + mx + " " + a[1].toFixed(1) + " " + mx + " " + b[1].toFixed(1) + " " + b[0].toFixed(1) + " " + b[1].toFixed(1);
      }
      out +=
        '<path d="' + d + "V" + (y + h) + "H" + pts[0][0].toFixed(1) + 'Z" fill="var(--' + k + ')" fill-opacity=".16"/>' +
        '<path d="' + d + '" fill="none" stroke="var(--' + k + ')" stroke-width="' + (big ? 1.8 : 1.4) + '" stroke-linejoin="round"/>';
    });
    var x0 = xFn(r.st);
    var x1 = Math.max(x0 + 3, xFn(Math.min(T, rtEndSec(r, T))));
    out += '<path d="M' + x0 + " " + (y + h) + "H" + x1 + '" stroke="var(--line)" stroke-width="1"/>';
    (Array.isArray(r.rounds) ? r.rounds : []).forEach(function (n) {
      if (n.st == null || n.st > T || (!big && x1 - x0 < 60)) return;
      out += '<path d="M' + xFn(n.st) + " " + (big ? y : y + h) + "v" + (big ? h : 5) + '" stroke="var(--dim)" stroke-width="1"' +
        (big ? ' stroke-dasharray="2 3"' : "") + "/>";
    });
    return out;
  }

  function renderRtTimeline(r, sel, nowSec) {
    var w = 470;
    var end = rtEndSec(r, nowSec);
    var span = Math.max(1, end - r.st);
    var T = Math.min(nowSec, end);
    var xFn = function (t) { return 10 + ((t - r.st) / span) * (w - 20); };
    var rounds = Array.isArray(r.rounds) ? r.rounds : [];

    var buttons = rounds.map(function (n) {
      var on = n.st != null && n.st <= nowSec;
      var leftPct = n.st != null ? (xFn(n.st) / w) * 100 : 2;
      return (
        '<button style="left:' + leftPct + '%" ' + (on ? "" : "disabled") +
        ' class="' + (n.n === sel ? "on" : "") + '" data-act="round" data-id="' + escapeHtml(r.id + " " + n.n) + '">' +
        (on ? (n.n === 1 ? "独立作答" : "复核 " + (n.n - 1)) : "未开始") + "</button>"
      );
    }).join("");

    return (
      '<div class="braid"><svg viewBox="0 0 ' + w + ' 62">' +
      renderRtCurves(r, xFn, 6, 50, T, true) +
      '</svg><div class="rds">' + buttons + "</div></div>"
    );
  }

  /* -------------------- Opened Detail Panels -------------------- */

  function timelineLine(k, html, cls) {
    return '<div class="tl1 ' + (cls || "") + '"><time class="num">' + (k ? formatHM(k) : "") + "</time><div>" + html + "</div></div>";
  }

  function olderExpandableLine(key, k, askTxt, bodyTxt, state) {
    var exp = state && state.expanded;
    var isFull = Boolean(exp && exp.has(key));
    return (
      '<button class="tl1 old ' + (isFull ? "full" : "") + '" data-act="expand" data-id="' + escapeHtml(key) +
      '" aria-expanded="' + isFull + '"><time class="num">' + (k ? formatHM(k) : "") + "</time><div>" +
      (askTxt ? '<span class="ask">' + escapeHtml(askTxt) + "</span>" : "") +
      (bodyTxt ? "<span>" + escapeHtml(bodyTxt) + "</span>" : "") +
      "</div></button>"
    );
  }

  function whyBadText(a) {
    if (!a) return "";
    if (a.st === "limit") return "达到 12 小时上限，已自动停止，可续接上一轮。";
    if (a.st === "failed") {
      if (/model/.test(a.r.err || "")) return "启动失败：模型名无效";
      return a.r.err ? "失败：" + a.r.err : "失败，未记录原因";
    }
    return "";
  }

  function renderDetailFooter(id, fullAct, menuAct, extraHtml, infoText, dataAttr) {
    return (
      '<div class="fine">' +
      '<button class="lnk" data-act="' + fullAct + '" data-id="' + escapeHtml(id) + '" ' + (dataAttr || "") + ">全文</button>" +
      (extraHtml || "") +
      '<button class="lnk" data-act="' + menuAct + '" data-id="' + escapeHtml(id) + '" ' + (dataAttr || "") + ">更多操作</button>" +
      '<span class="grow"></span><span class="num">' + escapeHtml(infoText || "") + "</span></div>"
    );
  }

  function talkTurnsOf(c, nowSec, state) {
    var cached = state && state.detailCache && (state.detailCache["conv:" + c.id] || state.detailCache[c.id]);
    var rawTalk = (Array.isArray(c.talk) && c.talk.length ? c.talk : cached && cached.digest && cached.digest.talk) || [];
    if (!rawTalk.length && cached && (cached.userText || cached.assistantText)) {
      var tsSec = c.lastEventAt || nowSec;
      rawTalk = [];
      if (cached.userText) rawTalk.push(["u", tsSec, cached.userText]);
      if (cached.assistantText) rawTalk.push(["a", tsSec, cached.assistantText, ""]);
    }
    var ev = rawTalk.filter(function (e) { return e[1] <= nowSec; });
    var turns = [];
    for (var i = 0; i < ev.length; i++) {
      var e = ev[i];
      if (e[0] === "u") {
        turns.push({ k: e[1], q: e[2], a: [] });
      } else if (turns.length) {
        turns[turns.length - 1].a.push(e);
      }
    }
    return { turns: turns, cached: cached };
  }

  function renderTaskDetail(w, prepared, T, state) {
    var a = workAt(w, T, state);
    if (!a) return "";
    var isLive = Boolean(prepared.model && prepared.model.live);
    var ks = kidsOf(w, prepared, T, state);
    var lg = logAt(w, T, state);
    var top = lg.length ? lg[lg.length - 1] : null;
    var bad = whyBadText(a);
    var isBoss = w.role === "commander";
    var openStr = (state && state.open) || "";
    var showHead = !isBoss || (openStr.indexOf("side ") === 0 && !a.run);
    var cached = state && state.detailCache && (state.detailCache[w.key] || state.detailCache["task:" + a.r.id]);

    var h = "";
    if (showHead) {
      var statusCls = a.late ? "late" : bad ? "bad" : "soft";
      h += timelineLine(
        0,
        "<b>" + escapeHtml(isBoss ? w.title : w.name) + '</b> <span class="' + statusCls + '">' +
        (STATUS_LABELS[a.st] || a.st) + " · " + formatDuration(a.el) +
        (a.late ? "，超时 " + formatDuration(a.late) : "") + "</span>"
      );
    }

    if (a.st === "wait") {
      if (state && state.approve === w.key) {
        h += timelineLine(T, '<span class="gold">待批准</span> <button class="btn main" data-act="approve">批准</button>');
      } else {
        h += timelineLine(
          T,
          '<span class="gold">待批准</span> ' +
          (a.r.approvalSummary ? escapeHtml(a.r.approvalSummary) + " " : "") +
          (isLive ? '<button class="btn main" data-act="openTask" data-task-id="' + escapeHtml(a.r.id) + '">前往处理</button>' : '<button class="btn main" data-act="approve">批准</button>')
        );
      }
    }

    if (bad) {
      h += timelineLine(a.r.en, '<span class="' + (a.st === "limit" ? "late" : "bad") + '">' + escapeHtml(bad) + "</span>");
    }

    if (top) {
      h += timelineLine(top[0], escapeHtml(top[1]), "top");
    } else if (cached && cached.loading) {
      h += timelineLine(a.r.st, '<span class="soft">正在加载进展…</span>');
    } else if (cached && cached.resultText) {
      h += timelineLine(a.r.en || a.r.st, escapeHtml(cached.resultText), "top");
    } else if (a.r.excerpt) {
      h += timelineLine(a.r.st, escapeHtml(a.r.excerpt), "top");
    } else if (!bad) {
      h += timelineLine(a.r.st, '<span class="soft">' + (a.run ? "已启动，暂无进展" : "无结论") + "</span>");
    }

    if (isLive && Array.isArray(a.r.inbox) && a.r.inbox.length) {
      a.r.inbox.slice(-2).forEach(function (msg) {
        h += timelineLine(0, '<span class="soft">' + (msg.delivered_at ? "✓ 已查收" : "● 待查收") + "：</span>" + escapeHtml(msg.text || ""));
      });
    }

    if (isLive && a.r.partialPermissionDenied && a.r.permissionWarning) {
      h += timelineLine(
        0,
        '<span class="late">' + escapeHtml(a.r.permissionWarning) +
        '</span> <button class="lnk" data-act="openTaskPermissions" data-task-id="' + escapeHtml(a.r.id) + '">权限设置</button>'
      );
    }

    if (ks.length) {
      var exp = state && state.expanded;
      var sortedKids = ks.slice().sort(function (x, y) {
        var ax = workAt(x, T, state);
        var ay = workAt(y, T, state);
        return (ay.run ? 1 : 0) - (ax.run ? 1 : 0) || (ay.r.en || 0) - (ax.r.en || 0);
      });
      h += '<div class="crew">' + sortedKids.map(function (k) {
        var b = workAt(k, T, state);
        var kl = logAt(k, T, state);
        var lastLine = kl.length ? kl[kl.length - 1] : null;
        var g =
          b.st === "wait" ? "wait"
            : b.late ? "late"
            : b.run ? "run"
            : b.st === "completed" ? "done"
            : b.st === "cancelled" ? "off"
            : "bad";
        var isFull = Boolean(exp && exp.has(k.key));
        return (
          '<button class="tl1 old ' + (isFull ? "full" : "") + '" data-act="expand" data-id="' + escapeHtml(k.key) +
          '" data-tone="' + k.tone + '" data-cli="' + k.cli + '" aria-expanded="' + isFull + '">' +
          '<time class="g-' + g + '" title="' + (STATUS_LABELS[b.st] || b.st) + '">' + (STATUS_GLYPHS[g] || STATUS_GLYPHS.run) + "</time>" +
          '<div><span class="ask">' + escapeHtml(k.name) + ' <i class="num">' + formatDuration(b.el) + "</i></span>" +
          "<span>" + escapeHtml(whyBadText(b) || (lastLine && lastLine[1]) || (b.r && b.r.excerpt) || (b.run ? "暂无进展" : "")) + "</span></div></button>"
        );
      }).join("") + "</div>";
    } else if (a.run && lg.length > 1) {
      h += lg.slice(-3, -1).reverse().map(function (l) {
        return olderExpandableLine(w.key + l[0], l[0], "", l[1], state);
      }).join("");
    }

    var tokens = (w.b || []).filter(function (b) { return b[0] < T; }).reduce(function (n, b) { return n + b[1]; }, 0);
    var info =
      (a.n > 1 ? "第 " + a.n + " 轮 · " : "") +
      formatCompactCount(tokens) + " tokens" +
      (a.run && a.r.dl ? " · 预计 " + formatHM(a.r.dl) : "");
    var fullAct = isLive ? "openTask" : "say";
    return (
      '<div class="detail d2" data-tone="' + w.tone + '" data-cli="' + w.cli + '">' +
      h + renderDetailFooter(w.key, fullAct, "tmenu", "", info, 'data-task-id="' + escapeHtml(a.r.id) + '"') + "</div>"
    );
  }

  function renderConvDetail(c, prepared, T, state) {
    var isLive = Boolean(prepared.model && prepared.model.live);
    var res = talkTurnsOf(c, T, state);
    var ts = res.turns;
    var cached = res.cached;
    var t = ts.length ? ts[ts.length - 1] : null;
    var h = "";

    if (cached && cached.loading && !t) {
      h = timelineLine(0, '<span class="soft">正在读取最新对话…</span>');
      if (c.latestPrompt) {
        h += timelineLine(0, '<span class="ask">' + escapeHtml(c.latestPrompt) + "</span>");
      }
    } else if (!t) {
      if (c.latestPrompt) {
        h = timelineLine(0, '<span class="ask">' + escapeHtml(c.latestPrompt) + "</span>");
      } else {
        h = timelineLine(0, '<span class="soft">暂无对话</span>');
      }
    } else {
      var f = t.a[0];
      var l = t.a.length ? t.a[t.a.length - 1] : null;
      var openQ = l && l[3];
      if (t.a.length > 1) {
        h += timelineLine(l[1], escapeHtml(l[2]), "top");
      }
      if (openQ) {
        h += timelineLine(0, '<span class="gold">' + escapeHtml(openQ) + "</span>");
      }
      if (t.a.length > 1) {
        h += olderExpandableLine(c.id + t.k, t.k, t.q, f[2], state);
      } else {
        h += timelineLine(t.k, '<span class="ask">' + escapeHtml(t.q) + "</span>");
        h += f ? timelineLine(f[1], escapeHtml(f[2]), "top") : timelineLine(0, '<span class="soft">回复中</span>');
      }
      h += ts.slice(-3, -1).reverse().map(function (v) {
        var lastA = v.a.length ? v.a[v.a.length - 1] : null;
        return olderExpandableLine(c.id + v.k, v.k, v.q, lastA ? lastA[2] : "", state);
      }).join("");
    }

    var jumpBtn =
      '<button class="lnk" data-act="' + (isLive ? "openMember" : "jump") + '" data-id="' + escapeHtml(c.id) +
      '" data-session-key="' + escapeHtml(c.id) + '" data-member-key="' + escapeHtml(c.id) + '">跳到窗口</button>';
    var info = [
      c.share ? "周占比 " + c.share + "%" : "",
      c.cost ? "$" + c.cost.toFixed(0) : "",
    ].filter(Boolean).join(" · ");
    var fullAct = isLive ? "convFull" : "say";
    return (
      '<div class="detail d2" data-cli="' + c.cli + '">' +
      h + renderDetailFooter(c.id, fullAct, "cmenu", jumpBtn, info, 'data-session-key="' + escapeHtml(c.id) + '"') + "</div>"
    );
  }

  function renderRoundtableDetail(r, prepared, T, state) {
    var isLive = Boolean(prepared.model && prepared.model.live);
    var rtUi = prepared.model && prepared.model.roundtableUi;
    var activeTab = (isLive && rtUi && rtUi.tabs && rtUi.tabs[r.id]) || "discussion";
    var cached = state && state.detailCache && (state.detailCache["rt:" + r.id] || state.detailCache[r.id]);

    var effectiveR = r;
    if (cached && cached.digest) {
      effectiveR = Object.assign({}, r, {
        pts: Array.isArray(cached.digest.pts) && cached.digest.pts.length ? cached.digest.pts : r.pts,
        rounds: Array.isArray(cached.digest.rounds) && cached.digest.rounds.length ? cached.digest.rounds : r.rounds,
      });
    }

    var q = rtAt(effectiveR, T);
    var rdMap = (state && state.roundSel) || {};
    var maxAvailRound = q.n ? q.n.n : 1;
    var sel = Math.min(rdMap[effectiveR.id] || maxAvailRound, maxAvailRound);
    var rounds = Array.isArray(effectiveR.rounds) ? effectiveR.rounds : [];
    var n = rounds.find(function (v) { return v.n === sel; }) || null;
    var cur = !q.over && n === q.n;
    var open = Boolean(n) && (!cur || q.all);
    var exp = state && state.expanded;

    var tabsHtml = "";
    if (isLive) {
      var tabDefs = [
        ["discussion", "观点与结论"],
        ["evidence", "证据与实验"],
        ["cost", "费用"],
        ["participants", "成员"],
      ];
      tabsHtml =
        '<div class="rt-tabs">' +
        tabDefs.map(function (td) {
          return (
            '<button class="rt-tab' + (activeTab === td[0] ? " on" : "") + '" data-act="roundtableTab" data-rt-id="' +
            escapeHtml(r.id) + '" data-tab="' + td[0] + '">' + td[1] + "</button>"
          );
        }).join("") +
        "</div>";
    }

    var h = "";
    if (!isLive || activeTab === "discussion") {
      h += renderRtTimeline(effectiveR, sel, T);
      if (n) {
        var order = ["claude", "codex", "agy"];
        var sortedWho = q.who.slice().sort(function (x, y) { return order.indexOf(x) - order.indexOf(y); });
        h += sortedWho.map(function (k) {
          var t = n.at ? n.at[k] : null;
          var inRound = t != null && t <= T;
          var key = effectiveR.id + sel + k;
          var isFull = Boolean(exp && exp.has(key));
          var sayTxt = (n.say && n.say[k]) || "";
          var prevSay = sel >= 2 && rounds[sel - 2] && rounds[sel - 2].say ? rounds[sel - 2].say[k] || "" : "";
          var mainSpan = open
            ? escapeHtml(sayTxt || "未提交立场")
            : inRound
            ? '<span class="soft">已提交，' + formatHM(t) + "，本轮结束后公开</span>"
            : '<b class="hue">作答中</b>' + (n.st != null ? ' <span class="soft">' + formatDuration(T - n.st) + "</span>" : "");
          return (
            '<button class="tl1 old say2 ' + (isFull ? "full" : "") + '" data-cli="' + k + '" data-act="expand" data-id="' +
            escapeHtml(key) + '" aria-expanded="' + isFull + '"><time>' + renderLogo(k, 15) + '</time><div><span class="ask">' +
            mainSpan + "</span>" + (open || sel < 2 ? "" : "<span>上一轮：" + escapeHtml(prevSay) + "</span>") + "</div></button>"
          );
        }).join("");
      } else {
        h += timelineLine(0, '<span class="soft">准备议题</span>');
      }

      if (q.over) {
        var pts = Array.isArray(effectiveR.pts) ? effectiveR.pts : [];
        var lastWhy = rounds.length && rounds[rounds.length - 1].why ? rounds[rounds.length - 1].why : {};
        h += '<div class="crew"><div class="cap">结论 ' + pts.length + " 条" + (q.odd ? "，" + q.odd + " 项保留" : "，达成一致") + "</div>";
        h += pts.map(function (p) {
          var no = Object.entries(p[2] || {});
          var k = effectiveR.id + p[0];
          var isFull = Boolean(exp && exp.has(k));
          return (
            '<button class="tl1 old ' + (isFull ? "full" : "") + '" data-act="expand" data-id="' + escapeHtml(k) +
            '" aria-expanded="' + isFull + '"><time class="' + (no.length ? "g-late" : "g-done") + '">' +
            (no.length ? '<i class="kp"></i>' : STATUS_GLYPHS.done) + '</time><div><span class="ask">' +
            escapeHtml(p[1]) + "</span>" +
            no.map(function (pair) {
              var wCli = pair[0];
              var vote = pair[1];
              var reason = (lastWhy[wCli] && lastWhy[wCli][p[0]]) || "";
              return '<span><em data-cli="' + wCli + '">' + CLI_LABELS[wCli] + " " + (VOTE_LABELS[vote] || vote) + "</em> " + escapeHtml(reason) + "</span>";
            }).join("") +
            "</div></button>"
          );
        }).join("");
        h += "</div>";
      }
    } else if (activeTab === "evidence") {
      var exps = Array.isArray(r.experiments) ? r.experiments : [];
      var evs = Array.isArray(r.evidence) ? r.evidence : [];
      h += '<div class="rt-sub">';
      exps.forEach(function (ex) {
        h += "<div><b>" + escapeHtml(ex.id || "") + "</b> " + escapeHtml(ex.title || ex.whatToRun || "") + " (" + escapeHtml(ex.status || "") + ")</div>";
      });
      evs.forEach(function (ev) {
        h += "<div>" + escapeHtml(ev.label || ev.id || "") + "</div>";
      });
      if (!exps.length && !evs.length) {
        h += '<span class="dim">暂无实验或共享证据记录。</span>';
      }
      h += "</div>";
    } else if (activeTab === "cost") {
      h += '<div class="rt-sub">';
      h += "<div>合计：" + escapeHtml(r.costSummaryText || "未知") + "</div>";
      if (r.projectedNextRoundText) {
        h += "<div>下轮预估：" + escapeHtml(r.projectedNextRoundText) + "</div>";
      }
      (r.participants || []).forEach(function (pt) {
        h += "<div>" + escapeHtml(pt.participantId) + " (" + escapeHtml(CLI_LABELS[pt.cli] || pt.cli) + ")：" + escapeHtml(pt.costText || "未知") + "</div>";
      });
      h += "</div>";
    } else if (activeTab === "participants") {
      var parts = Array.isArray(r.participants) ? r.participants : [];
      var selPid =
        (rtUi && rtUi.selectedParticipants && rtUi.selectedParticipants[r.id]) ||
        (parts[0] && parts[0].participantId) ||
        "";
      var curPt = parts.find(function (pt) { return pt.participantId === selPid; }) || parts[0];
      h += '<div class="rt-sub"><div class="rt-pills">';
      parts.forEach(function (pt) {
        h +=
          '<button class="rt-tab' + (selPid === pt.participantId ? " on" : "") + '" data-act="roundtableSelectParticipant" data-rt-id="' +
          escapeHtml(r.id) + '" data-participant="' + escapeHtml(pt.participantId) + '">' +
          escapeHtml(pt.participantId + " · " + (pt.stateLabel || pt.state)) + "</button>";
      });
      h += "</div>";
      if (curPt) {
        h +=
          '<div class="rt-excerpt" data-cli="' + escapeHtml(curPt.cli) + '">' +
          "<div><b>" + escapeHtml(curPt.participantId) + "</b> (" + escapeHtml(CLI_LABELS[curPt.cli] || curPt.cli) +
          (curPt.isHost ? " · 主持" : "") + ") · " + escapeHtml(curPt.stateLabel || curPt.state) + "</div>" +
          (curPt.latestExcerpt ? "<p>" + escapeHtml(curPt.latestExcerpt) + "</p>" : '<p class="dim">暂无最新回复摘要。</p>') +
          (!q.over && !curPt.isHost && !curPt.detached
            ? '<button class="btn" style="margin-top:6px" data-act="roundtableDetach" data-rt-id="' + escapeHtml(r.id) +
              '" data-participant="' + escapeHtml(curPt.participantId) + '" data-task-id="' + escapeHtml(curPt.taskId || "") + '">分离成员</button>'
            : "") +
          "</div>";
      }
      h += "</div>";
    }

    var extraActs = "";
    if (isLive) {
      if (r.continuationCommand) {
        extraActs += '<button class="lnk" data-act="roundtableCopyCmd" data-cmd="' + escapeHtml(r.continuationCommand) + '">复制续跑命令</button>';
      }
      if (!q.over) {
        extraActs +=
          '<button class="lnk" data-act="roundtableComment" data-rt-id="' + escapeHtml(r.id) + '">轮间留言</button>' +
          '<button class="lnk" data-act="roundtableExtend" data-rt-id="' + escapeHtml(r.id) + '">延长上限</button>' +
          '<button class="lnk bad" data-act="roundtableStop" data-rt-id="' + escapeHtml(r.id) + '">停止圆桌</button>';
      }
    }

    var info = q.over && r.en != null
      ? formatHM(r.st) + "–" + formatHM(r.en) + "，" + formatDuration(r.en - r.st)
      : "已讨论 " + formatDuration(T - r.st);
    return (
      '<div class="detail d2">' + tabsHtml + h +
      renderDetailFooter(r.id, isLive ? "rtFull" : "say", "rmenu", extraActs, info, 'data-rt-id="' + escapeHtml(r.id) + '"') +
      "</div>"
    );
  }

  function renderDetailHtml(id, modelOrPrepared, nowSec, state) {
    var prepared = ensurePrepared(modelOrPrepared, nowSec, state);
    var T = resolveNowSec(prepared, nowSec);
    var st = state || {};
    var w = prepared.works[id];
    if (w) return renderTaskDetail(w, prepared, T, st);
    var c = prepared.convBy[id];
    if (c) return renderConvDetail(c, prepared, T, st);
    var r = prepared.rtBy[id];
    if (r) return renderRoundtableDetail(r, prepared, T, st);
    return "";
  }

  /* -------------------- Staged, Receipts, Forms & Banners -------------------- */

  function renderStagedAndReceiptsForTarget(id, prepared, state) {
    var isLive = Boolean(prepared.model && prepared.model.live);
    var html = "";

    if (isLive && prepared.staged.length) {
      prepared.staged.forEach(function (b) {
        if (b.targetKey !== id) return;
        if (b.status === "attached") {
          html +=
            '<div class="staged done">' +
            '<span class="grow cut"><b class="ok">✓ 已附</b> ' + escapeHtml(b.attachedReceiptText || b.targetLabel) + "</span>" +
            (b.canViewReceipt ? '<button class="lnk" data-act="viewReceipt" data-batch-id="' + escapeHtml(b.batchId) + '">查看</button>' : "") +
            (b.canViewReceipt ? '<button class="lnk" data-act="copyReceipt" data-batch-id="' + escapeHtml(b.batchId) + '">复制</button>' : "") +
            (b.canReverify ? '<button class="lnk" data-act="reverifyReceipt" data-batch-id="' + escapeHtml(b.batchId) + '">复核</button>' : "") +
            (b.canDismiss ? '<button class="lnk" data-act="dismissReceipt" data-batch-id="' + escapeHtml(b.batchId) + '">知道了</button>' : "") +
            "</div>";
        } else {
          var firstIt = b.items && b.items[0];
          var labelTxt = firstIt
            ? firstIt.sourceLabel + " " + firstIt.turnsText + (b.items.length > 1 ? " 等" + b.items.length + "项" : "")
            : b.targetLabel;
          html +=
            '<div class="staged">' +
            '<span class="grow cut"><b style="color:var(--codex)">' + escapeHtml(b.statusChipText || "待附") + "</b> " + escapeHtml(labelTxt) + "</span>" +
            (firstIt ? '<button class="lnk" data-act="previewItem" data-batch-id="' + escapeHtml(b.batchId) + '" data-target-key="' + escapeHtml(b.targetKey) + '" data-item-id="' + escapeHtml(firstIt.itemId) + '">预览</button>' : "") +
            (firstIt && firstIt.canModify ? '<button class="lnk" data-act="editItem" data-batch-id="' + escapeHtml(b.batchId) + '" data-target-key="' + escapeHtml(b.targetKey) + '" data-item-id="' + escapeHtml(firstIt.itemId) + '">修改</button>' : "") +
            (firstIt && firstIt.canModify ? '<button class="lnk" data-act="unstageItem" data-batch-id="' + escapeHtml(b.batchId) + '" data-target-key="' + escapeHtml(b.targetKey) + '" data-revision="' + (b.revision || 0) + '" data-item-id="' + escapeHtml(firstIt.itemId) + '">撤销</button>' : "") +
            (b.needsReconfirm ? '<button class="lnk" data-act="reconfirmBatch" data-batch-id="' + escapeHtml(b.batchId) + '" data-target-key="' + escapeHtml(b.targetKey) + '" data-revision="' + (b.revision || 0) + '">重新确认</button>' : "") +
            '<button class="lnk" data-act="goToTarget" data-target-key="' + escapeHtml(b.targetKey) + '">去发送</button>' +
            (b.canModify ? '<button class="lnk" data-act="unstageBatch" data-batch-id="' + escapeHtml(b.batchId) + '" data-target-key="' + escapeHtml(b.targetKey) + '" data-revision="' + (b.revision || 0) + '">全部撤回</button>' : "") +
            "</div>";
        }
      });
      return html;
    }

    var localStaged = state && Array.isArray(state.staged) ? state.staged : [];
    localStaged.filter(function (s) { return s.to === id; }).forEach(function (s) {
      var src = prepared.convBy[s.from];
      html +=
        '<div class="staged"><span class="grow"><b style="color:var(--codex)">待附</b> ' +
        escapeHtml(src ? src.title : s.from) + " 第 " + s.turn + " 轮</span>" +
        '<button class="lnk" data-act="say">预览</button>' +
        '<button class="lnk" data-act="say">修改</button>' +
        '<button class="lnk" data-act="unstage" data-id="' + escapeHtml(id) + '">撤销</button></div>';
    });
    return html;
  }

  function renderDemoInlineForm(prepared, state) {
    var f = state && state.form;
    if (!f) return "";
    var isRt = f.kind === "圆桌";
    var titles = { worker: "委派 Worker", Commander: "委派 Commander", "圆桌": "发起圆桌" };
    var fromConv = f.from ? prepared.convBy[f.from] : null;
    return (
      '<div class="detail form">' +
      '<div class="row"><h3 class="grow">' + (titles[f.kind] || "委派") + '</h3><button class="lnk" data-act="noform">取消</button></div>' +
      '<div class="row" style="margin-top:8px"><span class="soft">' + (isRt ? "参加" : "交给") + '</span><span class="seg">' +
      ["agy", "codex"].map(function (k) {
        return '<button data-act="to" data-id="' + k + '" class="' + (isRt || f.to === k ? "on" : "") + '">' + renderLogo(k, 13) + " " + CLI_LABELS[k] + "</button>";
      }).join("") + "</span>" +
      (isRt ? "" : '<span class="soft">预计</span><span class="seg"><button>30m</button><button class="on">1h</button><button>3h</button></span>') +
      "</div>" +
      '<textarea rows="3" aria-label="内容" placeholder="' + (isRt ? "讨论议题" : "任务内容") + '"></textarea>' +
      (fromConv ? '<div class="s soft" style="margin-top:6px">带上「' + escapeHtml(fromConv.title) + "」最近一轮</div>" : "") +
      '<div class="row acts"><button class="btn" data-act="say">选择任务书</button><span class="grow"></span><button class="btn main" data-act="submit">' +
      (isRt ? "发起" : "委派") + "</button></div></div>"
    );
  }

  function renderLiveDelegateFormFallback(card, model) {
    var form = model && model.openDelegateForm;
    if (!form || form.cardId !== card.id) return "";
    var roster = Array.isArray(model.delegateRoster) ? model.delegateRoster : [];
    return (
      '<div class="detail form">' +
      '<div class="row"><h3 class="grow">' + (form.mode === "commander" ? "委派 Commander" : "委派 Worker") +
      '</h3><button class="lnk" data-act="closeDelegateForm">取消</button></div>' +
      (form.errorMessage ? '<div class="loa-peek-err">' + escapeHtml(form.errorMessage) + "</div>" : "") +
      '<label class="loa-field-lbl">目标<select class="loa-field" data-act-change="delegateFormFieldChange" data-field="to">' +
      roster.map(function (r) {
        return '<option value="' + escapeHtml(r.canonical) + '"' + (form.to === r.canonical ? " selected" : "") + ">" + escapeHtml(r.label || r.canonical) + "</option>";
      }).join("") + "</select></label>" +
      '<label class="loa-field-lbl">任务说明<textarea class="loa-field" rows="3" data-draft-key="delegate:brief:' + escapeHtml(card.id) +
      '" data-draft-msg="delegateFormDraft" data-field="briefText" placeholder="任务内容">' + escapeHtml(form.briefText || "") + "</textarea></label>" +
      '<div class="row acts"><button class="btn" data-act="pickDelegateFile">选择任务书</button><span class="grow"></span>' +
      '<button class="btn main" data-act="submitDelegateForm" data-card-id="' + escapeHtml(card.id) + '">委派</button></div></div>'
    );
  }

  function renderBannersHtml(model, isLive) {
    var html = "";
    if (model.restartBannerText) {
      html +=
        '<div class="need bad-need" data-section="restart-banner">' +
        '<span class="grow">' + escapeHtml(model.restartBannerText) + "</span>" +
        '<button class="btn" data-act="restartExtensionHost">重启插件</button>' +
        '<button class="btn" data-act="openExtensionsView">扩展面板</button>' +
        "</div>";
    }
    if (model.paused) {
      html +=
        '<div class="need"><span class="grow">桥接已暂停，待附内容暂不发送</span>' +
        '<button class="btn main" data-act="' + (isLive ? "togglePause" : "pause") + '">恢复</button></div>';
    }
    return html;
  }

  function renderReadinessFallback(model) {
    var r = model.readiness || {};
    var clis = model.installedClis;
    return (
      '<div class="readiness" data-section="first-run-readiness">' +
      "<h3>还没有卡片</h3>" +
      '<p class="soft">确认运行环境后，新建卡片或直接启动终端。</p>' +
      '<div class="readiness-pills">' +
      '<span class="pill ' + (r.pythonOk === true ? "ok" : r.pythonOk === false ? "bad" : "") + '">' +
      escapeHtml(r.pythonOk === true ? "✓ Python " + (r.pythonVersion || "3.11+") : r.pythonOk === false ? "✗ Python 未就绪" : "… Python 检测中") +
      "</span>" +
      '<span class="pill ' + (r.coreStatus === "compatible" ? "ok" : r.coreStatus === "incompatible" ? "warn" : "") + '">' +
      escapeHtml(r.coreStatus === "compatible" ? "✓ Core " + (r.coreVersion || "就绪") : r.coreStatus === "incompatible" ? "⚠ Core 需重启插件" : "… Core 检测中") +
      "</span>" +
      (clis
        ? ["claude", "codex", "agy"].map(function (c) {
            return '<span class="pill ' + (clis[c] ? "ok" : "") + '">' + escapeHtml(CLI_LABELS[c] + (clis[c] ? " ✓" : " —")) + "</span>";
          }).join("")
        : '<span class="pill">CLI 检测中…</span>') +
      "</div>" +
      (r.pythonOk === false
        ? '<div class="need bad-need"><span class="grow">' + escapeHtml(r.pythonHelp || r.pythonError || "需要 Python 3.11+") +
          '</span><button class="btn" data-act="openPythonSettings">配置 Python</button></div>'
        : "") +
      '<div class="row">' +
      '<button class="lnk" data-act="runDoctor">环境诊断</button>' +
      '<button class="lnk" data-act="applyHooks">应用 Hooks</button>' +
      '<button class="lnk" data-act="installSkills">安装 Skills</button>' +
      "</div>" +
      '<div><button class="btn main" data-act="createCard">＋ 新卡片</button></div>' +
      "</div>"
    );
  }

  /* -------------------- Monitor Rendering & SVG Mounting -------------------- */

  function hasStagedForConv(convId, prepared, state) {
    if (prepared.model && prepared.model.live) {
      return prepared.staged.some(function (b) {
        return b.targetKey === convId || (b.items || []).some(function (it) { return it.sourceKey === convId; });
      });
    }
    return Boolean(state && Array.isArray(state.staged) && state.staged.some(function (s) {
      return s.from === convId || s.to === convId;
    }));
  }

  function computeScoreRows(card, prepared, T, state, geo, hiddenOut) {
    var win = resolveWindowHours(prepared, state);
    var T0 = T - win * HOUR_SEC;
    var rows = [];
    var push = function (kind, props) { rows.push(Object.assign({ kind: kind }, props)); };
    var cardDirect = directOf(card, prepared, T, state).filter(function (w) { return inWindow(w, prepared, T, state); });
    var cardCmds = cmdsOf(card, prepared, T, state).filter(function (w) { return inWindow(w, prepared, T, state); });
    var assignedWorkKeys = new Set();

    convsOf(card).forEach(function (v) {
      var d = cardDirect.filter(function (w) { return hostOf(w, card) === v; });
      var cs = cardCmds.filter(function (w) { return hostOf(w, card) === v; });
      d.forEach(function (w) { assignedWorkKeys.add(w.key); });
      cs.forEach(function (w) { assignedWorkKeys.add(w.key); });

      var hasBuckets = (v.b || []).some(function (b) { return b[0] + BUCKET_SEC > T0 && b[0] < T; });
      var hasAsks = (v.asks || []).some(function (q) { return q[0] > T0 && q[0] <= T; });
      var busy = d.length > 0 || cs.length > 0 || hasBuckets || hasAsks || Boolean(v.liveRunning);

      if (
        !busy &&
        !(state && state.idle) &&
        !v.fresh &&
        !isConvUnread(v) &&
        !(state && state.open === "mon " + v.id) &&
        !hasStagedForConv(v.id, prepared, state)
      ) {
        if (hiddenOut) hiddenOut.push(v);
        return;
      }

      push("main", { c: v, h: busy ? 76 : 46, low: !busy });
      if (d.length) push("tracks", { ws: d, owner: v, host: v });
      cs.sort(function (a, b) {
        var aa = workAt(a, T, state);
        var ab = workAt(b, T, state);
        return (ab.run ? 1 : 0) - (aa.run ? 1 : 0) || b.st - a.st;
      }).forEach(function (w) {
        var ks = kidsOf(w, prepared, T, state).filter(function (k) { return inWindow(k, prepared, T, state); });
        push("cmd", { w: w, h: 72, host: v });
        if (ks.length) push("tracks", { ws: ks, owner: w, host: v });
      });
    });

    // Guard for cards with tasks/commanders and zero conversations.
    var orphanDirect = cardDirect.filter(function (w) { return !assignedWorkKeys.has(w.key); });
    var orphanCmds = cardCmds.filter(function (w) { return !assignedWorkKeys.has(w.key); });
    if (orphanDirect.length) push("tracks", { ws: orphanDirect, owner: { cli: orphanDirect[0].cli }, host: null });
    orphanCmds.forEach(function (w) {
      var ks = kidsOf(w, prepared, T, state).filter(function (k) { return inWindow(k, prepared, T, state); });
      push("cmd", { w: w, h: 72, host: null });
      if (ks.length) push("tracks", { ws: ks, owner: w, host: null });
    });

    prepared.rts
      .filter(function (r) { return r.card === card.id && r.st <= T && (r.en == null || r.en > T0); })
      .sort(function (x, y) { return (rtLive(y, T) ? 1 : 0) - (rtLive(x, T) ? 1 : 0) || y.st - x.st; })
      .forEach(function (r) { push("rt", { r: r, h: rtLive(r, T) ? 88 : 52, lv: rtLive(r, T) }); });

    rows.forEach(function (r) {
      if (r.kind === "tracks") {
        r.h = Math.max(30, packWorkers(r.ws, prepared, T, win, geo, state) + 8);
      }
    });
    return rows;
  }

  function convStateHtml(c, prepared, T) {
    if (c.approvalPending) return '<b class="gold">待批准</b>';
    if (isConvUnread(c)) return '<b class="gold">未读回复</b>';
    if (isConvRunning(c, T)) return '<b class="hue">运行中</b>';
    if (isConvClosed(c, prepared, T)) return "已关闭";
    var q = lastConvActivity(c, T);
    if (q) return '<span data-live-ago data-at="' + q + '">' + formatDuration(T - q) + "</span>前";
    if (c.fresh) return "新建";
    return "空闲";
  }

  function cmdStateHtml(w, prepared, T, state) {
    var a = workAt(w, T, state);
    if (!a) return "";
    if (a.st === "wait") return '<b class="gold">待批准</b>';
    if (a.st === "waiting_user") return '<b class="gold">待处理</b>';
    if (a.st === "queued") return '<b class="soft">排队中</b>';
    if (a.run) {
      // Bug 4: active children -> 调度中, otherwise 执行中 (NEVER 等待子任务)
      var dispatching = kidsOf(w, prepared, T, state).some(function (k) {
        return Boolean(workAt(k, T, state)?.run);
      });
      return (
        '<b class="hue">' + (dispatching ? "调度中" : "执行中") +
        '</b> <span data-live-dur data-start="' + a.r.st + '">' + formatDuration(T - a.r.st) + "</span>"
      );
    }
    return STATUS_LABELS[a.st] || a.st;
  }

  function renderMonitorGutter(r, prepared, T, state, width) {
    var isLive = Boolean(prepared.model && prepared.model.live);
    if (r.kind === "main") {
      var c = r.c;
      return (
        '<div class="gut" role="button" tabindex="0" ' + (isLive ? "" : 'draggable="true" ') + 'data-conv="' + escapeHtml(c.id) +
        '" data-item="conv:' + escapeHtml(c.id) + '" data-act="conv" data-id="' + escapeHtml(c.id) +
        '" data-cli="' + c.cli + '" title="' + escapeHtml(c.title) + '">' +
        renderLogo(c.cli, 20) +
        '<div class="tx"><span class="t">' + escapeHtml(c.title) + '</span><span class="s">' +
        convStateHtml(c, prepared, T) + " · " + turnsAt(c, T) + " 轮</span></div></div>"
      );
    }
    if (r.kind === "cmd") {
      var w = r.w;
      var cmdTid = w.runs[w.runs.length - 1].id;
      return (
        '<div class="gut" role="button" tabindex="0" data-act="work" data-id="' + escapeHtml(w.key) +
        '" data-item="task:' + escapeHtml(cmdTid) + '" data-task-id="' + escapeHtml(cmdTid) + '" data-tone="' + w.tone +
        '" data-cli="' + w.cli + '" title="' + escapeHtml(w.title) + '">' +
        renderLogo(w.cli, 15).replace('data-cli="agy"', "") +
        '<div class="tx"><span class="t"><b>' + escapeHtml(w.code) + "</b> " + escapeHtml(w.name) +
        '</span><span class="s">' + cmdStateHtml(w, prepared, T, state) + "</span></div></div>"
      );
    }
    if (r.kind === "rt") {
      var rtSize = rtLive(r.r, T) ? (width < 470 ? 62 : 76) : (width < 470 ? 40 : 46);
      return (
        '<div class="gut" role="button" tabindex="0" data-act="rt" data-id="' + escapeHtml(r.r.id) +
        '" data-item="rt:' + escapeHtml(r.r.id) + '" data-drop-action="roundtable" data-rt-id="' + escapeHtml(r.r.id) +
        '" data-card-id="' + escapeHtml(r.r.card || "") + '" title="' + escapeHtml(r.r.title) + '">' +
        renderSeats(r.r, rtSize, T) +
        '<div class="tx"><span class="t">' + escapeHtml(rtName(r.r)) + '</span><span class="s">' +
        (rtLive(r.r, T) ? rtWaitSummary(r.r, T) : rtLineSummary(r.r, T)) + "</span></div></div>"
      );
    }
    if (r.owner && r.owner.key) {
      return '<div class="gut" data-tone="' + r.owner.tone + '" data-cli="' + r.owner.cli + '"><div class="tx"><span class="hd">' + renderTallySummary(r.ws, T, state) + "</span></div></div>";
    }
    return '<div class="gut" data-cli="' + r.ws[0].cli + '"><div class="tx"><span class="hd"><span class="soft">直派</span>' + renderTallySummary(r.ws, T, state) + "</span></div></div>";
  }

  function renderNeedRow(n, state, isLive) {
    var target = n.c || n.w;
    var act = n.c ? "gotoc" : "goto";
    var id = n.c ? n.c.id : n.w.key;
    var isFrozenApprove = state && n.w && state.approve === n.w.key;
    var taskId = n.w ? n.w.runs[n.w.runs.length - 1].id : "";
    var rightBtn;
    if (n.ok) {
      var rightAct = isFrozenApprove ? "approve" : (isLive ? "focusApproval" : act);
      var rightAttr = n.c
        ? 'data-session-key="' + escapeHtml(n.c.id) + '"'
        : 'data-task-id="' + escapeHtml(taskId) + '"';
      rightBtn =
        '<button class="btn main" data-act="' + rightAct + '" data-id="' + escapeHtml(id) + '" ' + rightAttr + ">" +
        (isFrozenApprove ? "批准" : "去处理") + "</button>";
    } else if (n.isOverdue) {
      rightBtn = '<span class="late num" data-live-late data-dl="' + (n.w.runs[n.w.runs.length - 1].dl || 0) + '">超 ' + formatDuration(n.late).replace(" ", "") + "</span>";
    } else {
      rightBtn =
        '<button class="btn" data-act="' + (n.c ? "readc" : "seen") + '" data-id="' + escapeHtml(id) + '"' +
        (n.w ? ' data-task-id="' + escapeHtml(taskId) + '"' : "") + ">标为已读</button>";
    }
    return (
      '<div class="need">' +
      '<button data-act="' + act + '" data-id="' + escapeHtml(id) + '"' +
      (n.w ? ' data-task-id="' + escapeHtml(taskId) + '"' : "") + ">" +
      renderLogo(target.cli, 14) +
      '<span class="what">' + escapeHtml(n.what) + "</span>" +
      '<span class="cut">' + escapeHtml(n.txt) + "</span>" +
      "</button>" + rightBtn + "</div>"
    );
  }

  function renderQuotaStrip(prepared) {
    var m = prepared.model;
    var list = prepared.quota || [];
    if (!list.length || m.quotaUnavailable) {
      return '<div class="quota-empty">' + escapeHtml(m.quotaError || "暂无额度快照") + "</div>";
    }
    var dataNow = prepared.dataNow;
    return (
      '<div class="quota">' +
      list.map(function (q) {
        if (q.available === false || q.used == null || q.reset == null) {
          return (
            '<div class="q" data-cli="' + escapeHtml(q.cli) + '"><div class="top"><b>' +
            renderLogo(q.cli, 14) + " " + escapeHtml(q.name) +
            ' <span class="soft" style="font-weight:400">7d</span></b><span class="dim">暂无</span></div></div>'
          );
        }
        var left = Math.max(60, q.reset - dataNow);
        var el = Math.max(0.1, Math.min(100, 100 * (1 - left / (7 * DAY_SEC))));
        var days = Math.max(0.01, left / DAY_SEC);
        var proj = q.out && q.out < q.reset ? 100 : Math.min(100, (q.used / el) * 100);
        var out =
          q.out && q.out < q.reset
            ? q.out
            : q.used > el
            ? dataNow + (100 - q.used) / (q.used / (7 * DAY_SEC - left))
            : 0;
        var lf = formatQuotaLeft(left);
        var usedPct = Math.round(q.used);
        return (
          '<div class="q" data-cli="' + escapeHtml(q.cli) + '">' +
          '<div class="top"><b>' + renderLogo(q.cli, 14) + " " + escapeHtml(q.name) +
          ' <span class="soft" style="font-weight:400">7d</span></b><span class="num"><strong>' + usedPct + "%</strong></span></div>" +
          '<div class="meter" role="img" aria-label="已用 ' + usedPct + "%，周期已过 " + Math.round(el) +
          "%，按现在的速度到刷新时约 " + Math.round(proj) + '%" title="圆点：已用 ' + usedPct + "%\n虚线：周期已过 " +
          Math.round(el) + "%\n浅色：按现在的速度，到刷新时约 " + Math.round(proj) + '%">' +
          '<s class="' + (out ? "over" : "") + '" style="width:' + proj + '%"></s>' +
          '<i style="width:' + q.used + '%"></i>' +
          '<u style="left:' + el + '%"></u>' +
          '<em style="left:' + q.used + '%"></em></div>' +
          '<div class="say"><span class="' + (out ? "late" : "") + '" title="' +
          (out ? "预计 " + formatMD(out) + " " + formatHM(out) + " 用完" : "") + '">' +
          (out ? formatQuotaLeft(out - dataNow) + "后用完" : "用量安全") +
          '</span><span class="num">剩 ' + lf + "</span></div>" +
          '<div class="say dim"><span class="num">日均可用 ' + ((100 - q.used) / days).toFixed(1) + "%</span>" +
          (q.h5 != null && q.h5r && q.h5r > dataNow
            ? '<span class="num" title="' + formatHM(q.h5r) + ' 重置">5h ' + Math.round(q.h5) + "%</span>"
            : "") +
          "</div></div>"
        );
      }).join("") +
      "</div>"
    );
  }

  function renderFoldedMonitorSummary(card, prepared, T, state) {
    var a = convsOf(card).filter(function (v) { return isConvRunning(v, T); }).map(function (v) { return renderLogo(v.cli, 14); });
    var cs = cmdsOf(card, prepared, T, state).filter(function (w) { return Boolean(workAt(w, T, state)?.run); }).map(function (w) {
      return '<b data-cli="' + w.cli + '" data-tone="' + w.tone + '" class="hue">' + escapeHtml(w.code) + "</b>";
    });
    var o = a.concat(cs);
    return o.length ? o.join(" ") + " 运行中" : "无运行任务";
  }

  function renderMonitor(model, nowSec, state) {
    var prepared = ensurePrepared(model, nowSec, state);
    var m = prepared.model;
    var isLive = Boolean(m.live);
    var T = resolveNowSec(prepared, nowSec);
    var st = state || {};
    var win = resolveWindowHours(prepared, st);
    var width = Number(st.width) > 0 ? Number(st.width) : 560;
    var geo = computeGeometry(width);

    var needs = computeNeeds(prepared, T, st);
    var sum = computeRunningSummary(prepared, T, st);
    var parts = [
      sum.conversations && sum.conversations + " 个对话",
      sum.commanders && sum.commanders + " 个 Commander",
      sum.workers && sum.workers + " 个 worker",
      sum.roundtables && sum.roundtables + " 场圆桌",
    ].filter(Boolean);

    var headline = parts.length
      ? parts.join("、") + (/r$/.test(parts[parts.length - 1]) ? " " : "") + "运行中"
      : "无运行任务";
    var subParts = [];
    if (sum.overdue) subParts.push(sum.overdue + " 个超时");
    if (!needs.length) subParts.push("无未读回复");

    var toolsHtml =
      '<div class="tools">' +
      renderIconButton("side", "打开侧栏", isLive ? "openSidebar" : "say") +
      renderIconButton("gear", "设置", isLive ? "openSettings" : "say") +
      renderIconButton("more", "更多", isLive ? "openOverflowMenu" : "mmore") +
      "</div>";

    var leadHtml =
      '<div class="lead">' + toolsHtml +
      "<h1>" + headline + (subParts.length ? "，<span>" + subParts.join("，") + "</span>" : "") + "</h1>" +
      needs.slice(0, 3).map(function (n) { return renderNeedRow(n, st, isLive); }).join("") +
      (needs.length > 3 ? '<div class="dim" style="margin-top:6px">还有 ' + (needs.length - 3) + " 条</div>" : "") +
      renderBannersHtml(m, isLive) +
      "</div>";

    var quotaHtml = renderQuotaStrip(prepared);
    var tick = computeTicks(T, win, geo);
    var tickSpans = tick
      .filter(function (t) { return Math.abs(timeToX(t, T, win, geo) - geo.XN) > 42; })
      .map(function (t) {
        return '<span class="num" style="left:' + timeToX(t, T, win, geo) + 'px">' + formatHM(t) + "</span>";
      })
      .join("");

    var axisHtml =
      '<div class="axis"><div class="seg">' +
      [3, 8, 24].map(function (v) {
        return '<button data-act="win" data-id="' + v + '" data-hours="' + v + '" class="' + (win === v ? "on" : "") + '">' + v + "h</button>";
      }).join("") +
      "</div>" + tickSpans + '<span class="now num" style="left:' + geo.XN + 'px">' + formatHM(T) + "</span></div>";

    var plans = {};
    var hid = [];
    var gone = 0;
    var showCards = prepared.mcards.filter(function (c) {
      plans[c.id] = computeScoreRows(c, prepared, T, st, geo, hid);
      var hasForm = (st.form && st.form.p === "mon" && st.form.id === c.id) || (isLive && m.openDelegateForm && m.openDelegateForm.cardId === c.id && m.openDelegateForm.surface === "monitor");
      var on = plans[c.id].length > 0 || Boolean(hasForm);
      if (!on) gone++;
      return on;
    });

    var cardsHtml = "";
    if (!showCards.length) {
      cardsHtml += '<div class="older">最近 ' + win + " 小时无活动</div>";
    }

    var monFolds = (st.fold && st.fold.mon) || {};
    showCards.forEach(function (c) {
      var folded = Boolean(monFolds[c.id]);
      var runCount =
        prepared.worksList.filter(function (w) { return w.card === c.id && Boolean(workAt(w, T, st)?.run); }).length +
        convsOf(c).filter(function (v) { return isConvRunning(v, T); }).length +
        prepared.rts.filter(function (r) { return r.card === c.id && rtLive(r, T); }).length;

      cardsHtml +=
        '<section class="score" data-score="' + escapeHtml(c.id) + '"><div class="cardname">' +
        '<button class="fold" data-act="fold" data-id="mon ' + escapeHtml(c.id) + '" aria-expanded="' + (!folded) + '">' +
        '<span class="dim">' + (folded ? "▸" : "▾") + '</span><h2 class="cut">' + escapeHtml(c.name) + "</h2>" +
        '<span class="soft num">' + (runCount ? runCount + " 运行" : "空闲") + "</span></button>" +
        (!c.isLoose ? '<span class="acts">' + renderIconButton("plus", "新建对话、委派、圆桌、备注", "menu", c.id, "", 'data-card-id="' + escapeHtml(c.id) + '"') + "</span>" : "") +
        "</div>";

      if (st.form && st.form.p === "mon" && st.form.id === c.id) {
        cardsHtml += renderDemoInlineForm(prepared, st);
      } else if (isLive && m.openDelegateForm && m.openDelegateForm.cardId === c.id && m.openDelegateForm.surface === "monitor") {
        cardsHtml += typeof st.renderDelegateFormHtml === "function"
          ? st.renderDelegateFormHtml(c, m)
          : renderLiveDelegateFormFallback(c, m);
      }

      if (folded) {
        cardsHtml += '<div class="lane flat part" data-row="0"><div class="gut"><span class="s">' + renderFoldedMonitorSummary(c, prepared, T, st) + "</span></div></div>";
      } else {
        var rows = plans[c.id];
        var voiceOpen = false;
        rows.forEach(function (r, idx) {
          var id = (r.c && r.c.id) || (r.w && r.w.key) || (r.r && r.r.id) || "";
          var isOwnVoice = !r.host && (r.kind === "main" || r.kind === "rt");
          if (isOwnVoice) {
            cardsHtml += (voiceOpen ? "</div>" : "") + '<div class="voice ' + (r.kind === "rt" ? "table" : "") + '">';
            voiceOpen = true;
          }
          cardsHtml +=
            '<div class="lane k-' + r.kind + (r.low ? " low" : "") + (r.lv ? " lv" : "") + '" ' +
            (r.c ? 'data-cli="' + r.c.cli + '"' : "") + ' data-row="' + idx + '" style="height:' + r.h + 'px">' +
            renderMonitorGutter(r, prepared, T, st, width) + "</div>";

          if (id) {
            cardsHtml += renderStagedAndReceiptsForTarget(id, prepared, st);
          }
          var openStr = st.open || "";
          var isRowOpen =
            openStr.indexOf("mon ") === 0 &&
            (openStr === "mon " + id || (r.ws && r.ws.some(function (w) { return openStr === "mon " + w.key; })));
          if (isRowOpen) {
            cardsHtml += renderDetailHtml(openStr.slice(4), prepared, T, st);
          }
        });
        if (voiceOpen) cardsHtml += "</div>";
      }
      cardsHtml += "</section>";
    });

    var oldCount = prepared.worksList.filter(function (w) {
      return Boolean(workAt(w, T, st)) && !inWindow(w, prepared, T, st);
    }).length;
    var olderHtml =
      '<div class="older">' +
      (hid.length || st.idle
        ? '<button data-act="idle">' + (st.idle ? "隐藏无活动对话" : "已隐藏 " + hid.length + " 个 " + win + "h 内无活动的对话" + (gone ? "，含 " + gone + " 张卡片" : "")) + "</button>"
        : "") +
      (oldCount && win < 24
        ? '<button data-act="win" data-id="24" data-hours="24">更早结束 ' + oldCount + " 个任务，切换到 24h</button>"
        : "") +
      "</div>";

    var isSlim = width < 470;
    return (
      '<div class="score-mon' + (isSlim ? " slim" : "") + '" data-render-width="' + width + '" style="--g:' + geo.G + 'px">' +
      leadHtml + quotaHtml + axisHtml + cardsHtml + olderHtml +
      "</div>"
    );
  }

  /**
   * Measure mounted lanes inside `monEl` and append/update SVG overlays.
   */
  function drawMonitorSvgs(monEl, modelOrPrepared, nowSec, state) {
    if (!monEl) return;
    var prepared = ensurePrepared(modelOrPrepared, nowSec, state);
    var T = resolveNowSec(prepared, nowSec);
    var st = state || {};
    var win = resolveWindowHours(prepared, st);

    var actualW = monEl.clientWidth || Number(st.width) || 560;
    var geo = computeGeometry(actualW);
    var wrapEl = monEl.querySelector(".score-mon");
    var isSlim = actualW < 470;

    monEl.classList.toggle("slim", isSlim);
    monEl.style.setProperty("--g", geo.G + "px");
    if (wrapEl) {
      wrapEl.classList.toggle("slim", isSlim);
      wrapEl.style.setProperty("--g", geo.G + "px");
    }

    // Re-sync sticky axis ticks if actual mounted width differs from pre-render estimate.
    var tick = computeTicks(T, win, geo);
    var axisEl = monEl.querySelector(".axis");
    var renderedW = wrapEl ? Number(wrapEl.getAttribute("data-render-width") || actualW) : actualW;
    var widthChanged = Math.abs(actualW - renderedW) > 1;

    if (axisEl && widthChanged) {
      var segEl = axisEl.querySelector(".seg");
      var tickSpans = tick
        .filter(function (t) { return Math.abs(timeToX(t, T, win, geo) - geo.XN) > 42; })
        .map(function (t) {
          return '<span class="num" style="left:' + timeToX(t, T, win, geo) + 'px">' + formatHM(t) + "</span>";
        })
        .join("");
      axisEl.innerHTML = (segEl ? segEl.outerHTML : "") + tickSpans + '<span class="now num" style="left:' + geo.XN + 'px">' + formatHM(T) + "</span>";
    }
    if (wrapEl && widthChanged) {
      wrapEl.setAttribute("data-render-width", String(actualW));
    }

    var monFolds = (st.fold && st.fold.mon) || {};
    var sections = monEl.querySelectorAll("[data-score]");

    for (var si = 0; si < sections.length; si++) {
      var sec = sections[si];
      var cardId = sec.getAttribute("data-score");
      var card = prepared.mcards.find(function (c) { return c.id === cardId; });
      if (!card) continue;

      // Remove previous overlay so drawMonitorSvgs is strictly idempotent.
      var prevSvgs = sec.querySelectorAll(":scope > svg");
      for (var pi = 0; pi < prevSvgs.length; pi++) {
        prevSvgs[pi].remove();
      }

      var folded = Boolean(monFolds[cardId]);
      var rows = folded ? null : computeScoreRows(card, prepared, T, st, geo);
      var rowEls = Array.prototype.slice.call(sec.querySelectorAll("[data-row]"));

      if (rows && widthChanged) {
        rows.forEach(function (r, idx) {
          if (r.kind === "tracks" && rowEls[idx]) {
            rowEls[idx].style.height = r.h + "px";
          }
        });
      }

      var HT = sec.offsetHeight;
      var s =
        '<svg width="' + (geo.X0 + geo.LW + 10) + '" height="' + HT + '" aria-hidden="false">' +
        '<defs><pattern id="hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">' +
        '<rect width="2.4" height="6" fill="var(--late)" fill-opacity=".75"/></pattern></defs>';

      var top0 = 30;
      tick.forEach(function (t) {
        s += '<path class="gridl" d="M' + timeToX(t, T, win, geo) + " " + top0 + "V" + HT + '"/>';
      });

      if (!rows) {
        if (rowEls[0]) {
          var y0 = rowEls[0].offsetTop;
          s += convsOf(card).slice().reverse().map(function (b) {
            return '<g class="part" data-cli="' + b.cli + '">' + renderCurveArea(b.b, 0, null, y0 + 2, 17, "", T, win, geo) + "</g>";
          }).join("");
          var trackIdx = 0;
          var dd = directOf(card, prepared, T, st).filter(function (w) { return inWindow(w, prepared, T, st); });
          if (dd.length) {
            s += dd.map(function (q) {
              var z = workAt(q, T, st);
              var u = Math.max(geo.X0, timeToX(q.st, T, win, geo));
              return '<rect data-cli="' + q.cli + '" x="' + u + '" y="' + (y0 + 23) + '" width="' +
                Math.max(2, timeToX(z.run ? T : z.r.en, T, win, geo) - u) + '" height="3" fill="var(--c)" fill-opacity="' + (z.run ? 1 : 0.55) + '"/>';
            }).join("");
            trackIdx = 1;
          }
          cmdsOf(card, prepared, T, st).filter(function (w) { return inWindow(w, prepared, T, st); }).slice(0, 3).forEach(function (w) {
            var a = workAt(w, T, st);
            var x1 = Math.max(geo.X0, timeToX(w.st, T, win, geo));
            var x2 = timeToX(a.run ? T : a.r.en, T, win, geo);
            var yy = y0 + 23 + trackIdx++ * 5;
            s += '<g data-cli="' + w.cli + '" data-tone="' + w.tone + '"><rect x="' + x1 + '" y="' + yy + '" width="' +
              Math.max(2, x2 - x1) + '" height="3" fill="var(--c)" fill-opacity=".3"/>' +
              kidsOf(w, prepared, T, st).filter(function (k) { return inWindow(k, prepared, T, st); }).map(function (q) {
                var z = workAt(q, T, st);
                var u = Math.max(geo.X0, timeToX(q.st, T, win, geo));
                return '<rect x="' + u + '" y="' + yy + '" width="' + Math.max(2, timeToX(z.run ? T : z.r.en, T, win, geo) - u) + '" height="3" fill="var(--c)" fill-opacity=".75"/>';
              }).join("") +
              (a.run ? '<circle class="live" cx="' + geo.XN + '" cy="' + (yy + 1.5) + '" r="3"/>' : "") + "</g>";
          });
        }
      } else {
        var pos = rows.map(function (r, idx) {
          return Object.assign({}, r, { y: rowEls[idx] ? rowEls[idx].offsetTop : 0 });
        });
        var findHostPos = function (r) {
          if (!r.host) return null;
          return pos.find(function (p) { return p.kind === "main" && p.c === r.host; }) || null;
        };
        var baseOf = function (r) {
          var hp = findHostPos(r);
          return hp ? hp.y + hp.h - 12 : r.y;
        };
        var RX = 22;

        // Left dispatch rails
        pos.filter(function (p) { return p.kind === "main"; }).forEach(function (p) {
          var own = pos.filter(function (r) { return r.host === p.c && (r.kind === "cmd" || r.owner === p.c); });
          if (!own.length) return;
          var yc = function (r) { return r.y + 16; };
          s += '<g data-cli="' + p.c.cli + '"><path class="rail" d="M' + RX + " " + (p.y + 36) + "V" + (yc(own[own.length - 1]) - 8) + '"/>' +
            own.map(function (r) {
              return '<path class="rail" d="M' + RX + " " + (yc(r) - 9) + "q0 9 9 9H" + (r.kind === "cmd" ? 39 : 37) + '"/>';
            }).join("") + "</g>";
        });

        // Dispatch links first so blocks sit cleanly above them
        pos.forEach(function (r) {
          if (r.kind === "cmd" && r.host) {
            var xRaw = timeToX(r.w.st, T, win, geo);
            var x = Math.max(geo.X0, xRaw);
            if (xRaw >= geo.X0) {
              s +=
                '<g class="part" data-part="' + escapeHtml(r.w.key) + '" data-cli="' + r.host.cli + '">' +
                '<path class="link' + (xRaw < geo.X0 ? " off" : "") + '" d="M' + x + " " + baseOf(r) +
                "V" + (r.y + r.h - 9 - 6) + "q0 6 6 6H" + Math.max(x + 6, x + 8) + '"/></g>';
            }
          }
          if (r.kind === "tracks") {
            var ownCmd = pos.find(function (p) { return p.w && p.w === r.owner; });
            var by = ownCmd ? ownCmd.y + ownCmd.h - 9 : baseOf(r);
            var ownerCli = r.owner && r.owner.cli ? r.owner.cli : r.ws[0].cli;
            var ownerKey = (r.owner && r.owner.key) || "";
            r.ws.forEach(function (w) {
              var x0w = timeToX(w.st, T, win, geo);
              var xw = Math.max(geo.X0, x0w);
              var yw = r.y + 4 + w._layout.y;
              s +=
                '<g class="part" data-part="' + escapeHtml(w.key) + '" data-up="' + escapeHtml(ownerKey) +
                '" data-tone="' + w.tone + '" data-cli="' + ownerCli + '">' +
                (x0w < geo.X0 ? "" : '<path class="link" style="stroke-opacity:.38" d="M' + xw + " " + by + "V" + (yw + w._layout.h) + '"/>') +
                (w._layout.a.run ? "" : '<path class="link back" d="M' + w._layout.x2 + " " + yw + "V" + by + 'm-3 5l3 -5l3 5"/>') +
                "</g>";
            });
          }
        });

        var usedRest = {};
        pos.forEach(function (r) {
          if (r.kind === "main") {
            var busy = !r.low;
            var y = r.y + (busy ? 6 : 8);
            var h = r.h - 18;
            var run = isConvRunning(r.c, T);
            var yb = y + h;
            s += '<g class="part" data-part="' + escapeHtml(r.c.id) + '" data-cli="' + r.c.cli + '">' + renderCurveArea(r.c.b, 0, null, y, h, "", T, win, geo);
            (r.c.asks || []).filter(function (a) { return a[0] <= T && a[0] > T - win * HOUR_SEC; }).forEach(function (a) {
              var ax = timeToX(a[0], T, win, geo);
              s +=
                "<g><title>" + formatHM(a[0]) + " 你问：" + escapeHtml(a[1]) + "</title>" +
                '<rect x="' + (ax - 3) + '" y="' + (yb - 2) + '" width="6" height="10" fill="transparent" style="pointer-events:auto"/>' +
                '<path class="ask" d="M' + ax + " " + (yb + 1) + 'v5"/></g>';
            });
            if (run) {
              s += renderLiveEdge(r.c, yb - 4, r.y + 36, prepared, T, geo, st);
            } else {
              var rest = restOf(r.c, usedRest, prepared, T);
              if (rest) s += renderInstrumentSvg(rest, geo.XN + 9, r.y + 36, 48);
            }
            s += "</g>";
          } else if (r.kind === "cmd") {
            var w = r.w;
            var a = workAt(w, T, st);
            var cy = r.y + 7;
            var ch = r.h - 16;
            var x1 = Math.max(geo.X0, timeToX(w.st, T, win, geo));
            var x2 = timeToX(a.run ? T : a.r.en, T, win, geo);
            var cmdRunId = a && a.r ? a.r.id : "";
            s +=
              '<g class="part ' + (a.st === "wait" ? "wait" : "") + '" data-part="' + escapeHtml(w.key) +
              '" data-tone="' + w.tone + '" data-cli="' + w.cli + '"><g data-act="work" data-id="' + escapeHtml(w.key) +
              (cmdRunId ? '" data-item="task:' + escapeHtml(cmdRunId) + '" data-task-id="' + escapeHtml(cmdRunId) : "") + '">' +
              '<rect class="span" x="' + x1 + '" y="' + cy + '" width="' + Math.max(3, x2 - x1) + '" height="' + ch + '" rx="4"/>' +
              renderCurveArea(w.b, w.st, a.run ? null : a.r.en, cy + 3, ch - 3, "", T, win, geo) + "</g>";
            w.runs.filter(function (q) { return q.st <= T; }).slice(1).forEach(function (q, idx) {
              var qx = timeToX(q.st, T, win, geo);
              if (qx > geo.X0) {
                s +=
                  '<path d="M' + qx + " " + cy + "v" + ch + '" stroke="var(--ink)" stroke-dasharray="2 2" stroke-opacity=".7"/>' +
                  '<text class="lbl out" x="' + (qx + 4) + '" y="' + (cy + 11) + '">第 ' + (idx + 2) + " 轮</text>";
              }
            });
            s += a.run
              ? renderLiveEdge(w, cy + ch / 2, cy + ch / 2 + 4, prepared, T, geo, st)
              : '<rect class="end" x="' + (x2 - 2.5) + '" y="' + cy + '" width="2.5" height="' + ch + '" rx="1"/>';
            s += "</g>";
          } else if (r.kind === "tracks") {
            var upKey = (r.owner && r.owner.key) || "";
            r.ws.forEach(function (w) {
              s += '<g class="part" data-part="' + escapeHtml(w.key) + '" data-up="' + escapeHtml(upKey) + '">' +
                renderWorkerBlock(w, r.y + 4 + w._layout.y, prepared, T, geo, st) + "</g>";
            });
          } else if (r.kind === "rt") {
            var R = r.r;
            var rxFn = function (t) { return Math.max(geo.X0, timeToX(t, T, win, geo)); };
            var rEnd = rtEndSec(R, T);
            var endPos = rxFn(Math.min(T, rEnd));
            var leftSide = endPos > geo.X0 + geo.LW * 0.55;
            var rq = rtAt(R, T);
            s +=
              '<g class="part" data-part="' + escapeHtml(R.id) + '" data-act="rt" data-id="' + escapeHtml(R.id) + '" data-item="rt:' + escapeHtml(R.id) + '">' +
              '<rect x="' + rxFn(R.st) + '" y="' + r.y + '" width="' + Math.max(12, rxFn(rEnd) - rxFn(R.st)) + '" height="' + r.h + '" fill="transparent"/>' +
              renderRtCurves(R, rxFn, r.y + (r.lv ? 16 : 10), r.lv ? 56 : 30, T, false) +
              (r.lv
                ? rq.n
                  ? '<text class="rate" x="' + (geo.XN + 8) + '" y="' + (r.y + 48) + '" style="fill:var(--ink)">R' + rq.n.n + "</text>"
                  : ""
                : '<text class="lbl out" x="' + (leftSide ? rxFn(R.st) - 7 : endPos + 8) + '" y="' + (r.y + 30) + '"' +
                  (leftSide ? ' text-anchor="end"' : "") + ">" + (R.en != null ? formatDuration(R.en - R.st) : "") + "</text>") +
              "</g>";
          }
        });

        // Dashed handoff arcs for staged batches
        if (prepared.model && prepared.model.live) {
          prepared.staged.forEach(function (b) {
            if (b.status === "attached" || !b.items || !b.items.length) return;
            var dstPos = pos.find(function (p) { return p.c && p.c.id === b.targetKey; });
            if (!dstPos) return;
            var srcPos = pos.find(function (p) { return p.c && p.c.id === b.items[0].sourceKey; });
            var y2 = dstPos.y + dstPos.h / 2;
            var y1 = srcPos ? srcPos.y + srcPos.h / 2 : top0;
            s += '<path d="M' + (geo.XN + 4) + " " + y1 + "C" + (geo.XN + 46) + " " + y1 + " " + (geo.XN + 46) + " " + y2 + " " + (geo.XN + 6) + " " + y2 + 'm6 -4l-6 4l6 4" fill="none" stroke="var(--codex)" stroke-width="1.8" stroke-dasharray="4 3"/>';
          });
        } else if (st.staged) {
          st.staged.forEach(function (k) {
            var aPos = pos.find(function (p) { return p.c && p.c.id === k.from; });
            var bPos = pos.find(function (p) { return p.c && p.c.id === k.to; });
            if (bPos) {
              var y2 = bPos.y + bPos.h / 2;
              var y1 = aPos ? aPos.y + aPos.h / 2 : top0;
              s += '<path d="M' + (geo.XN + 4) + " " + y1 + "C" + (geo.XN + 46) + " " + y1 + " " + (geo.XN + 46) + " " + y2 + " " + (geo.XN + 6) + " " + y2 + 'm6 -4l-6 4l6 4" fill="none" stroke="var(--codex)" stroke-width="1.8" stroke-dasharray="4 3"/>';
            }
          });
        }
      }

      s += '<path class="nowl" data-ht="' + HT + '" d="M' + geo.XN + " 26V" + HT + '"/></svg>';
      sec.insertAdjacentHTML("beforeend", s);
    }
  }

  /* -------------------- Sidebar Rendering -------------------- */

  function isSideFolded(card, state) {
    var sideFolds = state && state.fold && state.fold.side;
    if (sideFolds && typeof sideFolds[card.id] === "boolean") {
      return sideFolds[card.id];
    }
    return Boolean(card.collapsed);
  }

  function renderBeads(ws, full, prepared, T, state) {
    return ws.slice().sort(function (a, b) {
      var aa = workAt(a, T, state);
      var ab = workAt(b, T, state);
      return (ab.run ? 1 : 0) - (aa.run ? 1 : 0) || a.st - b.st;
    }).map(function (w) {
      var a = workAt(w, T, state);
      var freshCls = isTaskUnread(w, prepared, T, state) ? "fresh" : "";
      var taskId = a.r ? a.r.id : "";
      return (
        '<button class="bead ' + a.st + (a.late ? " over" : "") + (freshCls ? " " + freshCls : "") +
        '" data-tone="' + w.tone + '" data-cli="' + w.cli + '" data-act="work" data-id="' + escapeHtml(w.key) +
        '" data-item="task:' + escapeHtml(taskId) + '" data-task-id="' + escapeHtml(taskId) +
        '" title="' + escapeHtml(w.title + " · " + (STATUS_LABELS[a.st] || a.st) + " " + formatDuration(a.el)) + '">' +
        '<span class="cut">' + escapeHtml(full ? w.name : w.code || w.name) + "</span>" +
        (full ? '<span class="len num"' + (a.run ? ' data-live-dur data-start="' + a.r.st + '"' : "") + ">" + formatDuration(a.el) + "</span>" : "") +
        (a.late
          ? '<em' + (a.run ? ' data-live-late data-dl="' + a.r.dl + '"' : "") + ">+" + formatDuration(a.late).replace(" ", "") + "</em>"
          : a.st === "completed" ? "✓"
          : a.st === "failed" || a.st === "limit" ? "✕" : "") +
        "</button>"
      );
    }).join("");
  }

  function renderSidebarConv(c, prepared, T, state, instCtx) {
    var isLive = Boolean(prepared.model && prepared.model.live);
    var res = talkTurnsOf(c, T, state);
    var lastTurn = res.turns.length ? res.turns[res.turns.length - 1] : null;
    var run = isConvRunning(c, T);
    var sig = (instCtx.av = signalOf(c, prepared, T, state, instCtx.av) || restOf(c, instCtx.used, prepared, T));
    var note = (state.notes && state.notes[c.id]) || c.note || "";
    var preview = (lastTurn && lastTurn.q) || c.latestPrompt || "";
    var subSuffix = note ? " · " + escapeHtml(note) : preview ? " · " + escapeHtml(preview) : "";
    var closedCls = isConvClosed(c, prepared, T) ? " shut" : "";

    var html =
      '<div class="sr m' + closedCls + '" role="button" tabindex="0" ' + (isLive ? "" : 'draggable="true" ') + 'data-conv="' + escapeHtml(c.id) +
      '" data-item="conv:' + escapeHtml(c.id) + '" data-act="conv" data-id="' + escapeHtml(c.id) +
      '" data-cli="' + c.cli + '" title="' + escapeHtml(c.title) + '">' +
      '<span class="node ' + (run ? "on" : "") + " " + (isConvUnread(c) || c.approvalPending ? "need" : "") + '">' +
      renderLogo(c.cli, 17) + "</span>" +
      '<span class="grow"><span class="t cut">' + escapeHtml(c.title) + '</span><span class="s cut">' +
      convStateHtml(c, prepared, T) + " · " + turnsAt(c, T) + " 轮" + subSuffix + "</span></span>" +
      renderInstrumentBox(sig) +
      '<span class="tl">' +
      renderIconButton("send", "发送到其他对话", "sendmenu", c.id, "", 'data-session-key="' + escapeHtml(c.id) + '"') +
      renderIconButton("more", "对话操作", "cmenu", c.id, "", 'data-session-key="' + escapeHtml(c.id) + '"') +
      "</span></div>";

    html += renderStagedAndReceiptsForTarget(c.id, prepared, state);

    if (isLive && typeof state.renderQuickSendPickerHtml === "function") {
      html += state.renderQuickSendPickerHtml(c, prepared.model);
    } else if (isLive) {
      html += renderQuickSendFallback(c, prepared.model);
    }

    if (state.open === "side " + c.id) {
      html += renderDetailHtml(c.id, prepared, T, state);
    }
    return html;
  }

  function renderQuickSendFallback(conv, model) {
    var html = "";
    var fb = model && model.quickSendFeedback;
    if (fb && fb.sourceKey === conv.id) {
      html +=
        '<div class="qs-fb is-' + escapeHtml(fb.kind || "info") + '">' +
        '<span class="grow">' + escapeHtml(fb.text || "") + "</span>" +
        (fb.canUndo ? '<button class="lnk" data-act="quickSendUndo">撤销</button>' : "") +
        (fb.batchId && fb.itemId ? '<button class="lnk" data-act="quickSendView">查看</button>' : "") +
        (fb.copyText ? '<button class="lnk" data-act="quickSendCopyClosed">复制原文</button>' : "") +
        (fb.targetKey ? '<button class="lnk" data-act="quickSendJumpTarget" data-target-key="' + escapeHtml(fb.targetKey) + '">' + escapeHtml(fb.goButtonLabel || "跳转目标") + "</button>" : "") +
        '<button class="ic" data-act="quickSendDismissFeedback" aria-label="关闭提示">×</button></div>';
    }
    var picker = model && model.openQuickSendPicker;
    if (picker && picker.sourceKey === conv.id) {
      var targets = Array.isArray(model.quickSendPickerTargets) ? model.quickSendPickerTargets : [];
      html +=
        '<div class="qs-picker">' +
        '<div class="loa-peek-hdr"><span>选择快捷发送目标</span><button class="ic" data-act="closeQuickSendPicker" aria-label="关闭">×</button></div>' +
        '<input type="text" class="loa-field" placeholder="筛选目标对话…" data-draft-key="qs-search:' + escapeHtml(conv.id) + '" data-draft-msg="quickSendPickerSearch" value="' + escapeHtml(picker.search || "") + '">' +
        '<div class="qs-list">' +
        (targets.length
          ? targets.map(function (t) {
              return (
                '<div class="qs-row"><button class="qs-pick cut" data-act="quickSendPickTarget" data-card-id="' + escapeHtml(conv.card || "") +
                '" data-session-key="' + escapeHtml(conv.id) + '" data-target-key="' + escapeHtml(t.targetKey) + '"><b>' +
                escapeHtml(t.cliLabel || "") + "</b> " + escapeHtml(t.title || t.label || t.targetKey) + (t.isClosed ? " (已关)" : "") + "</button>" +
                '<button class="ic' + (t.isPinned ? " gold" : "") + '" data-act="quickSendPinTarget" data-card-id="' + escapeHtml(conv.card || "") +
                '" data-session-key="' + escapeHtml(conv.id) + '" data-target-key="' + escapeHtml(t.targetKey) + '">★</button>' +
                '<button class="btn" data-act="quickSendChooseContent" data-session-key="' + escapeHtml(conv.id) + '" data-target-key="' + escapeHtml(t.targetKey) + '">挑内容…</button></div>'
              );
            }).join("")
          : '<span class="dim">暂无可选目标对话。</span>') +
        "</div></div>";
    }
    return html;
  }

  function renderInlineTaskBoxFallback(taskId, model) {
    var html = "";
    var fu = model && model.openFollowUp;
    if (fu && fu.taskId === taskId) {
      html +=
        '<div class="detail form"><div class="row"><h3 class="grow">追问新一轮</h3><button class="lnk" data-act="closeFollowUpBox">取消</button></div>' +
        (fu.errorMessage ? '<div class="loa-peek-err">' + escapeHtml(fu.errorMessage) + "</div>" : "") +
        '<textarea rows="3" data-draft-key="followup:' + escapeHtml(taskId) + '" data-draft-msg="followUpDraft" data-task-id="' + escapeHtml(taskId) + '" placeholder="输入追问内容…">' + escapeHtml(fu.briefText || "") + "</textarea>" +
        '<div class="row acts"><span class="grow"></span><button class="btn main" data-act="submitFollowUp" data-task-id="' + escapeHtml(taskId) + '">发送追问</button></div></div>';
    }
    var st = model && model.openSendToTask;
    if (st && st.taskId === taskId) {
      html +=
        '<div class="detail form"><div class="row"><h3 class="grow">发送消息</h3><button class="lnk" data-act="closeSendToTaskBox">取消</button></div>' +
        (st.errorMessage ? '<div class="loa-peek-err">' + escapeHtml(st.errorMessage) + "</div>" : "") +
        '<textarea rows="3" data-draft-key="sendtotask:' + escapeHtml(taskId) + '" data-draft-msg="sendToTaskDraft" data-task-id="' + escapeHtml(taskId) + '" placeholder="输入内容…">' + escapeHtml(st.text || "") + "</textarea>" +
        '<div class="row acts"><span class="grow"></span><button class="btn main" data-act="submitSendToTask" data-task-id="' + escapeHtml(taskId) + '">投递</button></div></div>';
    }
    return html;
  }

  function renderSidebarKidsBlock(directList, cmdList, card, prepared, T, state) {
    var html = "";
    if (directList.length) {
      var hot = directList.filter(function (w) {
        return Boolean(workAt(w, T, state)?.run) || isTaskUnread(w, prepared, T, state);
      });
      var rest = directList.filter(function (w) { return hot.indexOf(w) < 0; });
      html +=
        '<div class="kid">' +
        (hot.length ? '<div class="beads list">' + renderBeads(hot, true, prepared, T, state) + "</div>" : "") +
        (rest.length ? '<div class="beads rest">' + renderBeads(rest, false, prepared, T, state) + "</div>" : "") +
        directList.map(function (w) {
          var det = state.open === "side " + w.key ? renderDetailHtml(w.key, prepared, T, state) : "";
          var taskBox = renderSidebarTaskBoxes(w, prepared.model, state);
          return det + taskBox;
        }).join("") +
        "</div>";
    }
    cmdList.forEach(function (w) {
      var a = workAt(w, T, state);
      var ks = kidsOf(w, prepared, T, state).filter(function (k) { return inWindow(k, prepared, T, state); });
      var taskId = a.r ? a.r.id : "";
      html +=
        '<div class="kid"><div class="wrap" data-cli="' + w.cli + '" data-tone="' + w.tone + '">' +
        '<div class="sr" role="button" tabindex="0" data-act="work" data-id="' + escapeHtml(w.key) +
        '" data-item="task:' + escapeHtml(taskId) + '" data-task-id="' + escapeHtml(taskId) + '" title="' + escapeHtml(w.title) + '">' +
        '<span class="node ' + (a.run ? "on" : "") + " " + (a.st === "wait" ? "need" : "") + '">' +
        renderLogo(w.cli, 14).replace('data-cli="agy"', "") + "</span>" +
        '<span class="grow"><span class="t cut">' + escapeHtml(w.code) + ' <span style="font-weight:400">' + escapeHtml(w.name) + "</span></span>" +
        '<span class="s cut">' +
        (a.run
          ? cmdStateHtml(w, prepared, T, state)
          : '<b class="' + (isTaskUnread(w, prepared, T, state) ? "gold" : a.st === "completed" ? "soft" : "bad") + '">' + (STATUS_LABELS[a.st] || a.st) + "</b> " + formatDuration(a.el)) +
        (a.n > 1 ? " · 第 " + a.n + " 轮" : "") +
        '</span></span><span class="tl">' + renderIconButton("more", "任务操作", "tmenu", w.key, "", 'data-task-id="' + escapeHtml(taskId) + '"') + "</span></div>" +
        (ks.length && state.open !== "side " + w.key ? '<div class="beads">' + renderBeads(ks, false, prepared, T, state) + "</div>" : "") +
        (state.open === "side " + w.key ? renderDetailHtml(w.key, prepared, T, state) : "") +
        renderSidebarTaskBoxes(w, prepared.model, state) +
        ks.map(function (k) {
          var kd = state.open === "side " + k.key ? renderDetailHtml(k.key, prepared, T, state) : "";
          return kd + renderSidebarTaskBoxes(k, prepared.model, state);
        }).join("") +
        "</div></div>";
    });
    return html;
  }

  function renderSidebarTaskBoxes(w, model, state) {
    if (!model || !model.live) return "";
    var lastRun = w.runs[w.runs.length - 1];
    if (!lastRun) return "";
    if (typeof state.renderInlineTaskBoxHtml === "function") {
      return state.renderInlineTaskBoxHtml({ taskId: lastRun.id, workId: w.workId, isCommander: w.role === "commander" }, model);
    }
    return renderInlineTaskBoxFallback(lastRun.id, model);
  }

  function renderHandoffRow(hItem, prepared) {
    var srcTitle = hItem.srcLabel || (prepared.convBy[hItem.src] && prepared.convBy[hItem.src].title) || hItem.src;
    var dstTitle = hItem.dstLabel || (prepared.convBy[hItem.dst] && prepared.convBy[hItem.dst].title) || hItem.dst;
    var turns = Array.isArray(hItem.turns) && hItem.turns.length
      ? hItem.turns.length > 1 ? hItem.turns[0] + "–" + hItem.turns[hItem.turns.length - 1] : String(hItem.turns[0])
      : "?";
    return (
      '<div class="staged done"><span class="grow cut" title="' + escapeHtml(srcTitle + " → " + dstTitle) + '">' +
      '<b class="ok">✓ 已附</b> <span class="num">' + formatMD(hItem.at) + "</span> " +
      escapeHtml(srcTitle) + " 第 " + turns + " 轮 → " + escapeHtml(dstTitle) +
      '</span><button class="lnk" data-act="say">查看</button></div>'
    );
  }

  function renderSidebar(model, nowSec, state) {
    var prepared = ensurePrepared(model, nowSec, state);
    var m = prepared.model;
    var isLive = Boolean(m.live);
    var T = resolveNowSec(prepared, nowSec);
    var st = state || {};
    var width = Number(st.width) > 0 ? Number(st.width) : 340;
    var instCtx = { used: {}, av: null };
    var allShut = prepared.cards.length > 0 && prepared.cards.every(function (c) { return isSideFolded(c, st); });

    var h =
      '<div class="sh">' +
      '<button class="btn" data-act="' + (isLive ? "createCard" : "say") + '">＋ 新卡片</button>' +
      '<span class="grow"></span>' +
      renderIconButton("fold", allShut ? "全部展开" : "全部收起", "foldall") +
      renderIconButton("board", "打开监视窗", isLive ? "openMonitor" : "say") +
      renderIconButton("gear", "设置", isLive ? "openSettings" : "say") +
      renderIconButton("more", "更多", isLive ? "openOverflowMenu" : "more") +
      "</div>";

    var banners = renderBannersHtml(m, isLive);
    if (banners) {
      h += '<div style="padding:0 10px">' + banners + "</div>";
    }

    if (isLive && !prepared.cards.length && m.readiness) {
      h += typeof st.renderReadinessHtml === "function" ? st.renderReadinessHtml(m) : renderReadinessFallback(m);
    }

    prepared.cards.forEach(function (c) {
      var folded = isSideFolded(c, st);
      var cs = cmdsOf(c, prepared, T, st).sort(function (a, b) {
        var aa = workAt(a, T, st);
        var ab = workAt(b, T, st);
        return (ab.run ? 1 : 0) - (aa.run ? 1 : 0) || b.st - a.st;
      });
      var act = cs.filter(function (w) { return inWindow(w, prepared, T, st); });
      var dr = directOf(c, prepared, T, st);
      var dl = dr.filter(function (w) { return inWindow(w, prepared, T, st); });
      var old = dr.filter(function (w) { return dl.indexOf(w) < 0; }).concat(cs.filter(function (w) { return act.indexOf(w) < 0; }));
      var runCount =
        act.filter(function (w) { return Boolean(workAt(w, T, st)?.run); }).length +
        prepared.worksList.filter(function (w) { return w.card === c.id && w.role !== "commander" && Boolean(workAt(w, T, st)?.run); }).length +
        convsOf(c).filter(function (v) { return isConvRunning(v, T); }).length +
        prepared.rts.filter(function (r) { return r.card === c.id && rtLive(r, T); }).length;

      h +=
        '<section class="sc" data-card-id="' + escapeHtml(c.id) + '"><div class="cardname">' +
        '<button class="fold grow" data-act="fold" data-id="side ' + escapeHtml(c.id) + '" data-card-id="' + escapeHtml(c.id) +
        '" data-collapsed="' + (folded ? "true" : "false") + '" aria-expanded="' + (!folded) + '">' +
        '<span class="dim">' + (folded ? "▸" : "▾") + '</span><h2 class="cut">' + escapeHtml(c.name) + "</h2>" +
        '<span class="soft num" style="white-space:nowrap" title="' + runCount + ' 个在运行">' +
        (runCount ? runCount + '<span class="word"> 运行</span>' : '<span class="word">空闲</span>') +
        '</span></button><span class="acts">' +
        renderIconButton("plus", "新建对话、委派、圆桌、备注", "menu", c.id, "", 'data-card-id="' + escapeHtml(c.id) + '"') +
        "</span></div>" +
        '<div class="drops" data-card="' + escapeHtml(c.id) + '">' +
        '<span data-drop="worker" data-drop-action="delegate" data-card-id="' + escapeHtml(c.id) + '">委派 Worker</span>' +
        '<span data-drop="Commander" data-drop-action="commander" data-card-id="' + escapeHtml(c.id) + '">委派 Commander</span>' +
        '<span data-drop="圆桌" data-drop-action="roundtable" data-card-id="' + escapeHtml(c.id) + '">圆桌</span></div>';

      if (folded) {
        h +=
          '<div class="foldrow">' +
          convsOf(c).map(function (v) {
            var r = isConvRunning(v, T);
            return '<button class="mini ' + (r ? "" : "idle") + '" data-cli="' + v.cli + '" data-act="unfold" data-id="' + escapeHtml(c.id) +
              '" title="' + escapeHtml(v.title + "：" + (r ? "运行中" : "空闲")) + '">' + renderLogo(v.cli, 13) +
              (r ? '<i class="g-dot hue"></i>' : "") + "</button>";
          }).join("") +
          act.map(function (w) {
            var kids = kidsOf(w, prepared, T, st).filter(function (k) { return inWindow(k, prepared, T, st); });
            return '<button class="mini" data-cli="' + w.cli + '" data-tone="' + w.tone + '" data-act="unfold" data-id="' + escapeHtml(c.id) +
              '"><b class="hue">' + escapeHtml(w.code) + "</b>" + (kids.length ? renderTallySummary(kids, T, st) : "") + "</button>";
          }).join("") +
          (dl.length ? '<button class="mini" data-cli="agy" data-act="unfold" data-id="' + escapeHtml(c.id) + '">直派 ' + renderTallySummary(dl, T, st) + "</button>" : "") +
          "</div></section>";
        return;
      }

      if (st.form && st.form.p === "side" && st.form.id === c.id) {
        h += renderDemoInlineForm(prepared, st);
      } else if (isLive && m.openDelegateForm && m.openDelegateForm.cardId === c.id) {
        h += typeof st.renderDelegateFormHtml === "function"
          ? st.renderDelegateFormHtml(c, m)
          : renderLiveDelegateFormFallback(c, m);
      }

      var assignedWorkKeys = new Set();
      convsOf(c).forEach(function (v) {
        var d = dl.filter(function (w) { return hostOf(w, c) === v; });
        var cs2 = act.filter(function (w) { return hostOf(w, c) === v; });
        d.forEach(function (w) { assignedWorkKeys.add(w.key); });
        cs2.forEach(function (w) { assignedWorkKeys.add(w.key); });

        h += '<div class="voice"><div class="band" data-cli="' + v.cli + '">' + renderSidebarConv(v, prepared, T, st, instCtx) + "</div>";
        if (d.length || cs2.length) {
          h += '<div class="kids" data-cli="' + v.cli + '">' + renderSidebarKidsBlock(d, cs2, c, prepared, T, st) + "</div>";
        }
        h += "</div>";
      });

      var orphanD = dl.filter(function (w) { return !assignedWorkKeys.has(w.key); });
      var orphanCs = act.filter(function (w) { return !assignedWorkKeys.has(w.key); });
      if (orphanD.length || orphanCs.length) {
        h += '<div class="voice"><div class="kids" data-cli="agy">' + renderSidebarKidsBlock(orphanD, orphanCs, c, prepared, T, st) + "</div></div>";
      }

      var rt = prepared.rts.filter(function (r) { return r.card === c.id && r.st <= T; });
      var near = rt.filter(function (r) { return rtLive(r, T) || (r.en != null && T - r.en < 2 * HOUR_SEC); }).sort(function (x, y) { return y.st - x.st; });
      var hd = prepared.hand.filter(function (x) {
        return (prepared.convBy[x.dst] && prepared.convBy[x.dst].card === c.id) || (prepared.convBy[x.src] && prepared.convBy[x.src].card === c.id);
      });
      var cardTab = (st.tabs && st.tabs[c.id]) || null;
      var tabBtn = function (tabId, title, count) {
        return count ? '<button class="' + (cardTab === tabId ? "on" : "") + '" data-act="tab" data-id="' + escapeHtml(c.id + " " + tabId) + '">' + title + " " + count + "</button>" : "";
      };

      h += near.map(function (r) {
        var live = rtLive(r, T);
        return (
          '<div class="voice"><div class="sr rtr ' + (live ? "lv" : "") + '" role="button" tabindex="0" data-act="rt" data-id="' + escapeHtml(r.id) +
          '" data-item="rt:' + escapeHtml(r.id) + '" data-drop-action="roundtable" data-rt-id="' + escapeHtml(r.id) +
          '" data-card-id="' + escapeHtml(c.id) + '" title="' + escapeHtml(r.title) + '">' +
          renderSeats(r, live ? 62 : 42, T) +
          '<span class="grow"><span class="t">' + escapeHtml(rtName(r)) + '</span><span class="s">' + rtLineSummary(r, T) + "</span></span>" +
          '<span class="tl">' + renderIconButton("more", "圆桌操作", "rmenu", r.id, "", 'data-rt-id="' + escapeHtml(r.id) + '"') + "</span></div>" +
          (st.open === "side " + r.id ? renderDetailHtml(r.id, prepared, T, st) : "") + "</div>"
        );
      }).join("");

      var noteText = (st.notes && st.notes[c.id]) || c.note || "";
      h +=
        '<div class="foot">' +
        tabBtn("old", "更早", old.length) +
        tabBtn("rt", "圆桌", rt.length) +
        tabBtn("hand", "交接", hd.length) +
        '<button data-act="note" data-id="' + escapeHtml(c.id) + '" data-card-id="' + escapeHtml(c.id) + '">' +
        (noteText ? "改备注" : "加备注") + "</button></div>";

      if (cardTab === "old") {
        h += '<div class="beads" style="padding:8px 12px 2px">' + renderBeads(old, false, prepared, T, st) + "</div>" +
          old.map(function (w) { return st.open === "side " + w.key ? renderDetailHtml(w.key, prepared, T, st) : ""; }).join("");
      }
      if (cardTab === "rt") {
        h += rt.map(function (r) {
          var live = rtLive(r, T);
          var q = rtAt(r, T);
          var isInNear = near.indexOf(r) >= 0;
          return (
            '<button class="line1 rtl" data-act="rt" data-id="' + escapeHtml(r.id) + '" data-item="rt:' + escapeHtml(r.id) + '">' +
            renderSeats(r, 26, T) + '<span class="grow cut">' + escapeHtml(rtName(r)) + '</span><span class="soft">' +
            (live ? "讨论中" : q.odd ? q.odd + " 项保留" : "达成一致") + "</span></button>" +
            (isInNear || st.open !== "side " + r.id ? "" : renderDetailHtml(r.id, prepared, T, st))
          );
        }).join("");
      }
      if (hd.length) {
        var handList = cardTab === "hand" ? hd : hd.filter(function (x) { return x.at <= T && T - x.at < 2 * HOUR_SEC; }).slice(-1);
        h += handList.map(function (x) { return renderHandoffRow(x, prepared); }).join("");
      }
      if (noteText) {
        h += '<div class="line1 soft">备注：' + escapeHtml(noteText) + "</div>";
      }
      h += "</section>";
    });

    if (prepared.loose.length) {
      h += '<section class="sc"><div class="cardname"><h2>自由 CLI</h2></div>' +
        prepared.loose.map(function (p) {
          return '<div class="voice"><div class="band" data-cli="' + p.cli + '">' + renderSidebarConv(p, prepared, T, st, instCtx) + "</div></div>";
        }).join("") +
        "</section>";
    }

    var launchClis = Array.isArray(m.launchClis) && m.launchClis.length ? m.launchClis : Object.keys(CLI_LABELS);
    h +=
      '<div class="new"><span>新建自由 CLI</span>' +
      launchClis.map(function (k) {
        var installed = !m.installedClis || m.installedClis[k] !== false;
        return (
          '<button class="ic" data-act="' + (isLive ? "launchNewCli" : "say") + '" data-cli="' + escapeHtml(k) +
          '" title="新建自由 ' + CLI_LABELS[k] + '" aria-label="新建自由 ' + CLI_LABELS[k] + '"' +
          (installed ? "" : " disabled") + ">" + renderLogo(k, 16) + "</button>"
        );
      }).join("") +
      "</div>";

    var isSlim = width < 325;
    return '<div class="score-side' + (isSlim ? " slim" : "") + '" data-render-width="' + width + '">' + h + "</div>";
  }

  /* -------------------- Live Tick In-Place Patcher -------------------- */

  function patchTick(rootEl, surface, modelOrPrepared, nowSec, state) {
    if (!rootEl) return;
    var prepared = ensurePrepared(modelOrPrepared, nowSec, state);
    var T = resolveNowSec(prepared, nowSec);

    var durEls = rootEl.querySelectorAll("[data-live-dur]");
    for (var i = 0; i < durEls.length; i++) {
      var start = Number(durEls[i].getAttribute("data-start"));
      if (Number.isFinite(start)) {
        var nextDur = formatDuration(T - start);
        if (durEls[i].textContent !== nextDur) durEls[i].textContent = nextDur;
      }
    }

    var lateEls = rootEl.querySelectorAll("[data-live-late]");
    for (var j = 0; j < lateEls.length; j++) {
      var dl = Number(lateEls[j].getAttribute("data-dl"));
      if (Number.isFinite(dl) && T > dl) {
        var prefix = lateEls[j].tagName.toLowerCase() === "text" ? "超 " : "+";
        var nextLate = prefix + formatDuration(T - dl).replace(" ", "");
        if (lateEls[j].textContent !== nextLate) lateEls[j].textContent = nextLate;
      }
    }

    var agoEls = rootEl.querySelectorAll("[data-live-ago]");
    for (var k = 0; k < agoEls.length; k++) {
      var atSec = Number(agoEls[k].getAttribute("data-at"));
      if (Number.isFinite(atSec)) {
        var nextAgo = formatDuration(T - atSec);
        if (agoEls[k].textContent !== nextAgo) agoEls[k].textContent = nextAgo;
      }
    }

    if (surface === "monitor" || rootEl.querySelector(".axis .now")) {
      var width = rootEl.clientWidth || Number(state && state.width) || 560;
      var geo = computeGeometry(width);
      var nowEl = rootEl.querySelector(".axis .now");
      if (nowEl) {
        var hmStr = formatHM(T);
        if (nowEl.textContent !== hmStr) nowEl.textContent = hmStr;
        nowEl.style.left = geo.XN + "px";
      }
      var nowLines = rootEl.querySelectorAll(".score > svg .nowl");
      for (var n = 0; n < nowLines.length; n++) {
        var nl = nowLines[n];
        var ht = nl.getAttribute("data-ht") || (nl.ownerSVGElement && nl.ownerSVGElement.getAttribute("height")) || "100";
        nl.setAttribute("d", "M" + geo.XN + " 26V" + ht);
      }
    }
  }

  /* -------------------- Menu Builders (CONTRACT.md §4/§5) -------------------- */

  function buildCardMenuItems(cardId, modelOrPrepared, state) {
    var prepared = ensurePrepared(modelOrPrepared, null, state);
    var m = prepared.model || {};
    var clis = Array.isArray(m.launchClis) && m.launchClis.length ? m.launchClis : Object.keys(CLI_LABELS);
    var newRowHtml =
      '<div class="newrow">' +
      clis.map(function (k) {
        return (
          '<button class="ic" data-act="newTerminalInCard" data-cli="' + k +
          '" data-card-id="' + escapeHtml(cardId) + '" data-id="' + escapeHtml(k + " " + cardId) +
          '" role="menuitem" title="新建 ' + CLI_LABELS[k] + '" aria-label="新建 ' + CLI_LABELS[k] + '">' +
          renderLogo(k, 18) + "</button>"
        );
      }).join("") +
      "</div>";

    var items = [
      { kind: "html", html: newRowHtml },
      { label: "加入已有对话…", act: "addToCard", id: cardId, cardId: cardId },
      { sep: true },
      { label: "委派 Worker", act: "openDelegateForm", id: cardId + " worker", cardId: cardId, mode: "delegate" },
      { label: "委派 Commander", act: "openDelegateForm", id: cardId + " Commander", cardId: cardId, mode: "commander" },
      { label: "发起圆桌", act: "openRoundtableCreate", id: cardId + " 圆桌", cardId: cardId },
      { sep: true },
      { label: "编辑备注", act: "editCardNote", id: cardId, cardId: cardId },
      { label: "重命名", act: "cardMenu", id: cardId, cardId: cardId, action: "rename" },
      { label: "上移", act: "cardMenu", id: cardId, cardId: cardId, action: "up" },
      { label: "下移", act: "cardMenu", id: cardId, cardId: cardId, action: "down" },
      { label: "删除卡片（对话保留）", act: "cardMenu", id: cardId, cardId: cardId, action: "delete" },
    ];
    return items;
  }

  function buildConvMenuItems(convId, modelOrPrepared, nowSec, state) {
    var prepared = ensurePrepared(modelOrPrepared, nowSec, state);
    var T = resolveNowSec(prepared, nowSec);
    var c = prepared.convBy[convId];
    if (!c) return [];
    var closed = isConvClosed(c, prepared, T);
    var items = [
      closed
        ? { label: "重新打开", act: "reopenSession", id: convId, sessionKey: convId }
        : { label: "打开终端窗口", act: "openMember", id: convId, sessionKey: convId, memberKey: convId },
    ];
    if (c.canLocate) {
      items.push({ label: "定位终端…", act: "locateTerminal", id: convId, sessionKey: convId });
    }
    if (c.canSend !== false && (c.turns == null || c.turns > 0)) {
      items.push({ label: "选择内容发送…", act: "sendFromSource", id: convId, sessionKey: convId });
    }
    items.push({ label: "编辑备注", act: "editSessionNote", id: convId, sessionKey: convId });
    if (c.card) {
      items.push(
        { label: "移至其他卡片…", act: "rowMenu", id: convId, cardId: c.card, memberKey: convId, action: "move" },
        { label: "移出卡片", act: "rowMenu", id: convId, cardId: c.card, memberKey: convId, action: "remove" }
      );
    }
    return items;
  }

  function buildTaskMenuItems(workKey, modelOrPrepared, nowSec, state) {
    var prepared = ensurePrepared(modelOrPrepared, nowSec, state);
    var T = resolveNowSec(prepared, nowSec);
    var w = prepared.works[workKey];
    if (!w) return [];
    var a = workAt(w, T, state);
    if (!a) return [];
    var taskId = a.r ? a.r.id : "";
    if (a.run) {
      return [
        { label: "发消息", act: "openSendToTask", id: workKey, taskId: taskId },
        { label: "接管", act: "taskMenu", id: workKey, taskId: taskId, action: "takeover" },
        { label: "追加要求", act: "openFollowUp", id: workKey, taskId: taskId },
        { label: "停止", act: "taskMenu", id: workKey, taskId: taskId, action: "cancel" },
        { label: "查看权限", act: "openTaskPermissions", id: workKey, taskId: taskId },
      ];
    }
    return [
      { label: "查看结果", act: "openTask", id: workKey, taskId: taskId },
      { label: "追加要求", act: "openFollowUp", id: workKey, taskId: taskId },
      { label: "移除", act: "taskMenu", id: workKey, taskId: taskId, action: "release" },
    ];
  }

  function buildRtMenuItems(rtId, modelOrPrepared, nowSec, state) {
    var prepared = ensurePrepared(modelOrPrepared, nowSec, state);
    var T = resolveNowSec(prepared, nowSec);
    var r = prepared.rtBy[rtId];
    if (!r) return [];
    var items;
    if (rtLive(r, T)) {
      items = [
        { label: "轮间留言…", act: "roundtableComment", id: rtId, rtId: rtId },
        { label: "延长上限", act: "roundtableExtend", id: rtId, rtId: rtId },
        { label: "停止圆桌", act: "roundtableStop", id: rtId, rtId: rtId },
      ];
    } else {
      items = [
        { label: "查看各轮全文", act: "roundtableToggle", id: rtId, rtId: rtId },
        { label: "延长上限", act: "roundtableExtend", id: rtId, rtId: rtId },
      ];
    }
    if (r.continuationCommand) {
      items.push({ label: "复制续跑命令", act: "roundtableCopyCmd", id: rtId, rtId: rtId, cmd: r.continuationCommand });
    }
    items.push({ label: "查看成员…", act: "roundtableTab", id: rtId, rtId: rtId, tab: "participants" });
    return items;
  }

  function buildSendMenuItems(convId, modelOrPrepared, state) {
    var prepared = ensurePrepared(modelOrPrepared, null, state);
    var src = prepared.convBy[convId];
    if (!src) return [];
    var targets = prepared.convs
      .filter(function (c) { return c.id !== convId && c.card != null; })
      .sort(function (a, b) {
        return (b.card === src.card ? 1 : 0) - (a.card === src.card ? 1 : 0);
      });
    var items = targets.map(function (c) {
      return {
        label: "附最近一轮至「" + c.title + "」",
        act: "dragStageTurn",
        id: convId + "|" + c.id,
        sourceKey: convId,
        targetKey: c.id,
      };
    });
    if (items.length) items.push({ sep: true });
    if (prepared.model && prepared.model.live) {
      items.push({ label: "选择/钉选目标…", act: "toggleQuickSendPicker", id: convId, cardId: src.card || "", sessionKey: convId });
    }
    items.push({ label: "选择内容发送…", act: "sendFromSource", id: convId, sessionKey: convId });
    return items;
  }

  function buildMoreMenuItems(surface, modelOrPrepared, state) {
    var prepared = ensurePrepared(modelOrPrepared, null, state);
    var m = prepared.model || {};
    var isLive = Boolean(m.live);
    var paused = Boolean(m.paused || (state && state.paused));
    var items = [];
    if (isLive) {
      items.push(
        { label: "✓ 总谱风格", act: "switchUiStyle", val: "score" },
        { label: "　 紧凑风格", act: "switchUiStyle", val: "merged" },
        { sep: true }
      );
    }
    if (surface === "monitor") {
      items.push(
        { label: "打开侧栏", act: "openSidebar" },
        { label: "刷新套餐额度", act: "refreshUsage" }
      );
      if (!isLive) items.push({ label: "界面风格…", act: "say" });
    } else {
      items.push(
        { label: "打开监视窗", act: "openMonitor" },
        { label: "新卡片", act: "createCard" },
        { label: "环境诊断", act: "runDoctor" }
      );
      if (!isLive) items.push({ label: "界面风格…", act: "say" });
    }
    items.push(
      { sep: true },
      { label: paused ? "恢复桥接" : "暂停桥接", act: "togglePause" },
      { label: "打开设置", act: "openSettings" }
    );
    return items;
  }

  return {
    id: "score",
    name: "总谱",
    prepare: prepare,
    renderMonitor: renderMonitor,
    renderSidebar: renderSidebar,
    drawMonitorSvgs: drawMonitorSvgs,
    patchTick: patchTick,
    computeNeeds: computeNeeds,
    computeRunningSummary: computeRunningSummary,
    inWindow: inWindow,
    workAt: workAt,
    isConvRunning: isConvRunning,
    formatDuration: formatDuration,
    formatMD: formatMD,
    formatHM: formatHM,
    renderDetailHtml: renderDetailHtml,
    buildCardMenuItems: buildCardMenuItems,
    buildConvMenuItems: buildConvMenuItems,
    buildTaskMenuItems: buildTaskMenuItems,
    buildRtMenuItems: buildRtMenuItems,
    buildSendMenuItems: buildSendMenuItems,
    buildMoreMenuItems: buildMoreMenuItems,
  };
});
