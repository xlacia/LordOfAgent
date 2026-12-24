# LordOfAgent

**LordOfAgent ("LoA")** is a local-first VS Code extension and stdlib-only Python runtime for coordinating native interactive sessions, background delegation, read-only conversation sharing, and multi-party roundtables across **Claude Code**, **Codex CLI**, and **Antigravity (`agy`)**.

It keeps all configuration, state, versioned runtimes, and task logs outside your git repositories by default, requires zero third-party Python packages, and works with any subset of the supported CLIs — including a single installed CLI.

## Why LoA

If you use several coding-agent CLIs side by side, you end up copying answers from one terminal into
another, asking one agent to review another's work by hand, and losing track of which background job
belongs to which task. LoA keeps each CLI's own native terminal UI and adds a thin coordination layer:

- **Cards** group the conversations and background tasks that belong to one piece of work.
- **Sharing** hands the latest turns of one conversation to another as clearly marked, read-only context.
- **Delegation** starts background workers on Codex or `agy` and tracks them until they finish.
- **Roundtables** let several models answer blind, critique each other round by round, and end with a
  documented agreement or a precise record of what still separates them.

LoA talks to each CLI only through its official interfaces (terminals, hooks, session files, its own
command line). It does not proxy or re-route model traffic, does not reuse login tokens, and never
launches Claude Code automatically.

**Status:** public preview, Windows first (macOS experimental). The user interface is currently in
Chinese; commands, docs and logs are in English.

---

## Requirements

| Component | Requirement | Notes |
|---|---|---|
| **Operating System** | **Windows 10 / 11** (primary) | macOS is **experimental** (see [Limitations](#limitations)). |
| **VS Code** | `^1.90.0` | Desktop VS Code with integrated terminals. |
| **Python** | **`>= 3.11`** (required) | Standard library only (zero `pip` dependencies). LoA probes `py -3`, `py -0p`, `py -3.x`, and `PATH`; an explicitly configured invalid interpreter is never silently replaced. |
| **Node.js (workers)** | `>= 18` (optional) | Needed only for background Codex delegation (`invoke_codex.js`). Not needed for interactive sessions or hooks. |
| **Node.js (build from source)** | **`>= 22`** (build only) | Tested on Node `22+` (`@vscode/vsce` and locked build devDependencies declare Node `>= 22`). Not required to install the prebuilt VSIX. |
| **AI CLIs** | Any subset of **Claude Code**, **Codex CLI**, **Antigravity (`agy`)** | **A single installed CLI works out of the box.** Missing CLIs are shown as unavailable and never silently rerouted. |

---

## Install from VSIX

You do not need a source checkout to install or use LordOfAgent.

1. Download `lordofagent-0.9.3.vsix` from the [GitHub Releases](https://github.com/xlacia/LordOfAgent/releases) page (or build it from source below).
2. In VS Code, open the **Extensions** view → click `...` → **Install from VSIX...** → select `lordofagent-0.9.3.vsix`.
3. On activation, LordOfAgent checks Python `>= 3.11` and automatically deploys its bundled versioned runtime into `%LOCALAPPDATA%\LordOfAgent\runtime\` (Windows) or `~/Library/Application Support/LordOfAgent/runtime/` (macOS).

### Build from Source

Requires **Node.js `>= 22`** (tested with Node 22+ and `npm ci`):

```powershell
cd extension
npm ci
npm run package
```

`npm run package` runs `vscode:prepublish` (`stage:runtime` + TypeScript `compile`) and writes the packaged extension to `extension/lordofagent-0.9.3.vsix` (bundling the stdlib-only Python runtime, hooks, executors, defaults, and 4 skill templates).

---

## First Run

1. **Python recovery without Reload Window**
   - If no Python `>= 3.11` is available at activation, or `lordOfAgent.pythonPath` points to an older or missing binary, LoA surfaces an actionable error naming what failed, where it was configured, and how to fix it.
   - Set a valid Python `>= 3.11` executable in VS Code Settings (`lordOfAgent.pythonPath`) or **LordOfAgent 设置 → 执行与路径**. LoA immediately deploys its bundled runtime and brings the sidebar online without reloading VS Code. Non-ASCII characters and spaces in `LOCALAPPDATA` and Python paths are supported.
2. **Empty-sidebar readiness check**
   - Before you create any cards, the sidebar shows a compact readiness summary listing Python/core status, detected CLIs (`claude`, `codex`, `agy`), and quick links to **环境诊断 (doctor)**, **配置 Hooks**, and **安装技能模板**. It hides automatically once you create your first card.
3. **Run Diagnostics (`doctor`)**
   - Run **`LordOfAgent: 环境与版本诊断 (doctor)`** from the Command Palette to inspect readiness across interactive terminals, hooks, delegation, and usage tracking.
4. **Preview and Apply Hooks**
   - Open **LordOfAgent 设置 → Hooks 与诊断** (or run **`LordOfAgent: 应用 Hooks（备份后写入）`**) to inspect the exact unified diff before writing. Existing configs are backed up, third-party hooks are preserved, and ownership is recorded in `config/hooks-install.json`.
   - **Codex CLI users**: open an interactive Codex terminal and run `/hooks` once to trust the installed entries.
5. **Optional Agent Skills**
   - Run **`LordOfAgent: 安装通用技能模板 (skills)`** to install missing skill templates (`commander`, `delegate-to-others`, `read-conversation`, `roundtable`) into `~/.agents/skills`. Existing local files are never overwritten; a diff viewer is offered for modified files.

---

## Main Features

- **Cards & Tracked VS Code Integrated Terminals**
  - Organize multi-CLI conversations into task cards in the sidebar.
  - Launch tracked VS Code integrated terminals (the card's `＋` menu, the CLI icons under **新建自由 CLI**, or `＋ 新终端`), group terminals of a card in a shared floating VS Code window, and focus or resume sessions with a double-click.
  - Stage visible turns between conversations (`→ <cli>` one-click latest turn, or `Ctrl+Alt+H` to pick turns, attach files, and preview budgets) so context attaches cleanly to the target's next prompt without injecting raw keystrokes.
- **Background Delegation & `--isolate`**
  - Dispatch detached Codex or `agy` workers and commanders via `hub delegate` or the sidebar (`＋ 委派` / `＋ Commander`), track multi-round work trees, queue follow-ups, send mid-run inbox messages, and enforce ETA/deadline checks.
  - Use `--isolate` to run a worker in an isolated workspace copy (`.work/loa_isolated/<task_id>/`) with an automatic change manifest (`isolation_manifest.json`).
  - Enable `agyIsolation` to separate headless `agy` background history from your interactive `agy` home via an allowlist-only sync.
- **Sidebar & Floating Monitor**
  - The sidebar lists every card, its conversations, and the background work each conversation dispatched. The `＋` on a card opens a new CLI, adds an existing conversation, delegates work, or starts a roundtable.
  - **`LordOfAgent: 打开监视窗`** opens the monitor: names on the left, one shared time axis on the right (3, 8 or 24 hours), a vertical line for now, and expected end times beyond it. Usage curves, dispatches, relays and roundtables sit on the same axis; conversations without activity in the window fold away.
  - Click an item to read what was last said in place: the latest reply and its open question, a worker's progress or conclusion, a roundtable's agreed points and reservations. These excerpts come from local transcripts by fixed rules, without model calls. Double-click a conversation to jump to its terminal.
  - Items that need you come first (approvals, failures, unread replies, overdue work), with optional Windows taskbar flash. Two styles are available in Settings: **总谱** (default) and **紧凑** (single column).
- **Usage & Cost Tracking**
  - Captures per-task token and model usage directly from CLI outputs (no full-history scans), supports fail-open Claude statusLine relay and per-`(cli, home)` account partitioning, and computes cost estimates against local `config/pricing.json` with optional community LiteLLM price updates.
- **Read-Only Conversation Read (`hub conversation`)**
  - Inspect recent or specific turns from another session inside the same card (`hub conversation list` / `hub conversation read`) strictly read-only, without waking, launching, or messaging the target CLI.
- **Multi-Party Roundtable (`hub roundtable`)**
  - Host-led, synchronous multi-agent deliberation with blind opening rounds, identical canonical packets, reciprocal two-way critique, versioned propositions, explicit issue tracking, quorum-gated experiments, and auditable termination.
  - Experiment outputs stay in sealed files and enter round packets **by reference** (path, SHA-256, and a concise summary `<= 600` chars) while peer answers stay verbatim.
  - Ask the host in chat to add rounds, experiments, attempts or packet size, or to authorize an experiment: the host runs it for you, the record shows it as a host relay quoting your request, and relays are capped at the roundtable's original limits (packet size at 4x). The host must be bound to a LoA task, session or terminal.
  - Dispatched experiment worker tasks (`experiment record-dispatch`, requiring a unique bound `--task-id` or unambiguous `--work-id`) are accounted for as dedicated lines in roundtable usage (historical unbound executions display as explicit unmeasured lines, and a shared task is charged once), while the host row clearly notes that host usage belongs to the user's interactive session and is not counted.

---

## Permissions & Policy

- Every hub channel (`delegate`, `stage`, `task message/cancel/extend/release-held`, `hooks`, `config`, `policy`, `cleanup`, `skills`) is gated by `config/policy.json` (60-cell caller × target × action matrix).
- Default fresh-install policy allows human users to launch, resume, and stage into all CLIs; allows agent callers (`claude`, `codex`, `agy`) to launch workers and resume only their own task tree (`owned_task_tree`) while denying `stage_into_interactive`; and hard-denies `unknown` callers everywhere.
- `claude` is configured as `note_only` (`neverLaunch: true`) for background delegation — LoA never launches or sends prompts to Claude Code automatically.
- Human UI actions use single-use loopback approval tokens bound to the SHA-256 digest of `(action, target, payload)`.
- Security-relevant VS Code settings (`pythonPath`, `coreHubPath`, `stateDir`, `sourcePath`, `terminalPrelude`) use `application` scope and ignore workspace `.vscode/settings.json`.
- **Trust boundary**: CLIs and agents run under the same OS user account, so LoA's policy engine prevents accidental cross-agent escalation over Hub channels — it is **not** an operating-system sandbox. Use OS user separation, containers, or VMs for untrusted code.

---

## Privacy & Data Storage

- **Where data is stored & what is retained**:
  - Windows: `%LOCALAPPDATA%\LordOfAgent\` (`config/`, `state/`, `runtime/`, `tasks/`)
  - macOS (experimental): `~/Library/Application Support/LordOfAgent/`
  - `config/`: `profile.json`; `roster.json`, `policy.json` and `pricing.json` once edited; install ownership manifests (`hooks-install.json`, `statusline-install.json`, `skills-install.json`), and transaction snapshots in `config/.backups/<timestamp>/`.
  - `state/`: `state.json` (compact metadata and bounded excerpts), `state/inbox/<task_id>.json`, `state/usage/` (quota caches, backfill cache, per-session rate profiles), and **`state/roundtables/<rt_id>/`** (complete roundtable charters, canonical packets, verbatim participant and host answers, ledgers, and sealed experiment outputs).
  - `tasks/<task_id>/` (or `<cwd>\tmp\loa_tasks\<task_id>\` when `taskDirMode = "cwd_tmp"`): `brief.md`, `result.md`, `log.jsonl`, `usage.json`, and wrapper logs.
- **Exact files read & opt-in account usage probes**:
  - Fresh installs default to `capture.scope = "managed"`, `storePromptBodies = false`, `storeToolOutput = false`, `telemetry = false`, `privacy.readAccountUsageFiles = false`, and `privacy.autoAgyUsageProbes = false`. Unmanaged CLI sessions are ignored on the hook fast path with zero state writes.
  - With default privacy settings (`readAccountUsageFiles = false`), usage accounting reads only `<task_dir>/usage.json` and direct verified managed transcript paths (`task.transcript_path`, managed `session.transcript_path`, and direct managed `agy` log paths) — **zero broad recursive directory enumeration** runs under CLI session homes.
  - **Transcripts shown in the interface**: the sidebar and the monitor read the transcripts of tracked sessions and tasks to show the last prompt, replies and progress. For Codex they list the folder of the known rollout file to find parts of the same session, and for inherited history the day folders given by the ancestor's id; for agy they prefer `transcript_full.jsonl` beside the known transcript. A bounded recent excerpt stays in memory only.
  - **Account identity**: to keep quotas and staged context of different accounts apart, LoA reads the account name or id (never a token value) from the CLIs' own files: Codex `auth.json` (including the claims of its `id_token`), Claude `.claude.json` and `settings.json`, and agy `.gemini/google_accounts.json` and `.gemini/antigravity-cli/account.json`. The files are parsed locally, login tokens are neither used, copied nor sent, and `doctor` masks identities unless you pass `--full`.
  - Broad filename discovery under Codex `sessions/` (budgeted) and newest rollout tail quota reads run **only** when `privacy.readAccountUsageFiles = true`. Automatic `agy usage --json` probes run **only** when `privacy.autoAgyUsageProbes = true` or on manual refresh.
- **Network traffic**: **Nothing is sent anywhere except your official CLIs and the optional public LiteLLM model price list** (`raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json`, controlled by `pricing.autoFetchLiteLLM`, used strictly on demand when a model in use lacks a local price or the local table is older than 30 days). Local edits in `config/pricing.json` always take precedence.
- **Retention, cleanup exclusions & roundtable purge**:
  - `retention.taskLogDays` defaults to `30` days. Prune expired task artifacts anytime in Settings.
  - Cleanup is strictly ownership-verified file by file (never recursive directory deletion): `cleanup apply --items hooks,statusline,skills,runtime,data` removes only verified LoA manifests, generated shims, and schema-validated LoA files under `config/`, `state/`, `state/inbox/`, and `state/usage/`. It **keeps** your settings (`profile.json`, `roster.json`, `policy.json`, `pricing.json` and their backups), `state/roundtables/`, `tasks/`, sibling `backups/`, and any unknown file. Your settings are removed only by the separate `config` item, which is never selected by default.
  - Closed roundtable archives under `state/roundtables/` are purged only via a separately previewed, ownership-checked purge (**Settings → Hooks 与诊断 → 清理 Roundtable 存档…** or `cleanup apply --items roundtables` using the validated Python executable and resolved `hub.py` path; see [extension/README.md](extension/README.md#recovery-uninstall--cleanup)).

---

## Limitations

- **macOS is experimental**: Interactive VS Code terminals, cards, hooks, staging, monitor, and cleanup are platform-neutral, while background delegation (`hub delegate`), external terminal hosts (iTerm2), and macOS process-tree PID inspection are unsupported in 0.9.3.
- **VS Code integrated terminals only**: Public 0.9.3 creates VS Code integrated terminals exclusively (external Windows Terminal and iTerm2 launchers were removed).
- **Windows delegation prerequisites**: Background delegation uses Windows PowerShell (`powershell.exe`), and background Codex workers additionally require Node.js `>= 18`.
- **Same-user trust model**: Policy enforcement governs Hub channels rather than isolating OS-level filesystem access between processes of the same user.

---

## Documentation & Release History

- Packaged extension walkthrough: [extension/README.md](extension/README.md)
- Changelog: [CHANGELOG.md](CHANGELOG.md)
- State schema specification: [Docs/STATE_SCHEMA.md](Docs/STATE_SCHEMA.md)

## License

Released under the [MIT License](LICENSE).
