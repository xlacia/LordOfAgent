# LordOfAgent

English | [简体中文](README.zh-CN.md)

**LordOfAgent (LoA)** is a local-first VS Code extension and stdlib-only Python runtime for organizing interactive sessions, read-only turn sharing, background delegation, and multi-party roundtables across **Claude Code**, **Codex CLI**, and **Antigravity (`agy`)**.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="Docs/images/hero-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="Docs/images/hero-light.png">
    <img src="Docs/images/hero-dark.png" alt="LordOfAgent sidebar and monitor side by side" width="850">
  </picture>
  <br>
  <sub>Sidebar and monitor side by side in the default <b>总谱</b> style. All cards, transcripts, tasks, and quotas shown are invented example data.</sub>
</p>

**Status:** public preview (`0.9.3`), Windows first (macOS experimental). The extension UI is currently in Chinese; commands, docs, and logs are in English.

## What It Solves

Running several coding-agent CLIs at once usually means copying replies across terminals, asking one agent to review another by hand, and losing track of background jobs. LoA keeps each CLI's own native terminal UI inside VS Code and adds a thin local coordination layer:

- **Task cards** group related conversations, background workers, commanders, and roundtables.
- **Staged turn sharing** passes recent turns from one conversation into another's next prompt as marked read-only context, without injecting raw keystrokes.
- **Background delegation** runs detached Codex or `agy` workers and commanders (with optional `--isolate` workspace copies), tracks deadlines, and handles mid-run messages.
- **Multi-party roundtables** run blind opening rounds, reciprocal critique, and versioned propositions that end in recorded consensus or explicit reservations.
- **Near-zero context overhead**: LoA adds no system prompts, registers no MCP tool schemas, and returns empty hook output on normal turns (0 tokens injected). Extra text enters context only when you stage a hand-over (~150 chars of framing around your chosen turns) or opt in to the 4 skill templates (~400 tokens of index metadata total).

Works with any subset of the supported CLIs, including a single installed CLI.

## Features

### Sidebar, Card Menu, and Drag Hand-Over

The sidebar tracks every card, its live conversations, dispatched commanders and workers, recent handoffs, and quick launchers for new terminals. Use a card's `＋` menu to start a CLI, attach an existing conversation, delegate work, or open a roundtable; drag a conversation onto another row or drop bar to stage its latest turn (or press `Ctrl+Alt+H` to pick turns and attach files).

<p align="center">
  <img src="Docs/images/sidebar.png" alt="LordOfAgent sidebar view" width="340">
  <br>
  <sub>Sidebar showing two task cards, active conversations, commander/worker trees, and recent handoff receipt (invented example data).</sub>
</p>

<table align="center">
  <tr>
    <td align="center" valign="top">
      <img src="Docs/images/card-menu.png" alt="Card plus menu" width="350">
      <br><sub>Card <code>＋</code> menu: launch a CLI, add a session, delegate, or start a roundtable (invented example data).</sub>
    </td>
    <td align="center" valign="top">
      <img src="Docs/images/drag-handover.png" alt="Drag hand-over in sidebar" width="350">
      <br><sub>Dragging a conversation highlights valid drop targets and stages the latest turn on release (invented example data).</sub>
    </td>
  </tr>
</table>

### Shared-Axis Monitor

`LordOfAgent: 打开监视窗` puts conversations, commanders, workers, and roundtables on one shared time axis (3, 8, or 24 hours) with usage curves, plan quota meters, overdue markers, and items needing attention pinned at the top. A compact single-column style (**紧凑**) is also available in Settings.

<p align="center">
  <img src="Docs/images/monitor.png" alt="LordOfAgent monitor window" width="680">
  <br>
  <sub>Monitor showing priority alerts, 7d/5h plan meters, usage curves, commander and worker blocks, and a roundtable row (invented example data).</sub>
</p>

### Read What Was Said in Place

Click any conversation, worker, or roundtable to inspect its latest prompt, reply, open question, or progress directly in place. Excerpts are extracted from local transcripts by fixed rules with no model calls; double-click a conversation to jump to its terminal.

<p align="center">
  <img src="Docs/images/detail-reply.png" alt="Opened conversation detail showing latest reply and open question" width="680">
  <br>
  <sub>Opened conversation showing the open question, latest turn, and earlier turn from local transcript rules (invented example data).</sub>
</p>

### Multi-Party Roundtable

`hub roundtable` coordinates a host and reviewers through blind answers and cross-review rounds. Opening a roundtable displays each CLI's usage curve over the round timeline alongside per-round stances and final agreed or reserved points; experiment outputs enter packets by reference (path, SHA-256, and short summary).

<p align="center">
  <img src="Docs/images/roundtable.png" alt="Opened roundtable with three CLI usage curves and conclusion points" width="680">
  <br>
  <sub>Opened roundtable showing overlaid Claude, Codex, and agy usage curves, round stances, and recorded consensus with one reservation (invented example data).</sub>
</p>

## Install

Requires **Windows 10/11** (macOS experimental), **VS Code `^1.90.0`**, **Python `>= 3.11`** (stdlib only, zero `pip` packages), and at least one supported CLI. Background Codex workers additionally use **Node.js `>= 18`**.

1. Download `lordofagent-0.9.3.vsix` from [GitHub Releases](https://github.com/xlacia/LordOfAgent/releases).
2. In VS Code, open **Extensions** → `...` → **Install from VSIX...** → select `lordofagent-0.9.3.vsix`.
3. On activation, LoA verifies Python `>= 3.11` and deploys its bundled versioned runtime into `%LOCALAPPDATA%\LordOfAgent\runtime\` (or `~/Library/Application Support/LordOfAgent/runtime/` on macOS).

To package from source (`Node.js >= 22`), see [Build from Source](Docs/REFERENCE.md#build-from-source).

## First Run

1. **Check readiness**: before creating a card, the empty sidebar displays Python/core status, detected CLIs, and links to diagnostics, hooks, and skills. Setting a valid `lordOfAgent.pythonPath` recovers activation without reloading VS Code.
2. **Run diagnostics**: execute `LordOfAgent: 环境与版本诊断 (doctor)` from the Command Palette to check terminals, hooks, delegation, and usage tracking.
3. **Preview and apply hooks**: run `LordOfAgent: 应用 Hooks（备份后写入）` (or open **Settings → Hooks 与诊断**) to inspect the unified diff before writing. Existing configs are backed up and third-party hooks stay intact. Codex users run `/hooks` once in an interactive Codex terminal to trust installed entries.
4. **Optional agent skills**: run `LordOfAgent: 安装通用技能模板 (skills)` to add missing templates (`commander`, `delegate-to-others`, `read-conversation`, `roundtable`) into `~/.agents/skills` without overwriting local files.

## Accounts, Privacy, and Boundaries

- **Official interfaces only**: LoA interacts with each CLI strictly through its terminals, hooks, session files, and official command line. It does not proxy or re-route model traffic and does not reuse or send login tokens.
- **Local-first storage**: config, state, runtimes, and task logs live outside git repositories under `%LOCALAPPDATA%\LordOfAgent\`. Fresh installs default to managed-only capture, `telemetry = false`, and no broad scans under CLI session homes.
- **Minimal network surface**: outbound requests go only to your official CLIs and, when `pricing.autoFetchLiteLLM` is on, on-demand fetches of the public LiteLLM model price list.
- **Independent project**: LordOfAgent is not affiliated with Anthropic, OpenAI, or Google.

Full policy matrix, exact read/storage paths, retention rules, and file-by-file ownership-verified cleanup live in [Docs/REFERENCE.md](Docs/REFERENCE.md).

## Limitations

- **Public preview, Windows first**: macOS is experimental (interactive terminals, cards, hooks, staging, monitor, and cleanup work; background delegation and macOS PID inspection are unsupported in `0.9.3`).
- **Chinese UI**: sidebar, monitor, and settings labels are in Chinese; CLI commands, documentation, and logs are in English.
- **Same-user trust boundary**: `config/policy.json` guards Hub channels against accidental cross-agent escalation; because agents share your OS user account, use OS user isolation, containers, or VMs for untrusted code.

## Links & License

- [Detailed Reference (Policy, Privacy, Storage, Cleanup, Limits)](Docs/REFERENCE.md) · [Extension Walkthrough](extension/README.md) · [State Schema](Docs/STATE_SCHEMA.md) · [Changelog](CHANGELOG.md)
- Released under the [MIT License](LICENSE).
