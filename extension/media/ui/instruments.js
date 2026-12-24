/* LordOfAgent — Score Instrument Figures (UMD)
 * Pure presentation logic for Monitor & Sidebar score instruments.
 * - B1: Per-CLI relative thresholds (enter >= p75, leave < p50; fallback 6k/8k tok/min, 500k total).
 * - B2: Workers, conversations, and commanders draw compact geometric figures (snapshot, talkFigure, ring).
 * - B3: Adjacent neighbours never receive the same (kind, variant); stable while panel is open.
 * - B4: Elapsed dial draws a circular arc for used share of estimate; without estimate uses digits
 *       (never a 3-hand wall clock).
 * - B5: Seconds shown/ticked ONLY when overdue or within the last 10 minutes before deadline.
 * - B6: Zero tiny SVG <text> elements so effective rendered font size is >= 11px everywhere.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.LoaInstruments = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  var CATALOG = {
    elapsed: ["已用时间", "进度弧", "数字计数", "分段读数"],
    rate: ["用量速率", "面积折线", "分桶柱图", "峰值刻度"],
    tokens: ["累计用量", "输入与输出", "折线读数", "机械计数"],
    cost: ["费用与周占比", "票据", "用量刻度", "占比条"],
    eta: ["预计剩余", "倒数弧", "时间标尺", "倒计时"],
    overdue: ["超时", "越界弧", "越界标尺", "超时计数"],
    approval: ["待审批", "签核单", "锁与钥匙", "决策分支"],
    input: ["等你回答", "对话框", "输入光标", "提问卡"],
    inbox: ["待查收", "信封", "收件匣", "消息栈"],
    stall: ["长时间无事件", "静默间隔", "事件断点", "暂停标尺"],
    queued: ["排队", "任务队列", "沙漏", "候场点阵"],
    done: ["完成", "完成印章", "终点旗", "结果文档"],
    failed: ["失败", "警示三角", "中断链路", "错误文档"],
    cancelled: ["已取消", "停止符", "终止旗", "取消标记"],
    context: ["上下文", "容量弧", "分格刻度", "占用条"],
    round: ["圆桌讨论", "参与者", "轮次轨迹", "提交弧"],
    idle: ["状态", "会话框", "页签", "书页"],
  };

  var DEFAULT_ENTER_RATE = 8000;
  var DEFAULT_LEAVE_RATE = 6000;
  var DEFAULT_HIGH_TOTAL = 500000;
  var URGENT_WINDOW_SEC = 600; // Last 10 minutes

  function num(v) {
    return typeof v === "number" && Number.isFinite(v);
  }

  function clamp(x) {
    return Math.min(1, Math.max(0, x));
  }

  function pad(n) {
    return String(Math.max(0, Math.floor(n))).padStart(2, "0");
  }

  function fmt(n) {
    if (!num(n)) return "—";
    if (n >= 1e6) return (n / 1e6).toFixed(2) + "M";
    if (n >= 1000) return (n / 1000).toFixed(1) + "k";
    return String(Math.round(n));
  }

  /**
   * B5: Show seconds ONLY when urgent (overdue or <= 10 min left).
   * Non-urgent times render at minute resolution (e.g. "12m", "1h 05m", "<1m").
   */
  function formatTime(sec, opts) {
    if (!num(sec) || sec < 0) return "—";
    var showSeconds = Boolean(opts && opts.showSeconds);
    var clockStyle = Boolean(opts && opts.clock);
    var total = Math.floor(sec);
    var h = Math.floor(total / 3600);
    var m = Math.floor(total / 60) % 60;
    var s = total % 60;
    if (clockStyle) {
      if (showSeconds) {
        return h > 0 ? pad(h) + ":" + pad(m) + ":" + pad(s) : pad(m) + ":" + pad(s);
      }
      return pad(h) + ":" + pad(m);
    }
    if (showSeconds) {
      return h > 0 ? h + "h " + pad(m) + "m " + pad(s) + "s" : m > 0 ? m + "m " + pad(s) + "s" : s + "s";
    }
    if (h > 0) return h + "h " + pad(m) + "m";
    if (m > 0) return m + "m";
    return "<1m";
  }

  function stableKey(str) {
    var s = String(str || "");
    var h = 2166136261;
    for (var i = 0; i < s.length; i++) {
      h = Math.imul(h ^ s.charCodeAt(i), 16777619);
    }
    return h >>> 0;
  }

  function rateOf(t) {
    if (
      !t ||
      !Array.isArray(t.rates) ||
      !num(t.bucketSec) ||
      t.bucketSec <= 0 ||
      !num(t.sampleAge) ||
      t.sampleAge > t.bucketSec * 2 ||
      t.sampleAge < 0
    ) {
      return null;
    }
    var v = t.rates.slice(-3);
    if (v.length !== 3) return null;
    for (var i = 0; i < v.length; i++) {
      if (!num(v[i]) || v[i] < 0) return null;
    }
    return (v[0] + v[1] + v[2]) / 3;
  }

  function isUrgentState(t) {
    if (!t) return false;
    if (t.status === "failed" || t.status === "done" || t.status === "cancelled") return false;
    if (t.overdue === true) return true;
    if (num(t.left) && t.left <= URGENT_WINDOW_SEC) return true;
    return false;
  }

  /**
   * B1 + B3 signal selection:
   * - Enter "rate" at >= highRate (p75), leave below leaveRate (p50).
   * - Enter "tokens" at >= highTotal (p75).
   * - Honours `opts.lockedVariants` for open-panel stability and `opts.avoid` so
   *   neighbouring items never repeat the same (kind, variant) for the same signal.
   */
  function choose(t, prev, opts) {
    var p = prev && prev.id === t.id ? prev : {};
    var o = opts || {};
    var r = rateOf(t);
    var enterRate = num(o.highRate) && o.highRate > 0 ? o.highRate : DEFAULT_ENTER_RATE;
    var leaveRate =
      num(o.leaveRate) && o.leaveRate >= 0
        ? o.leaveRate
        : Math.min(DEFAULT_LEAVE_RATE, enterRate * 0.75);
    var highTotal = num(o.highTotal) && o.highTotal > 0 ? o.highTotal : DEFAULT_HIGH_TOTAL;
    var hot = r !== null && (p.hot ? r >= leaveRate : r >= enterRate);

    var hasTime = num(t.elapsed) && t.elapsed >= 0;
    var left = num(t.left) ? t.left : null;
    var pct = num(t.context) && t.context >= 0 && t.context <= 100;
    var hasCost = num(t.cost) && t.cost >= 0;

    var kind;
    if (t.status === "failed" || t.status === "done" || t.status === "cancelled") kind = t.status;
    else if (t.status === "waiting_approval") kind = "approval";
    else if (t.status === "waiting_user") kind = "input";
    else if (t.status === "queued") kind = "queued";
    else if (t.status === "idle" || t.status === "closed") kind = "idle";
    else if (t.status === "round") kind = "round";
    else if ((left !== null && left <= 0) || t.overdue === true) kind = "overdue";
    else if (t.stalled === true && (num(t.age) || t.ageText)) kind = "stall";
    else if (t.inbox > 0) kind = "inbox";
    else if (pct && t.context >= (p.kind === "context" ? 80 : 85)) kind = "context";
    else if (left !== null && left <= Math.min(URGENT_WINDOW_SEC, num(t.estimate) ? t.estimate * 0.2 : URGENT_WINDOW_SEC))
      kind = "eta";
    else if (hot) kind = "rate";
    else if (hasCost && num(t.share) && t.share >= (o.weekShare || 1)) kind = "cost";
    else if (num(t.tokens) && t.tokens >= highTotal) kind = "tokens";
    else if (left !== null && num(t.estimate) && t.estimate > 0) kind = "eta";
    else if (hasTime || t.elapsedText) kind = "elapsed";
    else if (r !== null) kind = "rate";
    else if (num(t.tokens)) kind = "tokens";
    else if (hasCost) kind = "cost";
    else kind = "idle";

    var lockKey = String(t.id || "") + "|" + kind;
    var variant;
    if (Number.isInteger(o.variant)) {
      variant = ((o.variant % 3) + 3) % 3;
    } else if (o.lockedVariants && Number.isInteger(o.lockedVariants[lockKey])) {
      variant = o.lockedVariants[lockKey];
    } else {
      variant = (stableKey([o.seed || 0, t.id, kind].join("/")) + (o.offset || 0)) % 3;
    }

    // B3: Never give adjacent neighbours the same drawing (kind, variant) for the same signal.
    if (o.avoid && o.avoid.kind === kind && o.avoid.variant === variant) {
      variant = (variant + 1) % 3;
    }
    if (o.lockedVariants) {
      o.lockedVariants[lockKey] = variant;
    }
    return { id: t.id, kind: kind, variant: variant, hot: hot, rate: r };
  }

  // ---- Pure-SVG geometric drawing helpers (ZERO <text> -> guaranteed >= 11px everywhere, B6!) ----
  var INK = "currentColor";
  function line(x, y, X, Y, attr) {
    return '<path d="M' + x + " " + y + "L" + X + " " + Y + '" ' + (attr || "") + "/>";
  }
  function rect(x, y, w, h, col, opacity, rx) {
    return (
      '<rect x="' +
      x +
      '" y="' +
      y +
      '" width="' +
      w +
      '" height="' +
      h +
      '" rx="' +
      (rx == null ? 1 : rx) +
      '" stroke="none" fill="' +
      (col || INK) +
      '" opacity="' +
      (opacity == null ? 1 : opacity) +
      '"/>'
    );
  }
  function circle(x, y, r, color) {
    return '<circle cx="' + x + '" cy="' + y + '" r="' + r + '" fill="' + (color || INK) + '" stroke="none"/>';
  }
  function svg(inside, cls) {
    return (
      '<svg class="inst-art ' +
      (cls || "") +
      '" viewBox="0 0 110 70" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" fill="none" aria-hidden="true">' +
      inside +
      "</svg>"
    );
  }
  function many(n, fn) {
    var out = "";
    for (var i = 0; i < n; i++) out += fn(i);
    return out;
  }

  // B4: Circular progress arc showing used share of the estimate (+ optional amber overrun arc).
  // NO wall-clock 3-hand radial!
  function progressArc(usedShare, overrunShare) {
    var used = num(usedShare) ? clamp(usedShare) : 0;
    var over = num(overrunShare) ? clamp(overrunShare) : 0;
    var ticks = many(12, function (i) {
      return (
        '<path d="M55 9v' +
        (i % 3 === 0 ? 4 : 2.5) +
        '" transform="rotate(' +
        i * 30 +
        ' 55 35)" stroke-width="1.6" opacity="' +
        (i % 3 === 0 ? ".55" : ".25") +
        '"/>'
      );
    });
    var baseTrack = '<circle cx="55" cy="35" r="28" stroke-width="6" opacity=".18"/>';
    var usedArc =
      used > 0
        ? '<circle cx="55" cy="35" r="28" transform="rotate(-90 55 35)" pathLength="100" stroke-dasharray="' +
          (100 * used).toFixed(1) +
          ' 100" stroke-width="6"/>'
        : "";
    var overArc =
      over > 0
        ? '<circle cx="55" cy="35" r="21" transform="rotate(-90 55 35)" pathLength="100" stroke="#ffcf7d" stroke-dasharray="' +
          (100 * over).toFixed(1) +
          ' 100" stroke-width="4.5"/>'
        : "";
    return svg(baseTrack + ticks + usedArc + overArc);
  }

  function meter(p, mode) {
    if (!num(p)) return "";
    var f = clamp(p);
    if (mode === 1) {
      return svg(
        many(12, function (i) {
          return rect(2 + i * 9, 12, 6, 46, INK, i < f * 12 ? 1 : 0.17, 1.5);
        })
      );
    }
    return svg(
      rect(2, 27, 106, 13, INK, 0.19, 2) +
        rect(2, 27, 106 * f, 13, INK, 1, 2) +
        many(11, function (i) {
          return line(3 + i * 10.4, 46, 3 + i * 10.4, i % 5 ? 49 : 54, 'opacity=".6"');
        })
    );
  }

  function wave(values, v) {
    if (!Array.isArray(values) || !values.some(num)) return "";
    var a = values.slice(-18);
    var max = 1;
    for (var m = 0; m < a.length; m++) {
      if (num(a[m]) && a[m] > max) max = a[m];
    }
    var step = 104 / a.length;
    var out = line(2, 63, 108, 63, 'opacity=".32"');
    var seg = [];
    function finish() {
      if (!seg.length) return;
      var d = seg
        .map(function (pt) {
          return pt[0].toFixed(1) + "," + pt[1].toFixed(1);
        })
        .join(" L");
      var last = seg[seg.length - 1];
      out +=
        '<path d="M' +
        d +
        " L" +
        last[0].toFixed(1) +
        ",63 L" +
        seg[0][0].toFixed(1) +
        ',63 Z" fill="currentColor" stroke="none" opacity=".17"/><path d="M' +
        d +
        '"/>' +
        circle(last[0].toFixed(1), last[1].toFixed(1), 2.5);
      seg = [];
    }
    for (var i = 0; i < a.length; i++) {
      var n = a[i];
      if (!num(n) || n < 0) {
        finish();
        continue;
      }
      var h = (52 * n) / max;
      var x = 3 + i * step;
      var y = 62 - h;
      if (v === 1) {
        out += rect(x, y, step * 0.72, Math.max(1.5, h), INK, i < a.length - 3 ? 0.48 : 1);
      } else if (v === 2) {
        var blocks = Math.max(1, Math.round(h / 6));
        out += many(blocks, function (j) {
          return rect(x, 58 - 6 * j, step * 0.75, 4, INK, i < a.length - 3 ? 0.62 : 1);
        });
      } else {
        seg.push([x + step / 2, y]);
      }
    }
    finish();
    return svg(out);
  }

  // Pure-SVG 7-segment digits (zero <text>, crisp at any size!)
  function digits(str) {
    var s = String(str || "");
    var pos = 0;
    var out = "";
    var map = ["abcdef", "bc", "abged", "abgcd", "fgbc", "afgcd", "afgecd", "abc", "abcdefg", "abcdfg"];
    var parts = ["M2 1h9", "M12 3v8", "M12 15v8", "M2 25h9", "M1 15v8", "M1 3v8", "M2 13h9"];
    for (var idx = 0; idx < s.length; idx++) {
      var c = s[idx];
      if (c === ":") {
        out += circle(pos + 3, 9, 1.6) + circle(pos + 3, 17, 1.6);
        pos += 7;
        continue;
      }
      if (c === "+") {
        out += '<path d="M' + (pos + 2) + " 13h8M" + (pos + 6) + ' 9v8"/>';
        pos += 13;
        continue;
      }
      var d = Number(c);
      var m = Number.isInteger(d) && d >= 0 && d <= 9 ? map[d] : "";
      var segs = "";
      for (var p = 0; p < 7; p++) {
        segs += '<path d="' + parts[p] + '" opacity="' + (m.indexOf("abcdefg"[p]) >= 0 ? 1 : 0.1) + '"/>';
      }
      out += '<g transform="translate(' + pos + ' 0)">' + segs + "</g>";
      pos += 16;
    }
    return (
      '<svg class="inst-art digital" viewBox="-2 -2 ' +
      Math.max(20, pos + 2) +
      ' 30" stroke="currentColor" stroke-width="2.3" stroke-linecap="square" fill="none" aria-hidden="true">' +
      out +
      "</svg>"
    );
  }

  // B4 + B6: Pure-SVG segmented bar counter (no tiny H/M/S <text>!)
  function segmentedDurationBars(sec) {
    var total = Math.max(0, Math.floor(sec || 0));
    var hFrac = clamp(Math.floor(total / 3600) / 6);
    var mFrac = clamp((Math.floor(total / 60) % 60) / 60);
    var sFrac = clamp((total % 60) / 60);
    var vals = [Math.max(0.08, hFrac), Math.max(0.1, mFrac), Math.max(0.1, sFrac)];
    return svg(
      many(3, function (i) {
        var x = 14 + i * 32;
        var fillH = Math.round(44 * vals[i]);
        return (
          rect(x, 12, 22, 46, INK, 0.14, 3) +
          rect(x, 58 - fillH, 22, fillH, INK, i === 1 ? 0.92 : 0.65, 3)
        );
      })
    );
  }

  // B4: Elapsed-time art. Circular progress arc when an estimate exists; digits/bars without estimate.
  function durationArt(sec, v, opts) {
    if (!num(sec)) return "";
    var hasEst = opts && num(opts.estimate) && opts.estimate > 0;
    var showSeconds = Boolean(opts && opts.showSeconds);
    var prefix = opts && opts.plus ? "+" : "";
    if (v === 0 && hasEst) {
      var usedShare = opts.isLate ? 1 : clamp(sec / opts.estimate);
      var overrunShare = opts.isLate ? clamp(sec / opts.estimate) : 0;
      return progressArc(usedShare, overrunShare);
    }
    if (v === 1 || !hasEst) {
      return v === 2 ? segmentedDurationBars(sec) : digits(prefix + formatTime(sec, { clock: true, showSeconds: showSeconds }));
    }
    return segmentedDurationBars(sec);
  }

  var PATHS = {
    approval: [
      "M31 11h33l16 16v33H31z M64 11v16h16M42 25h11m-11 9h22m-20 11 7 7 16-16",
      "M36 28h38v31H36zM43 28V18a12 12 0 0 1 24 0v10M55 40v8",
      "M17 35h26l17-17h25M43 35l17 17h25M76 11l9 7-9 7M76 45l9 7-9 7",
    ],
    input: [
      "M19 12h72v39H50L31 63V51H19zM36 31h1m17 0h1m17 0h1",
      "M13 17h84v36H13zM27 28l8 7-8 7M43 42h17m13-15v16",
      "M29 10h52v50H29zM46 27a9 9 0 1 1 13 8q-4 2-4 7m0 8v1",
    ],
    inbox: [
      "M16 14h78v44H16zM16 14l39 28 39-28M16 58l27-24m51 24L67 34",
      "M17 43l14-30h48l14 30v15H17zM17 43h23l5 7h20l5-7h23M55 6v27m-8-8 8 8 8-8",
      "M18 21h74v37H18zM25 14h60M32 7h46M18 21l37 24 37-24",
    ],
    queued: [
      "M16 23h18v24H16zm30 0h18v24H46zm30 0h18v24H76zM16 55h78",
      "M32 8h46M32 62h46M37 8v12l36 30v12M73 8v12L37 50v12M43 55h24",
      "M16 35h78M28 26v18M55 22v26M81 26v18",
    ],
    done: [
      "M55 5a30 30 0 1 0 .1 0M39 35l11 11 22-23",
      "M31 61V10l26 5 24-5v31l-24 5-26-5M47 13v30m18-30v30M31 26l25 4 25-4",
      "M32 7h31l16 16v39H32zM63 7v16h16M42 40l9 9 18-18",
    ],
    failed: [
      "M55 7l36 54H19zM55 25v16m0 9v1",
      "M42 26l-7 7a12 12 0 0 0 17 17l7-7M68 44l7-7a12 12 0 0 0-17-17l-7 7M39 12l7 7m18 32 7 7M53 36l5-5",
      "M32 7h31l16 16v39H32zM63 7v16h16M46 30l19 19m0-19L46 49",
    ],
    cancelled: [
      "M55 6a29 29 0 1 0 .1 0M44 24h22v22H44z",
      "M30 62V9h50v35H30M45 18l19 17m0-17L45 35",
      "M55 6a29 29 0 1 0 .1 0M35 15l40 40",
    ],
    idle: [
      "M19 11h72v39H50L32 62V50H19zM32 25h44M32 36h23",
      "M22 14h24l7 7h35v36H22zM33 33h39m-39 12h24",
      "M55 18Q34 9 17 14v40q20-4 38 3 18-7 38-3V14q-20-5-38 4v39",
    ],
  };

  function symbol(k, v) {
    var list = PATHS[k] || PATHS.idle;
    return svg('<path d="' + list[v % list.length] + '" stroke-width="2.7"/>');
  }

  // ---- Figures for conversations and commanders ----
  // Wall clock for a moment that really was on the clock (last activity), never for a duration.
  function dial(ms) {
    var d = new Date(ms);
    var hand = function (deg, len, w) {
      return '<path d="M55 35V' + (35 - len) + '" transform="rotate(' + deg.toFixed(1) + ' 55 35)" stroke-width="' + w + '"/>';
    };
    return svg(
      '<circle cx="55" cy="35" r="30" stroke-width="3" opacity=".5"/>' +
        many(12, function (i) {
          return '<path d="M55 10v' + (i % 3 ? 2.5 : 5) + '" transform="rotate(' + i * 30 + ' 55 35)" stroke-width="' + (i % 3 ? 1.6 : 2.6) + '" opacity="' + (i % 3 ? ".5" : ".9") + '"/>';
        }) +
        hand(((d.getHours() % 12) + d.getMinutes() / 60) * 30, 14, 4) +
        hand(d.getMinutes() * 6, 21, 2.4) +
        circle(55, 35, 2.8)
    );
  }

  function ring(share, late) {
    var part = clamp(share);
    return svg(
      '<circle cx="55" cy="35" r="27" stroke-width="7" opacity=".2"/>' +
        (part > 0 ? '<circle cx="55" cy="35" r="27" transform="rotate(-90 55 35)" pathLength="100" stroke-dasharray="' + (100 * part).toFixed(1) + ' 100" stroke-width="7"' + (late ? ' stroke="#ffcf7d"' : "") + "/>" : "")
    );
  }

  // The figure used least on the board so far wins, so neighbours differ and refreshes stay stable.
  function leastUsed(kinds, used) {
    var best = kinds[0];
    kinds.forEach(function (k) {
      if ((used[k] || 0) < (used[best] || 0)) best = k;
    });
    if (best) used[best] = (used[best] || 0) + 1;
    return best;
  }

  // One real fact about a conversation with its own drawing: last activity, weekly share, turns or busy hours.
  function talkFigure(conv, nowMs, used) {
    var f = conv.facts || {};
    var buckets = ((conv.curve && conv.curve.buckets) || []).filter(function (b) { return b[1] > 0 && b[0] * 1000 > nowMs - 86400000; });
    var hours = [];
    for (var i = 0; i < 12; i++) hours.push(0);
    buckets.forEach(function (b) {
      hours[Math.min(11, Math.max(0, 11 - Math.floor((nowMs / 1000 - b[0]) / 7200)))] += b[1];
    });
    var make = {
      share: function () { return ["周占比", (f.share < 10 ? f.share.toFixed(1) : Math.round(f.share)) + "%", meter(f.share / 100, 1)]; },
      clock: function () {
        var d = new Date(f.lastAt);
        var two = function (n) { return (n < 10 ? "0" : "") + n; };
        var today = d.toDateString() === new Date(nowMs).toDateString();
        return ["最近活动", (today ? "" : d.getMonth() + 1 + "." + d.getDate() + " ") + two(d.getHours()) + ":" + two(d.getMinutes()), dial(f.lastAt)];
      },
      turns: function () { return ["近 24h 轮次", "", digits((f.turns24h < 10 ? "0" : "") + f.turns24h)]; },
      hours: function () { return ["近 24h 时段", "", wave(hours, 2)]; },
    };
    var kinds = [];
    if (num(f.lastAt) && !conv.isRunning) kinds.push("clock");
    if (num(f.share) && f.share >= 0.1) kinds.push("share");
    if (num(f.turns24h) && f.turns24h > 0) kinds.push("turns");
    if (buckets.length >= 4) kinds.push("hours");
    if (!kinds.length && num(f.lastAt)) kinds.push("clock");
    if (!kinds.length) return null;
    var kind = leastUsed(kinds, used);
    var m = make[kind]();
    return { kind: kind, top: m[0], value: m[1], art: m[2] };
  }

  function snapshot(t, opts, prev) {
    var o = opts || {};
    var picked = choose(t, prev || {}, o);
    var id = picked.id;
    var kind = picked.kind;
    var v = picked.variant;
    var rate = picked.rate;
    var hot = picked.hot;

    var urgent = isUrgentState(t);
    var label = (CATALOG[kind] && CATALOG[kind][0]) || "状态";
    var elapsedTxt = num(t.elapsed)
      ? "已用 " + formatTime(t.elapsed, { showSeconds: false })
      : t.elapsedText || "";
    var recent = num(t.age)
      ? t.age < 60
        ? "刚刚有事件"
        : formatTime(t.age, { showSeconds: false }) + " 前有事件"
      : t.ageText || "";
    var money = num(t.cost) ? "$" + t.cost.toFixed(2) + (t.partial ? "+" : "") : "";
    var volume = num(t.tokens) ? fmt(t.tokens) + " tokens" : "";
    var rtTxt = rate === null ? "" : fmt(rate) + " /min";
    var shareTxt = num(t.share) ? "周占比 " + t.share.toFixed(1) + "%" : "";

    var value = "";
    var note = "";
    var art = "";
    var top = label;
    var extra = "";
    var tickSpec = null;

    switch (kind) {
      case "elapsed": {
        value = num(t.elapsed)
          ? formatTime(t.elapsed, { showSeconds: urgent })
          : t.elapsedText || "运行中";
        art = durationArt(t.elapsed, v, {
          estimate: t.estimate,
          isLate: false,
          showSeconds: urgent,
        });
        note = rtTxt || recent || volume;
        extra = money;
        if (num(t.elapsed)) {
          tickSpec = { urgent: urgent, baseSec: t.elapsed, dir: "up", mode: "elapsed", digital: art.indexOf("digital") >= 0 };
        }
        break;
      }
      case "overdue": {
        var late = num(t.left) ? Math.max(0, -t.left) : null;
        value = num(late) ? "+" + formatTime(late, { showSeconds: true }) : t.overrunText || "已超时";
        if (v === 1 && num(t.estimate) && t.estimate > 0 && num(late)) {
          var edge = (100 * t.estimate) / (t.estimate + late);
          art = svg(
            rect(5, 29, 100, 11, INK, 0.25) +
              rect(5 + edge, 29, Math.max(4, 100 - edge), 11, "#ffcf7d", 0.95) +
              line(5 + edge, 19, 5 + edge, 50, 'stroke="white"') +
              many(10, function (i) {
                return line(5 + i * 11, 46, 5 + i * 11, 50, 'opacity=".65"');
              })
          );
        } else {
          art = durationArt(late != null ? late : t.elapsed, v === 1 ? 2 : v === 2 ? 1 : 0, {
            estimate: t.estimate,
            isLate: true,
            showSeconds: true,
            plus: true,
          });
        }
        note = recent || elapsedTxt;
        extra =
          num(t.elapsed) && num(t.estimate) && t.estimate > 0
            ? "已用 " + Math.round((t.elapsed / t.estimate) * 100) + "%"
            : rtTxt;
        if (num(late)) {
          tickSpec = { urgent: true, baseSec: late, dir: "up", mode: "overdue", digital: art.indexOf("digital") >= 0 };
        }
        break;
      }
      case "eta": {
        var total = num(t.estimate) && t.estimate > 0 ? t.estimate : null;
        var ratio = total && num(t.left) ? clamp(1 - t.left / total) : null;
        var isLast10 = num(t.left) && t.left <= URGENT_WINDOW_SEC;
        value = formatTime(t.left, { showSeconds: isLast10 });
        art =
          num(ratio) && v !== 2
            ? v === 1
              ? meter(ratio, 0)
              : progressArc(ratio, 0)
            : digits(formatTime(t.left, { clock: true, showSeconds: isLast10 }));
        note = elapsedTxt;
        extra = num(ratio) ? "已用 " + Math.round(ratio * 100) + "%" : rtTxt;
        if (num(t.left)) {
          tickSpec = { urgent: isLast10, baseSec: t.left, dir: "down", mode: "eta", digital: art.indexOf("digital") >= 0 };
        }
        break;
      }
      case "rate": {
        value = fmt(rate);
        top = "等效 tok/min";
        art = wave(t.rates, v || 1); // prefer bar/block variants over line
        note = volume || elapsedTxt;
        extra = money;
        break;
      }
      case "tokens": {
        value = fmt(t.tokens);
        top = "累计 tokens";
        var pair = num(t.input) && t.input >= 0 && num(t.output) && t.output >= 0;
        note = pair ? "入 " + fmt(t.input) + " · 出 " + fmt(t.output) : elapsedTxt;
        if (v === 0 && pair) {
          var maxIO = Math.max(1, t.input, t.output);
          art = svg(
            rect(4, 15, 102, 13, INK, 0.15, 2) +
              rect(4, 15, (102 * t.input) / maxIO, 13, INK, 1, 2) +
              rect(4, 40, 102, 13, INK, 0.15, 2) +
              rect(4, 40, (102 * t.output) / maxIO, 13, INK, 0.64, 2)
          );
        } else {
          art = v === 1 && rate !== null ? wave(t.rates, 1) : digits(String(Math.floor(t.tokens || 0)).slice(-7));
        }
        extra = money;
        break;
      }
      case "cost": {
        value = money;
        top = t.partial ? "已知费用" : "估算费用";
        note = shareTxt || volume;
        extra = elapsedTxt;
        if (v === 0 || !num(t.share)) {
          // Receipt icon (pure SVG, no <text>)
          art = svg(
            '<path d="M30 7h50v54l-7-4-9 5-9-5-9 5-9-5-7 4zM40 20h30M40 31h20M40 42h26"/>'
          );
        } else if (v === 1 && num(t.share)) {
          art = meter(clamp(t.share / 100), 0);
        } else {
          art = meter(clamp(t.share / 100), 1);
        }
        break;
      }
      case "stall": {
        value = num(t.age) ? formatTime(t.age, { showSeconds: false }) : t.ageText;
        top = num(t.age) ? "暂无新事件" : "最近一次事件";
        note = "可能在等长任务";
        extra = elapsedTxt;
        if (v === 0) {
          art = svg(
            '<path d="M4 38h6l5-19 6 31 8-28 7 16h6"/>' +
              line(43, 38, 104, 38, 'stroke-dasharray="3 6" opacity=".7"') +
              line(104, 24, 104, 52)
          );
        } else if (v === 1) {
          art = num(t.age)
            ? digits(formatTime(t.age, { clock: true, showSeconds: false }))
            : svg(
                '<circle cx="55" cy="35" r="24" stroke-dasharray="6 5" opacity=".62"/>' +
                  rect(46, 23, 6, 24, INK, 0.95, 2) +
                  rect(58, 23, 6, 24, INK, 0.95, 2)
              );
        } else {
          art = svg(
            circle(12, 38, 4) +
              circle(28, 38, 4) +
              circle(44, 38, 4) +
              line(52, 38, 104, 38, 'stroke-dasharray="3 6" opacity=".7"') +
              line(104, 24, 104, 52)
          );
        }
        break;
      }
      case "context": {
        var cp = t.context;
        value = num(cp) ? Math.round(cp) + "%" : "—";
        top = "上下文已用";
        note = num(t.contextLimit) ? "上限 " + fmt(t.contextLimit) : elapsedTxt;
        art = num(cp) ? (v === 1 ? progressArc(cp / 100, 0) : meter(cp / 100, v === 2 ? 1 : 0)) : "";
        break;
      }
      case "round": {
        var lim = Math.max(1, t.limit || 3);
        var mem = Math.max(1, t.members || 2);
        var sub = Math.max(0, t.submitted || 0);
        value = "R" + (t.round || 1) + "/" + lim;
        top = t.statusLabel || "圆桌讨论";
        note = mem + " 方 · 阻断 " + (t.blocks || 0);
        extra = t.costText || "";
        var pts = [];
        var nPts = Math.min(8, mem);
        for (var pi = 0; pi < nPts; pi++) {
          var ang = (pi * Math.PI * 2) / nPts;
          pts.push([55 + 25 * Math.sin(ang), 35 - 25 * Math.cos(ang)]);
        }
        if (v === 0) {
          art = svg(
            '<polygon points="' +
              pts
                .map(function (xy) {
                  return xy[0].toFixed(1) + "," + xy[1].toFixed(1);
                })
                .join(" ") +
              '" opacity=".45"/>' +
              pts
                .map(function (xy, i) {
                  return circle(xy[0].toFixed(1), xy[1].toFixed(1), 6, i < sub ? INK : "#9b90b8");
                })
                .join("")
          );
        } else if (v === 1) {
          var maxDots = Math.min(10, lim);
          art = svg(
            line(12, 35, 98, 35) +
              many(maxDots, function (i) {
                var cx = 12 + (86 * i) / Math.max(maxDots - 1, 1);
                return circle(cx.toFixed(1), 35, 5, i < (t.round || 1) ? INK : "#8f84ab");
              })
          );
        } else {
          art = progressArc(sub / mem, 0);
        }
        break;
      }
      default: {
        var map = {
          approval: ["等你审批", t.reason || "查看请求"],
          input: ["等你回复", t.reason || "打开问题"],
          inbox: [t.inbox + " 条", "任务尚未查收"],
          done: [t.unread ? "完成未读" : "已完成", elapsedTxt],
          cancelled: ["已取消", elapsedTxt],
          queued: ["排队中", num(t.age) ? "已等 " + formatTime(t.age, { showSeconds: false }) : ""],
          failed: ["执行失败", t.reason || "点击查看错误"],
          idle: [t.status === "closed" ? "已关闭" : "运行中", recent],
        };
        var pairDef = map[kind] || ["运行中", recent];
        value = pairDef[0];
        note = pairDef[1];
        top =
          kind === "done"
            ? "结果"
            : kind === "queued"
            ? "等待启动"
            : kind === "failed"
            ? "异常"
            : kind === "cancelled"
            ? "已停止"
            : kind === "inbox"
            ? "任务信箱"
            : "需要你处理";
        art = symbol(kind, v);
        extra = kind === "done" ? money || volume : elapsedTxt;
        break;
      }
    }

    var side = [];
    if (note) side.push(note);
    if (extra && extra !== note) side.push(extra);

    return {
      id: id,
      variant: v,
      kind: kind,
      rate: rate,
      hot: hot,
      top: top,
      value: value,
      side: side,
      art: art,
      unread: Boolean(t.unread),
      tickSpec: tickSpec,
    };
  }

  return {
    CATALOG: CATALOG,
    DEFAULT_ENTER_RATE: DEFAULT_ENTER_RATE,
    DEFAULT_LEAVE_RATE: DEFAULT_LEAVE_RATE,
    DEFAULT_HIGH_TOTAL: DEFAULT_HIGH_TOTAL,
    URGENT_WINDOW_SEC: URGENT_WINDOW_SEC,
    choose: choose,
    rateOf: rateOf,
    snapshot: snapshot,
    formatTime: formatTime,
    digits: digits,
    fmt: fmt,
    wave: wave,
    ring: ring,
    leastUsed: leastUsed,
    talkFigure: talkFigure,
    progressArc: progressArc,
  };
});
