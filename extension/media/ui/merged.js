/* LordOfAgent v0.9.4 — "紧凑" (merged) Renderer for Monitor & Sidebar
 * Visual source: .work/ui_concepts/merged/index.html + NOTES.md
 * Pure HTML builder; all state, patching, and interactions live in shared.js + layoutRules.js.
 * Minimum text size: 11px everywhere. Zero invented data.
 */
(function (root) {
  "use strict";

  var R = root.LoaLayoutRules;
  if (!R) return;
  var esc = R.escapeHtml;

  function cliBadge(cli, dimmed) {
    var c = R.normalizeCli(cli);
    return (
      '<span class="cli-badge' +
      (dimmed ? " is-dim" : "") +
      '" data-cli="' +
      c +
      '" title="' +
      esc(R.cliLabel(c)) +
      '">' +
      esc(R.cliLetter(c)) +
      "</span>"
    );
  }

  function toneAttr(item, surface, extraCss) {
    var vars = R.toneCssVars(item.tone, item.depth, {
      resting: item.resting,
      mainIdle: item.mainIdle,
      idleNotClosed: item.kind === "conversation" && !item.isClosed,
      surface: surface,
    });
    return (
      'data-cli="' +
      item.cli +
      '" data-hue="' +
      vars.branch +
      '" data-depth="' +
      vars.depth +
      '"' +
      (item.resting ? ' data-rest="1"' : "") +
      (item.mainIdle ? ' data-main-idle="1"' : "") +
      ' style="--branch-tint:' +
      vars.surface +
      ";--branch-ink:" +
      vars.ink +
      ";" +
      (extraCss || "") +
      '"'
    );
  }

  function statusChip(item) {
    if (item.kind === "conversation") {
      if (item.status === "waiting_for_approval") {
        return '<span class="chip chip-overdue">⚠ 待审批</span>';
      }
      if (item.isRunning) {
        return '<span class="pulse-dots" title="进行中"><i></i><i></i><i></i></span>';
      }
      if (item.isClosed) {
        return '<span class="chip chip-muted">已关闭</span>';
      }
      return '<span class="chip chip-muted">' + esc(item.statusLabel || "空闲") + "</span>";
    }
    if (item.waitingChildren) {
      return '<span class="chip chip-wait">⌛ 调度中</span>';
    }
    if (item.status === "failed") {
      return '<span class="chip chip-fail">✕ 失败</span>';
    }
    if (item.isOverdue) {
      return '<span class="chip chip-overdue">⏱ 超时</span>';
    }
    if (item.status === "waiting_approval") {
      return '<span class="chip chip-overdue">⚠ 待审批</span>';
    }
    if (item.status === "waiting_user") {
      return '<span class="chip chip-overdue">⚠ 待处理</span>';
    }
    if (item.isActive) {
      return '<span class="chip chip-ok">● 运行中</span>';
    }
    if (item.isUnread) {
      return '<span class="chip chip-overdue">★ 未读</span>';
    }
    return '<span class="chip chip-muted">✓ ' + esc(item.statusLabel || "已完成") + "</span>";
  }

  // ==================== MONITOR ("紧凑") ====================
  function renderMonitorHeroTile(conv, card, ctx) {
    var hh = R.computeHeroHeight(card.weight, "merged");
    var nowSec = ctx && ctx.model && ctx.model.nowMs ? Math.floor(ctx.model.nowMs / 1000) : null;
    var winSec = ((ctx && ctx.model && ctx.model.timelineWindowHours) || 6) * 3600;
    var spark = R.buildSparklineSvg(conv.buckets, {
      className: "tile-spark",
      live: conv.isRunning,
      bucketStepSec: conv.bucketStepSec,
      nowSec: nowSec,
      windowSec: winSec,
    });
    var isPeek = ctx.openPeekId === conv.itemId;
    var footLeft = [];
    if (conv.turnCount !== null) footLeft.push(conv.turnCount + " 轮");
    if (typeof card.turns24h === "number") footLeft.push("24h " + card.turns24h + " 次");
    if (card.cardName) footLeft.push(card.cardName);

    var html =
      '<div class="tile span-2 tier-hero' +
      (isPeek ? " is-open" : "") +
      (conv.stagedBatch ? " is-holding" : "") +
      '" role="button" tabindex="0" data-patch-key="' +
      esc(conv.itemId) +
      '" data-item="' +
      esc(conv.itemId) +
      '" aria-expanded="' +
      (isPeek ? "true" : "false") +
      '" title="' +
      esc(conv.tooltip) +
      '" ' +
      toneAttr(conv, "monitor", "min-height:" + hh + "px;") +
      ">" +
      '<div class="tile-top">' +
      cliBadge(conv.cli, conv.resting) +
      '<span class="tile-name cut">' +
      esc(conv.title) +
      "</span>" +
      '<span class="role-tag">主对话</span>' +
      statusChip(conv) +
      "</div>" +
      '<div class="tile-mid">' +
      '<div class="hero-left minw0">' +
      (conv.totalDisplay
        ? '<div class="med-num">' + esc(conv.totalDisplay) + "</div>"
        : conv.turnCount !== null
        ? '<div class="med-num">' + esc(conv.turnCount) + " <small>轮</small></div>"
        : "") +
      (conv.latestPromptPreview
        ? '<div class="hero-snippet cut">' + esc(conv.latestPromptPreview) + "</div>"
        : "") +
      "</div>" +
      spark +
      "</div>" +
      '<div class="tile-foot">' +
      '<span class="cut">' +
      esc(footLeft.join(" · ")) +
      "</span>" +
      '<span data-elapsed-node="' +
      esc(conv.nodeKey) +
      '">' +
      esc(conv.elapsedText || conv.lastEventText || "") +
      "</span>" +
      "</div></div>";
    if (isPeek) html += ctx.renderPeekHtml(conv);
    html += renderMonitorStagedAndReceipt(conv);
    return html;
  }

  function renderMonitorStagedAndReceipt(conv) {
    var html = "";
    var sb = conv && conv.stagedBatch;
    if (sb && sb.status === "staged") {
      html +=
        '<div class="undeliv-item span-2" data-patch-key="m-mon-staged:' +
        esc(sb.batchId) +
        '">' +
        '<div class="undeliv-top"><i class="undeliv-dot"></i>' +
        '<span class="undeliv-route cut">待附 → ' +
        esc(sb.targetLabel) +
        "</span>" +
        '<span class="mono mut">' +
        esc(sb.combinedBudgetText || "") +
        "</span></div>" +
        (sb.items || [])
          .map(function (it) {
            return (
              '<div class="undeliv-prev">' +
              esc(it.sourceLabel + " " + it.turnsText + " · " + it.modeLabel) +
              "</div>" +
              '<div class="undeliv-acts">' +
              '<button type="button" class="u-link" data-act="previewItem" data-batch-id="' +
              esc(sb.batchId) +
              '" data-target-key="' +
              esc(sb.targetKey) +
              '" data-item-id="' +
              esc(it.itemId) +
              '">预览</button>' +
              (it.canModify
                ? '<button type="button" class="u-link" data-act="editItem" data-batch-id="' +
                  esc(sb.batchId) +
                  '" data-target-key="' +
                  esc(sb.targetKey) +
                  '" data-item-id="' +
                  esc(it.itemId) +
                  '">修改</button>' +
                  '<button type="button" class="u-link muted" data-act="unstageItem" data-batch-id="' +
                  esc(sb.batchId) +
                  '" data-target-key="' +
                  esc(sb.targetKey) +
                  '" data-revision="' +
                  esc(sb.revision) +
                  '" data-item-id="' +
                  esc(it.itemId) +
                  '">撤销</button>'
                : "") +
              "</div>"
            );
          })
          .join("") +
        '<div class="undeliv-acts">' +
        '<button type="button" class="u-link" data-act="goToTarget" data-target-key="' +
        esc(sb.targetKey) +
        '">' +
        esc(sb.goButtonLabel || "去目标") +
        "</button>" +
        (sb.canModify
          ? '<button type="button" class="u-link muted end" data-act="unstageBatch" data-target-key="' +
            esc(sb.targetKey) +
            '" data-batch-id="' +
            esc(sb.batchId) +
            '" data-revision="' +
            esc(sb.revision) +
            '">清空</button>'
          : "") +
        "</div></div>";
    }
    var rb = conv && conv.receiptBatch;
    if (rb) {
      var lbl =
        rb.status === "attached"
          ? "✓ 已附"
          : rb.status === "verifying"
          ? "✓ 已附 · 核对中"
          : rb.statusChipText || "回执";
      html +=
        '<div class="deliv-strip span-2" data-patch-key="m-mon-rcpt:' +
        esc(rb.batchId) +
        '">' +
        '<div class="deliv-line">' +
        '<span class="deliv-ok">' +
        esc(lbl) +
        "</span>" +
        '<span class="deliv-txt cut">' +
        esc(rb.attachedReceiptText || rb.targetLabel) +
        "</span>" +
        (rb.canViewReceipt
          ? '<button type="button" class="u-link" data-act="viewReceipt" data-batch-id="' +
            esc(rb.batchId) +
            '">查看</button>' +
            '<button type="button" class="u-link muted" data-act="copyReceipt" data-batch-id="' +
            esc(rb.batchId) +
            '">复制</button>'
          : "") +
        (rb.canReverify
          ? '<button type="button" class="u-link" data-act="reverifyReceipt" data-batch-id="' +
            esc(rb.batchId) +
            '">核对</button>'
          : "") +
        (rb.canDismiss
          ? '<button type="button" class="u-link muted" data-act="dismissReceipt" data-batch-id="' +
            esc(rb.batchId) +
            '">不再等待</button>'
          : "") +
        "</div></div>";
    }
    return html;
  }

  function renderMonitorCommanderTile(cmd, solo, ctx) {
    var isPeek = ctx.openPeekId === cmd.itemId;
    var kids = cmd.children || [];
    var pips = kids
      .slice(0, 4)
      .map(function (k) {
        var lbl = k.code || R.shortenTitle(k.title, cmd.title).slice(0, 6);
        var cls =
          k.status === "failed"
            ? "is-fail"
            : k.isOverdue
            ? "is-late"
            : k.status === "completed"
            ? "is-done"
            : "is-run";
        var sym =
          k.status === "failed"
            ? "✕"
            : k.isOverdue
            ? "超时"
            : k.status === "completed"
            ? "✓"
            : "●";
        return '<span class="pip ' + cls + '">' + esc(lbl + " " + sym) + "</span>";
      })
      .join("");

    var html =
      '<div class="tile tier-cmd' +
      (solo ? " span-2 is-solo" : "") +
      (cmd.status === "failed" ? " is-failed" : "") +
      (cmd.isUnread ? " is-unread" : "") +
      (isPeek ? " is-open" : "") +
      '" role="button" tabindex="0" data-patch-key="' +
      esc(cmd.itemId) +
      '" data-item="' +
      esc(cmd.itemId) +
      '" aria-expanded="' +
      (isPeek ? "true" : "false") +
      '" title="' +
      esc(cmd.tooltip) +
      '" ' +
      toneAttr(cmd, "monitor") +
      ">" +
      '<div class="tile-top">' +
      cliBadge(cmd.cli, cmd.resting) +
      '<span class="tile-name cut">' +
      esc(cmd.shortTitle) +
      "</span>" +
      (cmd.roundBadgeText ? '<span class="role-tag">' + esc(cmd.roundBadgeText) + "</span>" : "") +
      '<button type="button" class="more-btn" data-act="taskMenu" data-task-id="' +
      esc(cmd.taskId) +
      '" aria-label="任务菜单" title="任务菜单">…</button>' +
      "</div>" +
      '<div class="tile-mid">' +
      statusChip(cmd) +
      '<span class="mono sub-val">' +
      esc(cmd.elapsedText || "") +
      "</span></div>" +
      (pips ? '<div class="pip-strip">' + pips + "</div>" : "") +
      '<div class="tile-foot">' +
      '<span class="cut">Commander' +
      (cmd.waitingHeadline ? " · " + esc(cmd.waitingHeadline) : "") +
      "</span>" +
      '<span class="mono">' +
      esc(cmd.totalDisplay || "") +
      "</span></div></div>";
    if (isPeek) html += ctx.renderPeekHtml(cmd);
    return html;
  }

  function renderMonitorWorkerTile(wk, underSolo, ctx) {
    var isPeek = ctx.openPeekId === wk.itemId;
    var isLate = wk.isOverdue && wk.status !== "failed";
    var isFail = wk.status === "failed";
    var nowSec = ctx && ctx.model && ctx.model.nowMs ? Math.floor(ctx.model.nowMs / 1000) : null;
    var winSec = ((ctx && ctx.model && ctx.model.timelineWindowHours) || 6) * 3600;
    var spark = !wk.isFinished
      ? R.buildSparklineSvg(wk.buckets, {
          className: "tile-spark",
          live: wk.isActive,
          bucketStepSec: wk.bucketStepSec,
          nowSec: nowSec,
          windowSec: winSec,
        })
      : "";

    var midHtml = "";
    if (isFail) {
      midHtml =
        '<div class="tile-mid"><div class="fail-headline">✕ ' +
        esc(wk.roundBadgeText ? wk.roundBadgeText + " 失败" : "运行失败") +
        "</div>" +
        (wk.isUnread ? '<span class="chip chip-overdue">未读</span>' : "") +
        "</div>";
    } else if (isLate) {
      midHtml =
        '<div class="tile-mid">' +
        '<div class="hero-num">' +
        esc(wk.overrunText || "超时") +
        "</div>" +
        spark +
        "</div>" +
        '<div class="overrun-bar"><i class="seg-base" style="width:70%"></i><i class="seg-late" style="width:30%"></i></div>';
    } else {
      midHtml =
        '<div class="tile-mid">' +
        statusChip(wk) +
        spark +
        "</div>";
    }

    var html =
      '<div class="tile tier-wk' +
      (underSolo ? " span-2 under-solo" : "") +
      (isLate ? " is-overdue" : "") +
      (isFail ? " is-failed" : "") +
      (wk.isUnread ? " is-unread" : "") +
      (isPeek ? " is-open" : "") +
      '" role="button" tabindex="0" data-patch-key="' +
      esc(wk.itemId) +
      '" data-item="' +
      esc(wk.itemId) +
      '" aria-expanded="' +
      (isPeek ? "true" : "false") +
      '" title="' +
      esc(wk.tooltip) +
      '" ' +
      toneAttr(wk, "monitor") +
      ">" +
      '<div class="tile-top">' +
      cliBadge(wk.cli, wk.resting) +
      '<span class="tile-name cut">' +
      esc(wk.shortTitle) +
      "</span>" +
      (isLate ? '<span class="chip chip-overdue">⏱ 超时</span>' : "") +
      '<button type="button" class="more-btn" data-act="taskMenu" data-task-id="' +
      esc(wk.taskId) +
      '" aria-label="任务菜单" title="任务菜单">…</button>' +
      "</div>" +
      midHtml +
      '<div class="tile-foot">' +
      '<span class="cut">' +
      esc(wk.etaSummaryText || wk.elapsedText || wk.lastEventText || "") +
      "</span>" +
      '<span class="mono">' +
      esc(R.formatCompactCostText(wk.totalDisplay || "")) +
      "</span></div></div>";
    if (isPeek) html += ctx.renderPeekHtml(wk);
    return html;
  }

  function renderMonitorQuotaSection(quota) {
    if (!quota) return "";
    var collapsed = Boolean(quota.collapsed);
    var providers = Array.isArray(quota.providers) ? quota.providers : [];
    var rowsHtml = "";
    if (!collapsed) {
      rowsHtml =
        '<div class="quota-list">' +
        providers
          .map(function (prov) {
            var barsHtml = "";
            if (!prov.available) {
              barsHtml = '<div class="q-empty grow">暂无可用额度快照</div>';
            } else if (prov.provider === "agy") {
              barsHtml =
                '<div class="q-bars">' +
                (prov.rows || [])
                  .slice(0, 2)
                  .map(function (r) {
                    var win = r.sevenDay && r.sevenDay.available ? r.sevenDay : r.fiveHour;
                    var lbl = /gemini/i.test(r.label) ? "Gemini" : "C/GPT";
                    return renderMergedQuotaBar(lbl, win);
                  })
                  .join("") +
                "</div>";
            } else {
              var r0 = prov.rows && prov.rows[0];
              barsHtml =
                '<div class="q-bars">' +
                (r0 && r0.fiveHour && r0.fiveHour.available
                  ? renderMergedQuotaBar("5h", r0.fiveHour)
                  : "") +
                (r0 && r0.sevenDay && r0.sevenDay.available
                  ? renderMergedQuotaBar("7d", r0.sevenDay)
                  : "") +
                (r0 && r0.planSubText
                  ? '<span class="q-cr">' + esc(r0.planSubText) + "</span>"
                  : "") +
                "</div>";
            }
            return (
              '<button type="button" class="q-row" data-cli="' +
              esc(prov.provider) +
              '" data-act="openSettings" data-section="usage">' +
              '<div class="q-id">' +
              cliBadge(prov.provider, !prov.available) +
              '<span class="q-name">' +
              esc(R.cliLabel(prov.provider)) +
              "</span></div>" +
              barsHtml +
              '<span class="q-age' +
              (prov.stale ? " is-stale" : "") +
              '">' +
              esc(prov.ageText || "无快照") +
              "</span></button>"
            );
          })
          .join("") +
        "</div>";
    }
    return (
      '<section class="fold-sec" data-patch-key="merged-quota">' +
      '<button type="button" class="fold-btn" data-act="toggleQuotaCollapsed" aria-expanded="' +
      (!collapsed ? "true" : "false") +
      '">' +
      '<span class="chev">' +
      (collapsed ? "▸" : "▾") +
      "</span>" +
      '<span class="sec-title">套餐额度</span>' +
      '<span class="fold-meta">' +
      esc(
        collapsed
          ? quota.collapsedSummaryText || "展开查看"
          : quota.retainedOnError
          ? "沿用旧快照 · 右侧为数据时效"
          : "竖线=周期已过 · 右侧为时效"
      ) +
      "</span></button>" +
      rowsHtml +
      "</section>"
    );
  }

  function renderMergedQuotaBar(label, win) {
    var avail = Boolean(win && win.available && typeof win.usedPercent === "number");
    var pct = avail ? Math.max(0, Math.min(100, win.usedPercent)) : 0;
    var elapsed =
      avail && typeof win.elapsedPercent === "number"
        ? Math.max(0, Math.min(100, win.elapsedPercent))
        : null;
    var forecast = win && win.forecastText ? String(win.forecastText) : "";
    return (
      '<div class="q-bar-item">' +
      '<div class="q-bar-top"><span>' +
      esc(label) +
      "</span><b>" +
      (avail ? esc(win.usedPercentText) : "—") +
      "</b>" +
      (win && win.resetTimeText ? "<small>" + esc(win.resetTimeText) + "</small>" : "") +
      "</div>" +
      '<div class="q-track">' +
      (avail ? '<div class="q-fill" style="width:' + pct + '%"></div>' : "") +
      (elapsed !== null ? '<b class="q-elapsed" style="left:' + elapsed + '%"></b>' : "") +
      "</div>" +
      (forecast
        ? '<div class="q-forecast cut" title="' + esc(forecast) + '">' + esc(forecast) + "</div>"
        : "") +
      "</div>"
    );
  }

  function renderMonitorRoundtablesSection(m, ctx) {
    var rts = Array.isArray(m.roundtables) ? m.roundtables : [];
    var collapsed = Boolean(m.roundtablesCollapsed);
    var body = "";
    if (!collapsed) {
      body =
        '<div class="rt-list">' +
        (rts.length > 0
          ? rts
              .map(function (rt) {
                var expanded =
                  m.roundtableUi &&
                  Array.isArray(m.roundtableUi.expandedIds) &&
                  m.roundtableUi.expandedIds.indexOf(rt.roundtableId) >= 0;
                var dotCls =
                  rt.outcome === "agreed" || rt.outcome === "action_agreed"
                    ? "agreed"
                    : "budget_reached";
                return (
                  '<div class="rt-item" data-patch-key="m-rt:' +
                  esc(rt.roundtableId) +
                  '">' +
                  '<button type="button" class="rt-line" data-act="roundtableToggle" data-rt-id="' +
                  esc(rt.roundtableId) +
                  '" data-drop-action="roundtable" data-card-id="' +
                  esc(rt.cardId || "") +
                  '">' +
                  '<i class="rt-dot ' +
                  dotCls +
                  '"></i>' +
                  '<span class="rt-title cut">' +
                  esc(rt.title) +
                  "</span>" +
                  '<span class="rt-meta"><span>' +
                  esc(rt.statusLabel) +
                  "</span><span class='mono'>R" +
                  esc(rt.currentRound) +
                  "/" +
                  esc(rt.maxRounds) +
                  "</span>" +
                  (rt.costSummaryText
                    ? '<span class="mono rt-hide-sm">' + esc(R.formatCompactCostText(rt.costSummaryText)) + "</span>"
                    : "") +
                  "</span></button>" +
                  (expanded ? ctx.renderRoundtablesHtml(rt, m.roundtableUi) : "") +
                  "</div>"
                );
              })
              .join("")
          : '<div class="loa-empty">暂无圆桌讨论</div>') +
        "</div>";
    }
    return (
      '<section class="fold-sec" data-patch-key="merged-rt-sec">' +
      '<div class="sec-bar">' +
      '<button type="button" class="fold-btn grow" data-act="roundtableSectionToggle" aria-expanded="' +
      (!collapsed ? "true" : "false") +
      '">' +
      '<span class="chev">' +
      (collapsed ? "▸" : "▾") +
      "</span>" +
      '<span class="sec-title">圆桌讨论 ' +
      esc(rts.length) +
      "</span>" +
      '<span class="fold-meta">' +
      esc(m.roundtablesSummaryText || "") +
      "</span></button>" +
      '<button type="button" class="mini-btn" data-act="openRoundtableCreate" data-drop-action="roundtable">＋ 新圆桌</button>' +
      "</div>" +
      body +
      "</section>"
    );
  }

  function renderMonitorFullTreeSection(m, ctx) {
    var open = Boolean(m.finishedExpanded);
    var body = "";
    if (open) {
      body =
        '<div class="tree-body">' +
        m.cards
          .map(function (c) {
            var rows = [];
            function walk(t, depth) {
              var isP = ctx.openPeekId === t.itemId;
              rows.push(
                '<div class="tr-row d' +
                  Math.min(2, depth) +
                  (t.isUnread ? " is-unread" : "") +
                  (isP ? " is-open" : "") +
                  '" role="button" tabindex="0" data-item="' +
                  esc(t.itemId) +
                  '" title="' +
                  esc(t.tooltip) +
                  '">' +
                  cliBadge(t.cli, t.resting) +
                  '<span class="cut grow">' +
                  esc(t.shortTitle) +
                  "</span>" +
                  '<span class="tr-row-meta">' +
                  esc(t.waitingChildren ? "调度中" : t.statusLabel || t.status) +
                  (t.elapsedText ? " · " + esc(t.elapsedText) : "") +
                  "</span></div>" +
                  (isP ? ctx.renderPeekHtml(t) : "")
              );
              (t.children || []).forEach(function (ch) {
                walk(ch, depth + 1);
              });
            }
            c.commanders.forEach(function (cm) {
              walk(cm, 0);
            });
            c.directWorkers.forEach(function (dw) {
              walk(dw, 0);
            });
            c.finishedTasks.forEach(function (ft) {
              walk(ft, 1);
            });
            if (rows.length === 0) return "";
            return (
              '<div class="tr-card">' +
              '<div class="tr-card-hdr"><span>' +
              esc(c.cardName) +
              "</span><span>" +
              esc(c.runningCount + " 运行 · " + c.finishedCount + " 已完成") +
              "</span></div>" +
              rows.join("") +
              "</div>"
            );
          })
          .join("") +
        "</div>";
    }
    return (
      '<section class="fold-sec" data-patch-key="merged-tree">' +
      '<button type="button" class="fold-btn" data-act="toggleFinished" aria-expanded="' +
      (open ? "true" : "false") +
      '">' +
      '<span class="chev">' +
      (open ? "▾" : "▸") +
      "</span>" +
      '<span class="sec-title">完整任务树与已完成 ' +
      esc(m.totalTaskCount || 0) +
      "</span>" +
      '<span class="fold-meta">' +
      esc("运行 " + m.runningCount + " · 已完成 " + m.finishedCount) +
      (m.finishedUnreadCount ? " · " + m.finishedUnreadCount + " 未读" : "") +
      "</span></button>" +
      body +
      "</section>"
    );
  }

  function renderMonitor(ctx) {
    var m = ctx.model;
    var clockText = (m.timeline && m.timeline.clockText) || "";

    var headHtml =
      '<header class="mon-head" data-patch-key="m-mon-head">' +
      '<span class="mon-head-title">监视窗</span>' +
      (clockText ? '<span class="mon-head-clock" data-timeline-clock>' + esc(clockText) + "</span>" : "") +
      '<div class="mon-head-right">' +
      '<button type="button" class="mini-btn" data-act="openSidebar">侧栏</button>' +
      '<button type="button" class="mini-btn" data-act="openSettings">设置</button>' +
      '<button type="button" class="mini-btn" data-act="openOverflowMenu" aria-label="更多操作与界面风格">…</button>' +
      "</div></header>";

    var banners = "";
    if (m.paused) {
      banners +=
        '<div class="m-banner is-warn"><span>桥接已暂停（钩子放行）</span><button type="button" class="u-link" data-act="togglePause">恢复</button></div>';
    }
    var alerts = typeof R.collectMonitorAlerts === "function" ? R.collectMonitorAlerts(m) : [];
    if (alerts.length > 0) {
      banners +=
        '<div class="m-banner is-warn" data-patch-key="m-alerts">' +
        '<span>待处理 ' +
        esc(alerts.length) +
        "：" +
        alerts
          .slice(0, 4)
          .map(function (al) {
            return (
              '<button type="button" class="u-link" data-item="' +
              esc(al.itemId) +
              '">[' +
              esc(al.label) +
              "] " +
              esc(al.title) +
              "</button>"
            );
          })
          .join(" ") +
        "</span></div>";
    }

    var bd = m.runningBreakdown || {
      conversations: 0,
      commanders: 0,
      workers: 0,
      roundtables: 0,
      overdue: 0,
    };
    var bdParts = [];
    if (bd.conversations) bdParts.push("对话 " + bd.conversations);
    if (bd.commanders) bdParts.push("Cmd " + bd.commanders);
    if (bd.workers) bdParts.push("Worker " + bd.workers);
    if (bd.roundtables) bdParts.push("圆桌 " + bd.roundtables);
    if (bd.overdue) bdParts.push("超时 " + bd.overdue);
    var bdSummary = bdParts.join(" · ");

    // Section 1: Live Tiles (active cards/items; collapses to single 30px calm strip if completely quiet)
    var hasAnyLive =
      m.runningCount > 0 ||
      m.queuedCount > 0 ||
      m.attentionCount > 0 ||
      bd.conversations > 0 ||
      bd.roundtables > 0 ||
      m.finishedUnreadCount > 0 ||
      m.cards.some(function (c) {
        return c.allConvs.some(function (cv) {
          return cv.isRunning || cv.stagedBatch || cv.receiptBatch;
        });
      });

    var tilesSecHtml = "";
    if (!hasAnyLive && m.cards.length === 0) {
      tilesSecHtml =
        '<section class="tiles-sec">' +
        '<div class="tiles-quiet"><i class="ok-dot"></i><span>全部静默 · 暂无卡片或运行中任务</span>' +
        '<button type="button" class="mini-btn end" data-act="createCard">＋ 新卡片</button></div></section>';
    } else if (!hasAnyLive) {
      tilesSecHtml =
        '<section class="tiles-sec">' +
        '<div class="tiles-quiet"><i class="ok-dot"></i><span>全部静默 · 无运行中或未读项（' +
        esc(m.cards.length) +
        " 张卡片）</span>" +
        '<button type="button" class="mini-btn end" data-act="toggleFinished">查看任务树</button></div></section>';
    } else {
      var cardBlocks = m.cards
        .map(function (card) {
          var foldKey = "mon-card:" + card.groupKey;
          var folded = Boolean(ctx.localFold[foldKey]);
          var gridItems = [];

          if (!folded) {
            if (card.mainConv) {
              gridItems.push(renderMonitorHeroTile(card.mainConv, card, ctx));
            }
            var cmdRows = R.chunkCommanders(card.commanders);
            for (var r = 0; r < cmdRows.length; r++) {
              var row = cmdRows[r];
              var branchBlocks = row.items
                .map(function (cm) {
                  var activeKids = R.filterMonitorActiveWorkers(cm.children || []);
                  var kidsHtml = "";
                  if (activeKids.length > 0) {
                    var picked = R.pickVisibleWorkers(activeKids, R.MAX_VISIBLE_WORKERS);
                    var mKey = "mon-cmd:" + cm.taskId;
                    var mOpen = Boolean(ctx.openMore[mKey]);
                    var list = mOpen ? picked.visible.concat(picked.folded) : picked.visible;
                    var wkCards = list
                      .map(function (wk, wIdx) {
                        var spanOdd = Boolean(row.solo && list.length % 2 === 1 && wIdx === list.length - 1);
                        return renderMonitorWorkerTile(wk, spanOdd, ctx);
                      })
                      .join("");
                    kidsHtml =
                      '<div class="m-wk-group' +
                      (row.solo ? " is-solo-grid" : "") +
                      '">' +
                      wkCards +
                      (picked.folded.length > 0
                        ? '<button type="button" class="m-more-btn span-2" data-act="toggleMore" data-more-key="' +
                          esc(mKey) +
                          '">' +
                          (mOpen ? "▾ 收起" : "▸ 还有 " + picked.folded.length + " 个") +
                          "</button>"
                        : "") +
                      "</div>";
                  }
                  return (
                    '<div class="m-branch" data-patch-key="m-branch:' +
                    esc(cm.taskId) +
                    '">' +
                    renderMonitorCommanderTile(cm, row.solo, ctx) +
                    kidsHtml +
                    "</div>"
                  );
                })
                .join("");
              gridItems.push(
                '<div class="m-branches span-2 ' +
                  (row.solo ? "one" : "even") +
                  '">' +
                  branchBlocks +
                  "</div>"
              );
            }
            var actDirect = R.filterMonitorActiveWorkers(card.directWorkers);
            if (actDirect.length > 0) {
              var pickedD = R.pickVisibleWorkers(actDirect, R.MAX_VISIBLE_WORKERS);
              var dKey = "mon-dir:" + card.groupKey;
              var dOpen = Boolean(ctx.openMore[dKey]);
              var dList = dOpen ? pickedD.visible.concat(pickedD.folded) : pickedD.visible;
              var dItems = dList
                .map(function (dw, di) {
                  var spanOdd = dList.length % 2 === 1 && di === dList.length - 1;
                  return renderMonitorWorkerTile(dw, spanOdd, ctx);
                })
                .join("");
              gridItems.push(
                '<div class="m-direct-grid span-2">' +
                  dItems +
                  (pickedD.folded.length > 0
                    ? '<button type="button" class="m-more-btn span-2" data-act="toggleMore" data-more-key="' +
                      esc(dKey) +
                      '">' +
                      (dOpen ? "▾ 收起" : "▸ 还有 " + pickedD.folded.length + " 个") +
                      "</button>"
                    : "") +
                  "</div>"
              );
            }
            // A6 + A7: Peer conversations in dedicated 2-col grid with odd last spanning full width;
            // receipts & staged strips always render OUTSIDE the 2-col tile grid!
            if (card.peerConvs.length > 0) {
              var peerTiles = card.peerConvs
                .map(function (pc, pIdx) {
                  var isP = ctx.openPeekId === pc.itemId;
                  var spanOdd = card.peerConvs.length % 2 === 1 && pIdx === card.peerConvs.length - 1;
                  return (
                    '<div class="tile tier-mini' +
                    (spanOdd ? " span-2" : "") +
                    (isP ? " is-open" : "") +
                    (pc.stagedBatch ? " is-holding" : "") +
                    '" role="button" tabindex="0" data-patch-key="' +
                    esc(pc.itemId) +
                    '" data-item="' +
                    esc(pc.itemId) +
                    '" title="' +
                    esc(pc.tooltip) +
                    '" ' +
                    toneAttr(pc, "monitor") +
                    ">" +
                    '<div class="tile-top">' +
                    cliBadge(pc.cli, pc.resting) +
                    '<span class="tile-name cut">' +
                    esc(pc.title) +
                    "</span>" +
                    statusChip(pc) +
                    "</div>" +
                    '<div class="tile-foot"><span>' +
                    esc(pc.turnCount !== null ? pc.turnCount + " 轮" : R.cliLabel(pc.cli)) +
                    "</span><span>" +
                    esc(pc.lastEventText || "") +
                    "</span></div></div>" +
                    (isP ? ctx.renderPeekHtml(pc) : "")
                  );
                })
                .join("");
              gridItems.push('<div class="m-peer-grid span-2">' + peerTiles + "</div>");
              card.peerConvs.forEach(function (pc) {
                var sr = renderMonitorStagedAndReceipt(pc);
                if (sr) gridItems.push(sr);
              });
            }
          }

          return (
            '<div class="m-card-group" data-patch-key="m-card:' +
            esc(card.groupKey) +
            '">' +
            '<div class="sec-bar">' +
            '<button type="button" class="fold-btn grow" data-act="toggleLocalFold" data-fold-key="' +
            esc(foldKey) +
            '">' +
            '<span class="chev">' +
            (folded ? "▸" : "▾") +
            "</span>" +
            '<span class="sec-title cut">' +
            esc(card.cardName) +
            "</span>" +
            '<span class="fold-meta">' +
            esc(
              (typeof card.turns24h === "number" ? card.turns24h + " 次/24h · " : "") +
                card.runningCount +
                " 运行"
            ) +
            "</span></button>" +
            (card.cardId && m.supportsDelegation
              ? '<button type="button" class="mini-btn" data-act="openMonitorDelegate" data-mode="delegate" data-card-id="' +
                esc(card.cardId) +
                '" data-drop-action="delegate">＋委派</button>' +
                '<button type="button" class="mini-btn" data-act="openMonitorDelegate" data-mode="commander" data-card-id="' +
                esc(card.cardId) +
                '" data-drop-action="commander">＋Cmd</button>'
              : "") +
            (card.cardId
              ? '<button type="button" class="mini-btn" data-act="openRoundtableCreate" data-card-id="' +
                esc(card.cardId) +
                '" data-drop-action="roundtable">＋圆桌</button>'
              : "") +
            "</div>" +
            (!folded ? '<div class="tile-grid">' + gridItems.join("") + "</div>" : "") +
            "</div>"
          );
        })
        .join("");

      tilesSecHtml =
        '<section class="tiles-sec">' +
        '<div class="sec-bar"><span class="sec-title">进行中与待处理</span>' +
        (bdSummary ? '<span class="fold-meta">' + esc(bdSummary) + "</span>" : "") +
        '<span class="sec-hint">单击展开 · 双击定位 · 拖动交接</span></div>' +
        cardBlocks +
        "</section>";
    }

    // Section 2: Timeline (visible right below Live Tiles per merged NOTES.md!)
    var tlSecHtml =
      '<section class="tl-sec" data-timeline-board-mount="1">' +
      ctx.renderTimelineSvg({ model: m, style: "merged" }) +
      "</section>";

    // Section 3: Compact Quota
    var quotaSecHtml = renderMonitorQuotaSection(m.quota);

    // Section 4: Roundtables
    var rtSecHtml = renderMonitorRoundtablesSection(m, ctx);

    // Section 5: Folded Full Tree & Completed
    var treeSecHtml = renderMonitorFullTreeSection(m, ctx);

    return (
      '<div class="merged-mon">' +
      headHtml +
      '<div class="mon-body">' +
      banners +
      tilesSecHtml +
      tlSecHtml +
      quotaSecHtml +
      rtSecHtml +
      treeSecHtml +
      "</div></div>"
    );
  }

  // ==================== SIDEBAR ("紧凑") ====================
  function renderSidebarConvRow(conv, ctx) {
    var isPeek = ctx.openPeekId === conv.itemId;
    var qs = conv.quickSend;
    var qsHtml = "";
    if (conv.sessionKey && qs) {
      qsHtml =
        '<span class="qs">' +
        '<button type="button" class="qs-main" data-act="quickSendMain" data-card-id="' +
        esc(conv.cardId || "") +
        '" data-session-key="' +
        esc(conv.sessionKey) +
        '" data-target-key="' +
        esc(qs.targetKey || "") +
        '" title="' +
        esc(qs.mainTooltip || qs.tooltip || "发送最新一轮") +
        '"' +
        (qs.disabled ? " disabled" : "") +
        ">→ " +
        esc(String(qs.mainLabel || "交接").replace(/^→\s*/, "")) +
        "</button>" +
        '<button type="button" class="qs-caret" data-act="toggleQuickSendPicker" data-card-id="' +
        esc(conv.cardId || "") +
        '" data-session-key="' +
        esc(conv.sessionKey) +
        '" aria-label="选择目标">▾</button></span>';
    }

    var metaParts = [];
    if (conv.turnCount !== null) metaParts.push(conv.turnCount + " 轮");
    if (conv.isClosed) metaParts.push("双击恢复");
    else if (conv.promptAgeText) metaParts.push(conv.promptAgeText);

    var html =
      '<div class="conv-tile' +
      (conv.isClosed ? " is-closed" : "") +
      (conv.status === "waiting_for_approval" ? " is-attn" : "") +
      (isPeek ? " is-open" : "") +
      (conv.isSelected ? " is-sel" : "") +
      (conv.stagedBatch ? " is-holding" : "") +
      '" role="button" tabindex="0" data-patch-key="' +
      esc(conv.itemId) +
      '" data-item="' +
      esc(conv.itemId) +
      '" aria-expanded="' +
      (isPeek ? "true" : "false") +
      '" title="' +
      esc(conv.tooltip) +
      '" ' +
      toneAttr(conv, "sidebar") +
      ">" +
      '<div class="conv-l1">' +
      cliBadge(conv.cli, conv.resting) +
      '<span class="conv-title cut">' +
      esc(conv.title) +
      "</span>" +
      (conv.isMainConv ? '<span class="role-tag">主对话</span>' : "") +
      statusChip(conv) +
      (conv.cardId
        ? '<button type="button" class="more-btn" data-act="rowMenu" data-card-id="' +
          esc(conv.cardId) +
          '" data-member-key="' +
          esc(conv.memberKey) +
          '" aria-label="会话菜单">…</button>'
        : "") +
      "</div>" +
      (conv.note
        ? '<button type="button" class="conv-note cut" data-act="editSessionNote" data-session-key="' +
          esc(conv.sessionKey || "") +
          '">📝 ' +
          esc(conv.note) +
          "</button>"
        : "") +
      '<div class="conv-l2">' +
      '<span class="conv-meta cut">' +
      esc(metaParts.join(" · ")) +
      "</span>" +
      qsHtml +
      "</div></div>";
    if (isPeek) html += ctx.renderPeekHtml(conv);
    html += ctx.renderQuickSendPickerHtml(conv, ctx.model);
    return html;
  }

  function renderSidebarTaskRow(task, slim, ctx) {
    var isPeek = ctx.openPeekId === task.itemId;
    var isLate = task.isOverdue && task.status !== "failed";
    var isFail = task.status === "failed";
    var html = "";

    if (slim) {
      html =
        '<div class="sb-task is-slim' +
        (isLate ? " is-overdue" : "") +
        (isFail ? " is-failed" : "") +
        (task.isUnread ? " is-unread" : "") +
        (isPeek ? " is-open" : "") +
        '" role="button" tabindex="0" data-patch-key="' +
        esc(task.itemId) +
        '" data-item="' +
        esc(task.itemId) +
        '" title="' +
        esc(task.tooltip) +
        '" ' +
        toneAttr(task, "sidebar") +
        ">" +
        '<div class="sb-task-l1">' +
        cliBadge(task.cli, task.resting) +
        '<span class="sb-task-name cut loa-twin-title">' +
        esc(task.shortTitle) +
        "</span>" +
        (isLate && task.overrunText
          ? '<span class="chip chip-overdue">⏱ 超时 ' + esc(task.overrunText) + "</span>"
          : statusChip(task)) +
        "</div></div>";
    } else {
      var l2Bits = [];
      if (task.waitingChildren) l2Bits.push(task.waitingHeadline || "调度中");
      else if (isLate) l2Bits.push(task.overrunText ? "超时 " + task.overrunText : "已超时");
      else if (task.etaSummaryText) l2Bits.push(task.etaSummaryText);
      else if (task.elapsedText) l2Bits.push(task.elapsedText);
      var costTxt = R.formatCompactCostText(
        task.costText || (task.usage && task.usage.costText) || ""
      );
      if (costTxt) l2Bits.push(costTxt);

      html =
        '<div class="sb-task' +
        (isLate ? " is-overdue" : "") +
        (isFail ? " is-failed" : "") +
        (task.isUnread ? " is-unread" : "") +
        (isPeek ? " is-open" : "") +
        '" role="button" tabindex="0" data-patch-key="' +
        esc(task.itemId) +
        '" data-item="' +
        esc(task.itemId) +
        '" aria-expanded="' +
        (isPeek ? "true" : "false") +
        '" title="' +
        esc(task.tooltip) +
        '" ' +
        toneAttr(task, "sidebar") +
        ">" +
        '<div class="sb-task-l1">' +
        cliBadge(task.cli, task.resting) +
        '<span class="sb-task-name cut loa-twin-title">' +
        esc(task.shortTitle) +
        "</span>" +
        (task.roundBadgeText ? '<span class="role-tag">' + esc(task.roundBadgeText) + "</span>" : "") +
        (task.hasChildren
          ? '<button type="button" class="more-btn" data-act="toggleTreeNode" data-node-key="' +
            esc(task.nodeKey) +
            '" data-task-id="' +
            esc(task.taskId) +
            '" aria-label="展开或收起">' +
            (task.isExpanded ? "▾" : "▸") +
            "</button>"
          : "") +
        '<button type="button" class="more-btn" data-act="taskMenu" data-task-id="' +
        esc(task.taskId) +
        '" aria-label="任务菜单">…</button>' +
        "</div>" +
        '<div class="sb-task-l2">' +
        statusChip(task) +
        '<span class="cut grow">' +
        esc(l2Bits.join(" · ")) +
        "</span>" +
        (task.partialPermissionDenied
          ? '<button type="button" class="u-link" data-act="openTaskPermissions" data-task-id="' +
            esc(task.taskId) +
            '">权限</button>'
          : "") +
        (task.isActive
          ? '<button type="button" class="u-link" data-act="openSendToTask" data-task-id="' +
            esc(task.taskId) +
            '">' +
            (task.inboxUnackedCount ? "待查收" : task.isCommander ? "汇报" : "发指令") +
            "</button>"
          : '<button type="button" class="u-link" data-act="openTaskResult" data-task-id="' +
            esc(task.taskId) +
            '">查看</button>') +
        "</div></div>";
    }
    if (isPeek) html += ctx.renderPeekHtml(task);
    html += ctx.renderInlineTaskBoxHtml(task, ctx.model);
    return html;
  }

  function renderSidebarTaskTree(tasks, parentTitle, ctx) {
    if (!Array.isArray(tasks) || tasks.length === 0) return "";
    var slimSet = R.computeSidebarSlimIds(tasks, R.MAX_VISIBLE_WORKERS);
    var canPair =
      tasks.length === 2 &&
      tasks.every(function (t) {
        return !t.hasChildren;
      }) &&
      R.canPairSidebarWorkers(tasks, parentTitle, ctx.containerWidth);

    if (canPair) {
      return (
        '<div class="sb-children loa-twins sb-twins">' +
        tasks
          .map(function (t) {
            return renderSidebarTaskRow(t, false, ctx);
          })
          .join("") +
        "</div>"
      );
    }

    return (
      '<div class="sb-children">' +
      tasks
        .map(function (t) {
          var isSlim = Boolean(slimSet[t.itemId] || slimSet[t.taskId]);
          return (
            renderSidebarTaskRow(t, isSlim, ctx) +
            (t.hasChildren && t.isExpanded ? renderSidebarTaskTree(t.children, t.title, ctx) : "")
          );
        })
        .join("") +
      "</div>"
    );
  }

  function renderSidebarPendingAndReceipts(card, ctx) {
    var handoffsOpen = Boolean(ctx && ctx.openMore["handoffs:" + card.cardId]);
    var staged = [];
    var receipts = [];
    (card.pendingBatches || []).forEach(function (b) {
      if (b.status === "staged") staged.push(b);
      else receipts.push(b);
    });
    var html = "";
    if (staged.length > 0) {
      html +=
        '<div class="undeliv-box">' +
        staged
          .map(function (b) {
            return (
              '<div class="undeliv-item" data-patch-key="m-staged:' +
              esc(b.batchId) +
              '">' +
              '<div class="undeliv-top"><i class="undeliv-dot"></i>' +
              '<span class="undeliv-route cut">待附 → ' +
              esc(b.targetLabel) +
              "</span>" +
              '<span class="mono mut">' +
              esc(b.combinedBudgetText || "") +
              "</span></div>" +
              (b.needsReconfirm
                ? '<div class="loa-peek-warn">需重新放行 <button type="button" class="u-link" data-act="reconfirmBatch" data-target-key="' +
                  esc(b.targetKey) +
                  '" data-batch-id="' +
                  esc(b.batchId) +
                  '" data-revision="' +
                  esc(b.revision) +
                  '">确认</button></div>'
                : "") +
              (b.items || [])
                .map(function (it) {
                  return (
                    '<div class="undeliv-prev">' +
                    esc(it.sourceLabel + " " + it.turnsText + " · " + it.modeLabel) +
                    "</div>" +
                    '<div class="undeliv-acts">' +
                    '<button type="button" class="u-link" data-act="previewItem" data-batch-id="' +
                    esc(b.batchId) +
                    '" data-target-key="' +
                    esc(b.targetKey) +
                    '" data-item-id="' +
                    esc(it.itemId) +
                    '">预览</button>' +
                    (it.canModify
                      ? '<button type="button" class="u-link" data-act="editItem" data-batch-id="' +
                        esc(b.batchId) +
                        '" data-target-key="' +
                        esc(b.targetKey) +
                        '" data-item-id="' +
                        esc(it.itemId) +
                        '">修改</button>' +
                        '<button type="button" class="u-link muted" data-act="unstageItem" data-batch-id="' +
                        esc(b.batchId) +
                        '" data-target-key="' +
                        esc(b.targetKey) +
                        '" data-revision="' +
                        esc(b.revision) +
                        '" data-item-id="' +
                        esc(it.itemId) +
                        '">撤销</button>'
                      : "") +
                    "</div>"
                  );
                })
                .join("") +
              '<div class="undeliv-acts">' +
              '<button type="button" class="u-link" data-act="goToTarget" data-target-key="' +
              esc(b.targetKey) +
              '">' +
              esc(b.goButtonLabel || "去目标") +
              "</button>" +
              (b.canModify
                ? '<button type="button" class="u-link muted end" data-act="unstageBatch" data-target-key="' +
                  esc(b.targetKey) +
                  '" data-batch-id="' +
                  esc(b.batchId) +
                  '" data-revision="' +
                  esc(b.revision) +
                  '">清空</button>'
                : "") +
              "</div></div>"
            );
          })
          .join("") +
        "</div>";
    }
    if (receipts.length > 0 || (card.recentHandoffs && card.recentHandoffs.length > 0)) {
      html += '<div class="deliv-strip">';
      receipts.forEach(function (rb) {
        var lbl =
          rb.status === "attached"
            ? "✓ 已附"
            : rb.status === "verifying"
            ? "✓ 已附·核对中"
            : rb.statusChipText || "回执";
        html +=
          '<div class="deliv-line">' +
          '<span class="deliv-ok">' +
          esc(lbl) +
          "</span>" +
          '<span class="deliv-txt cut">' +
          esc(rb.attachedReceiptText || rb.targetLabel) +
          "</span>" +
          (rb.canViewReceipt
            ? '<button type="button" class="u-link" data-act="viewReceipt" data-batch-id="' +
              esc(rb.batchId) +
              '">查看</button>' +
              '<button type="button" class="u-link muted" data-act="copyReceipt" data-batch-id="' +
              esc(rb.batchId) +
              '">复制</button>'
            : "") +
          (rb.canReverify
            ? '<button type="button" class="u-link" data-act="reverifyReceipt" data-batch-id="' +
              esc(rb.batchId) +
              '">核对</button>'
            : "") +
          (rb.canDismiss
            ? '<button type="button" class="u-link muted" data-act="dismissReceipt" data-batch-id="' +
              esc(rb.batchId) +
              '">取消</button>'
            : "") +
          "</div>";
      });
      if (card.recentHandoffs && card.recentHandoffs.length > 0) {
        html +=
          '<button type="button" class="u-link muted" data-act="toggleMore" data-more-key="handoffs:' +
          esc(card.cardId) +
          '">' +
          (handoffsOpen ? "▾" : "▸") +
          " 交接记录 " +
          Math.min(3, card.recentHandoffs.length) +
          "</button>";
      }
      (handoffsOpen ? card.recentHandoffs : []).slice(0, 3).forEach(function (h) {
        html +=
          '<div class="deliv-line" title="' +
          esc(h.rawText || "") +
          '"><span class="deliv-time">' +
          esc(h.timeHHMM || "") +
          '</span><span class="deliv-txt cut">' +
          esc(h.sourceLabel + " " + h.turnsCompact + " → " + h.targetLabel) +
          "</span></div>";
      });
      html += "</div>";
    }
    return html;
  }

  function renderSidebarReadiness(model) {
    var r = model.readiness || {};
    var pyTxt =
      r.pythonOk === true
        ? "✓ Python " + (r.pythonVersion || "3.11+")
        : r.pythonOk === false
        ? "✗ Python 未就绪"
        : "… Python 检测中";
    var coreTxt =
      r.coreStatus === "compatible"
        ? "✓ Core " + (r.coreVersion || "就绪")
        : r.coreStatus === "incompatible"
        ? "⚠ Core 需重启插件"
        : r.coreStatus === "unknown"
        ? "✗ Core 未就绪"
        : "… Core 检测中";
    var clis = model.installedClis;
    var cliHtml = clis
      ? ["claude", "codex", "agy"]
          .map(function (c) {
            return (
              '<span class="chip ' +
              (clis[c] ? "chip-ok" : "chip-muted") +
              '">' +
              esc(R.cliLabel(c) + (clis[c] ? " ✓" : " —")) +
              "</span>"
            );
          })
          .join("")
      : '<span class="chip chip-muted">CLI 检测中…</span>';

    return (
      '<div class="sb-empty-box" data-section="first-run-readiness">' +
      "<strong>还没有卡片</strong>" +
      '<p class="loa-peek-muted">确认运行环境后，新建卡片或直接启动终端。</p>' +
      '<div class="sb-readiness-pills">' +
      '<span class="chip ' +
      (r.pythonOk === true ? "chip-ok" : r.pythonOk === false ? "chip-fail" : "chip-muted") +
      '">' +
      esc(pyTxt) +
      "</span>" +
      '<span class="chip ' +
      (r.coreStatus === "compatible" ? "chip-ok" : r.coreStatus === "incompatible" ? "chip-overdue" : "chip-muted") +
      '">' +
      esc(coreTxt) +
      "</span>" +
      cliHtml +
      "</div>" +
      (r.pythonOk === false
        ? '<div class="loa-peek-err">' +
          esc(r.pythonHelp || r.pythonError || "需要 Python 3.11+") +
          ' <button type="button" class="u-link" data-act="openPythonSettings">配置 Python</button></div>'
        : "") +
      '<div class="undeliv-acts">' +
      '<button type="button" class="u-link" data-act="runDoctor">环境诊断</button>' +
      '<button type="button" class="u-link" data-act="applyHooks">应用 Hooks</button>' +
      '<button type="button" class="u-link" data-act="installSkills">安装 Skills</button>' +
      "</div>" +
      '<button type="button" class="loa-btn-sm loa-btn-pri" data-act="createCard">＋ 新卡片</button>' +
      "</div>"
    );
  }

  function renderSidebar(ctx) {
    var m = ctx.model;
    var barHtml =
      '<header class="sb-bar" data-patch-key="m-sb-bar">' +
      '<button type="button" class="sb-btn" data-act="createCard">＋ 新卡片</button>' +
      '<div class="sb-bar-right">' +
      '<button type="button" class="sb-btn muted" data-act="openMonitor">监视窗</button>' +
      '<button type="button" class="sb-btn muted" data-act="openSettings">设置</button>' +
      '<button type="button" class="sb-btn muted" data-act="openOverflowMenu" aria-label="更多操作与界面风格">…</button>' +
      "</div></header>";

    var banners = "";
    if (m.restartBannerText) {
      banners +=
        '<div class="m-banner is-err"><span>' +
        esc(m.restartBannerText) +
        '</span><span><button type="button" class="u-link" data-act="restartExtensionHost">重启插件</button> <button type="button" class="u-link" data-act="openExtensionsView">扩展面板</button></span></div>';
    }
    if (m.paused) {
      banners +=
        '<div class="m-banner is-warn"><span>桥接已暂停（钩子放行）</span><button type="button" class="u-link" data-act="togglePause">恢复</button></div>';
    }

    var cardsHtml = "";
    if (m.cards.length === 0) {
      cardsHtml = renderSidebarReadiness(m);
    } else {
      cardsHtml = m.cards
        .map(function (card) {
          var bodyHtml = "";
          if (!card.collapsed) {
            var dispatchBar =
              '<div class="sb-dispatch">' +
              (m.supportsDelegation
                ? '<button type="button" class="u-link" data-act="openDelegateForm" data-mode="delegate" data-card-id="' +
                  esc(card.cardId) +
                  '" data-drop-action="delegate">＋委派</button>' +
                  '<button type="button" class="u-link" data-act="openDelegateForm" data-mode="commander" data-card-id="' +
                  esc(card.cardId) +
                  '" data-drop-action="commander">＋Commander</button>'
                : "") +
              '<button type="button" class="u-link" data-act="openRoundtableCreate" data-card-id="' +
              esc(card.cardId) +
              '" data-drop-action="roundtable">＋圆桌</button>' +
              '<button type="button" class="u-link muted end" data-act="editCardNote" data-card-id="' +
              esc(card.cardId) +
              '">备注</button>' +
              "</div>";

            var convsHtml =
              card.conversations.length > 0
                ? card.conversations
                    .map(function (cv) {
                      return (
                        renderSidebarConvRow(cv, ctx) +
                        renderSidebarTaskTree(cv.activeTasks, cv.title, ctx) +
                        (cv.finishedCount > 0
                          ? '<button type="button" class="sb-fold" data-act="toggleFinishedTasks" data-card-id="' +
                            esc(card.cardId) +
                            '" data-node-key="' +
                            esc(cv.finishedNodeKey) +
                            '"><span>' +
                            (cv.finishedExpanded ? "▾" : "▸") +
                            " 已完成 (" +
                            esc(cv.finishedCount) +
                            ")</span></button>" +
                            (cv.finishedExpanded
                              ? renderSidebarTaskTree(cv.finishedTasks, cv.title, ctx)
                              : "")
                          : "")
                      );
                    })
                    .join("")
                : '<div class="loa-empty"><button type="button" class="u-link" data-act="addExistingToCard" data-card-id="' +
                  esc(card.cardId) +
                  '">添加已有对话</button> · <button type="button" class="u-link" data-act="newTerminalInCard" data-card-id="' +
                  esc(card.cardId) +
                  '">新开终端</button></div>';

            var directHtml =
              card.cardDirectActive.length > 0
                ? renderSidebarTaskTree(card.cardDirectActive, "", ctx)
                : "";
            var directFin =
              card.cardDirectFinishedCount > 0
                ? '<button type="button" class="sb-fold" data-act="toggleFinishedTasks" data-card-id="' +
                  esc(card.cardId) +
                  '" data-node-key="' +
                  esc(card.cardDirectFinishedNodeKey) +
                  '"><span>' +
                  (card.cardDirectFinishedExpanded ? "▾" : "▸") +
                  " 已完成 (" +
                  esc(card.cardDirectFinishedCount) +
                  ")</span></button>" +
                  (card.cardDirectFinishedExpanded
                    ? renderSidebarTaskTree(card.cardDirectFinished, "", ctx)
                    : "")
                : "";

            var rtGroupOpen = Boolean(
              m.roundtableUi && m.roundtableUi.groupExpanded && m.roundtableUi.groupExpanded[card.cardId]
            );
            var rtHtml =
              card.roundtables.length > 0
                ? '<button type="button" class="sb-fold" data-act="roundtableGroupToggle" data-card-id="' +
                  esc(card.cardId) +
                  '" data-expanded="' +
                  (rtGroupOpen ? "true" : "false") +
                  '"><span>' +
                  (rtGroupOpen ? "▾" : "▸") +
                  " 圆桌 (" +
                  esc(card.roundtables.length) +
                  ")</span></button>" +
                  (rtGroupOpen
                    ? card.roundtables
                        .map(function (rt) {
                          var exp =
                            m.roundtableUi &&
                            Array.isArray(m.roundtableUi.expandedIds) &&
                            m.roundtableUi.expandedIds.indexOf(rt.roundtableId) >= 0;
                          return (
                            '<button type="button" class="rt-line" data-act="roundtableToggle" data-rt-id="' +
                            esc(rt.roundtableId) +
                            '" data-drop-action="roundtable" data-card-id="' +
                            esc(card.cardId) +
                            '"><span class="rt-title cut">' +
                            esc(rt.title) +
                            '</span><span class="rt-meta">R' +
                            esc(rt.currentRound) +
                            "/" +
                            esc(rt.maxRounds) +
                            "</span></button>" +
                            (exp ? ctx.renderRoundtablesHtml(rt, m.roundtableUi) : "")
                          );
                        })
                        .join("")
                    : "")
                : "";

            var noteHtml = card.note
              ? '<button type="button" class="sb-card-note cut" data-act="editCardNote" data-card-id="' +
                esc(card.cardId) +
                '">📝 ' +
                esc(card.note) +
                "</button>"
              : "";

            bodyHtml =
              '<div class="sb-card-body">' +
              dispatchBar +
              ctx.renderDelegateFormHtml(card, m) +
              convsHtml +
              directHtml +
              directFin +
              rtHtml +
              noteHtml +
              "</div>" +
              renderSidebarPendingAndReceipts(card, ctx);
          }

          return (
            '<section class="sb-card" data-patch-key="m-scard:' +
            esc(card.cardId) +
            '">' +
            '<div class="sb-card-hdr">' +
            '<button type="button" class="chev-btn" data-act="toggleCollapse" data-card-id="' +
            esc(card.cardId) +
            '" data-collapsed="' +
            (card.collapsed ? "true" : "false") +
            '" aria-expanded="' +
            (card.collapsed ? "false" : "true") +
            '" aria-label="折叠或展开">' +
            (card.collapsed ? "▸" : "▾") +
            "</button>" +
            '<span class="sb-card-title cut" data-act="toggleCollapse" data-card-id="' +
            esc(card.cardId) +
            '" data-collapsed="' +
            (card.collapsed ? "true" : "false") +
            '">' +
            esc(card.cardName) +
            "</span>" +
            (card.hasUnreadTasks ? '<i class="undeliv-dot" title="有未读结果"></i>' : "") +
            '<button type="button" class="sb-btn" data-act="addToCard" data-card-id="' +
            esc(card.cardId) +
            '">＋对话</button>' +
            '<button type="button" class="more-btn" data-act="cardMenu" data-card-id="' +
            esc(card.cardId) +
            '" aria-label="卡片菜单">…</button>' +
            "</div>" +
            bodyHtml +
            "</section>"
          );
        })
        .join("");
    }

    var extra = "";
    if (m.ungrouped && m.ungrouped.hasTasks) {
      extra +=
        '<section class="sb-card"><div class="sb-card-hdr"><span class="sb-card-title">未归属</span></div>' +
        '<div class="sb-card-body">' +
        m.ungrouped.conversations
          .map(function (cv) {
            return renderSidebarConvRow(cv, ctx) + renderSidebarTaskTree(cv.activeTasks, cv.title, ctx);
          })
          .join("") +
        renderSidebarTaskTree(m.ungrouped.directActive, "", ctx) +
        "</div></section>";
    }
    if (m.ownerUnverified && m.ownerUnverified.hasTasks) {
      extra +=
        '<section class="sb-card"><div class="sb-card-hdr"><span class="sb-card-title">归属待核对</span></div>' +
        '<div class="sb-card-body">' +
        renderSidebarTaskTree(m.ownerUnverified.active, "", ctx) +
        "</div></section>";
    }

    var footer =
      '<div class="sb-footer" data-patch-key="m-sb-foot">' +
      '<span class="mut">新建终端</span>' +
      '<div class="sb-cli-btns">' +
      (m.launchClis || ["claude", "codex", "agy"])
        .map(function (c) {
          var avail = !m.installedClis || m.installedClis[c] !== false;
          return (
            '<button type="button" class="sb-cli-btn" data-cli="' +
            esc(c) +
            '" data-act="launchNewCli" data-cli-kind="' +
            esc(c) +
            '"' +
            (avail ? "" : " disabled") +
            "><i></i>" +
            esc(R.cliLabel(c)) +
            "</button>"
          );
        })
        .join("") +
      "</div></div>";

    return '<div class="merged-sb">' + barHtml + banners + cardsHtml + extra + footer + "</div>";
  }

  root.LoaMergedRenderer = {
    id: "merged",
    name: "紧凑",
    renderMonitor: renderMonitor,
    renderSidebar: renderSidebar,
  };
})(typeof globalThis !== "undefined" ? globalThis : this);
