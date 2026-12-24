# LordOfAgent VS Code Extension

VS Code extension and runtime manager ("LoA") for coordinating native interactive conversations, background delegation, read-only conversation sharing, and multi-party roundtables across **Claude Code**, **Codex CLI**, and **Antigravity (`agy`)**.

All configuration, state, versioned runtimes, and task artifacts live outside your git repositories by default:
- **Windows**: `%LOCALAPPDATA%\LordOfAgent\` (`config`, `state`, `runtime`, `tasks`)
- **macOS (experimental)**: `~/Library/Application Support/LordOfAgent/`

Security-relevant VS Code settings (`lordOfAgent.pythonPath`, `lordOfAgent.coreHubPath`, `lordOfAgent.stateDir`, `lordOfAgent.sourcePath`, `lordOfAgent.terminalPrelude`) use `application` scope and ignore workspace `.vscode/settings.json`.

---

## Compatibility

| Component | Support Level | Notes |
|---|---|---|
| **Windows 10 / 11** | Primary (Public Preview) | Full support: VS Code integrated terminals, hooks, staging, background delegation (`--isolate`), conversation read, roundtable, usage, ownership-based cleanup. |
| **macOS (darwin)** | **Experimental** | VS Code integrated terminals, cards, hooks, handoff, monitor, and cleanup stay platform-neutral. **Known limitations**: background delegation (`hub delegate`), external terminal hosts (iTerm2), and macOS process-tree PID inspection are unsupported in 0.9.3. |
| **VS Code** | `^1.90.0` | Tested on VS Code 1.90+ desktop. |
| **Python** | **`>= 3.11` (required)** | Standard library only (zero third-party pip packages). Auto-discovery checks `py -3`, `py -0p`, `py -3.x`, and `PATH` candidates for Python `>= 3.11`. An explicitly configured invalid `lordOfAgent.pythonPath` is never silently replaced; update it in Settings to trigger runtime deployment automatically with no Reload Window. |
| **Node.js** | `>= 18` (optional) | Required only for background Codex delegation (`invoke_codex.js`). Not needed for interactive-only workflows. |
| **Terminal host** | VS Code integrated terminals only | Public 0.9.3 creates VS Code integrated terminals exclusively (external Windows Terminal and iTerm2 launch paths were removed). Historical external-terminal records remain readable until they end naturally. |
| **Tested CLIs (0.9.3)** | Claude Code (`2.1.353.0`), Codex CLI (`codex-cli 0.179.0`), Antigravity (`agy 1.6.1`) | Use any subset — **a single installed CLI works out of the box**. Missing CLIs are greyed out and never silently rerouted. |

---

## First-Run Walkthrough (From VSIX Alone)

You do **not** need a source checkout to install or run LordOfAgent.

1. **Install the VSIX**
   - In VS Code: Extensions view → `...` → **Install from VSIX...** → select `lordofagent-0.9.3.vsix`.
   - On first activation, LordOfAgent validates Python `>= 3.11` (probing `py -0p` / `py -3.x` when the default `py -3` is older) and deploys its bundled runtime into `%LOCALAPPDATA%\LordOfAgent\runtime\` on Windows.
   - **Cold-start recovery (no Reload Window)**: If no Python `>= 3.11` is available at activation, or if `lordOfAgent.pythonPath` points to a missing or `< 3.11` interpreter, LordOfAgent displays an actionable error naming what failed, where it was configured, and how to fix it. Setting a valid Python `>= 3.11` via `lordOfAgent.pythonPath` (or **LordOfAgent 设置 → 执行与路径**) immediately re-runs runtime deployment and activates the sidebar without reloading VS Code. Non-ASCII characters and spaces in `LOCALAPPDATA` and Python paths are supported.
   - Existing newer runtimes are never downgraded, and active task runtime versions are pinned so hot updates never prune a running task's version directory.
2. **Check Empty-Sidebar Readiness Guidance & Run `doctor`**
   - Before you create your first card, the sidebar shows a compact first-run readiness box listing Python & core status, which CLIs (`claude`, `codex`, `agy`) are detected on your machine, and direct links to **环境诊断 (doctor)**, **配置 Hooks**, and **安装技能模板**. It hides automatically once you create a card.
   - Run **`LordOfAgent: 环境与版本诊断 (doctor)`** (or open **LordOfAgent 设置 → Hooks 与诊断**) to inspect per-area readiness: **交互终端**, **Hooks 桥接**, **后台委派**, and **用量统计**.
   - If you only installed one CLI (for example, only `codex`), interactive terminals, cards, and hooks work for that CLI immediately; absent CLIs appear as not installed without errors or rerouting.
3. **Preview and Install CLI Hooks**
   - Open **LordOfAgent 设置 → Hooks 与诊断** (or run **`LordOfAgent: 应用 Hooks（备份后写入）`** from the Command Palette).
   - Pick the CLIs you want to connect, click **预览计划 (Plan)** to inspect the exact unified diff, and confirm **应用 Hooks**.
   - Every apply self-tests the Python `>= 3.11` interpreter and target hook shims (`--self-test`) before touching any file, backs up existing configs, preserves third-party hooks, and records ownership in `config/hooks-install.json`.
   - **Codex users**: open an interactive Codex terminal and run `/hooks` once to trust the installed hook entries (untrusted Codex hooks mark Hooks readiness as `needs_attention`).
4. **Open a Hub Terminal & Stage Context Between Conversations**
   - Click a CLI icon under **新建自由 CLI** at the bottom of the sidebar, use a card's `＋` menu, or run **`LordOfAgent: ＋ 新终端`** to launch a tracked VS Code integrated terminal.
   - **Quick stage (`→ <cli>`)**: clicking **`→ <cli>`** on a source row immediately stages the latest completed full turn verbatim for the target's next prompt (no extra modal). To pick specific turns, add evidence files, or preview before staging, press `Ctrl+Alt+H` (**附加会话上下文**).
   - Staging queues context for the target's **next prompt** without injecting keystrokes: the confirmation and the card's **待附** row tell you the next step (`下次你在 <cli> 里发消息时会自动附上，直接去 <cli> 提问即可`) with a **`去 <cli>`** button to jump straight to that terminal.
   - At claim time, hooks verify the live reporting process's observed home and account against the staged target; mismatches block injection and require explicit human reconfirmation.
5. **Optionally Install Agent Skill Templates**
   - Run **`LordOfAgent: 安装通用技能模板 (skills)`** (`hub skills install`) to preview and confirm the missing generic templates (`commander`, `delegate-to-others`, `read-conversation`, `roundtable`) for `~/.agents/skills`. Existing user files are never overwritten; a notice lists kept local skills, and **查看差异** opens a read-only diff on request.

---

## Delegation Isolation, Conversation Read, and Roundtable

- **Background delegation with `--isolate`**:
  - `hub delegate --to codex|agy --brief-file <path> --isolate` gives a background worker an isolated working copy under `.work/loa_isolated/<task_id>/` (outside your main worktree) and records a diff manifest (`isolation_manifest.json`) when the task completes, preventing concurrent background workers from colliding on the same files.
  - Pair with `agyIsolation` (below) to also isolate headless `agy` conversation history from your interactive `agy` home.
- **Read-only conversation sharing (`hub conversation read` / `list`)**:
  - Agents and users can inspect recent or specific turns of another session inside the **same card** via `hub conversation list` and `hub conversation read` without waking, launching, or modifying the target CLI.
  - Strictly read-only and card-scoped: sessions outside the caller's card are not exposed, and `claude` is never launched or messaged.
- **Multi-party roundtable (`hub roundtable`)**:
  - Host-led, synchronous multi-agent deliberation with a blind opening round, identical canonical packets, reciprocal critique, versioned propositions, explicit issue tracking, quorum-gated experiments, and auditable termination.
  - **By-reference experiment results**: Experiment outputs stay in sealed files on disk and enter round packets by reference (result path, SHA-256 digest, and a short summary <= 600 chars) rather than pasting multi-kilobyte artifacts verbatim, while peer answers remain verbatim. Participants read the referenced file directly when needed.
  - **Usage accounting**: Experiment worker tasks dispatched via `hub roundtable experiment record-dispatch` are included as dedicated lines in the roundtable usage summary (`experiment:<exp_id>`). The host row explicitly states that host usage is the user's interactive session and is not counted.

---

## Roster, Accounts, and Background Isolation

Configuration files live in `%LOCALAPPDATA%\LordOfAgent\config\` (Windows) or `~/Library/Application Support/LordOfAgent/config/` (macOS):

- **`profile.json`**: CLI executable paths, CLI home directories, capture scope, privacy toggles, task log retention (`retention.taskLogDays`, default `30`), `agyIsolation`, and per-role execution flags.
- **`accounts` resolution**: Interactive launches, background delegation, hooks, and usage caches share one unified account/home resolver (`explicit -> profile -> env -> OS default`). Usage caches, rate files, and weekly quota share calibration are keyed by `(cli, home, pool, reset window)` so switching accounts or crossing reset boundaries never mixes quota readings, denominators, or session costs.
- **Background `agy` home isolation (`agyIsolation`)**: Codex tags `exec` runs natively out of interactive resume lists, while `agy` shares headless and interactive conversation history unless isolated. Enable `agyIsolation` to keep background `agy` rounds out of your personal `agy` history:
  - Interactive `agy` always uses your real home; background `agy` uses `paths.agyIsolatedHome`.
  - Before each background launch, LordOfAgent copies only an explicit allowlist of login/settings files when the real-home copy is newer, never deletes or prunes any file (`pruneTopLevelFiles` is ignored), never follows or rewrites existing junctions, and records copied files in `.loa_isolation_sync.json`.
  - Resuming an existing `agy` task always uses the home recorded on that task record. Misconfigured or missing isolated homes fail visibly instead of silently falling back to your real home.
- **`roster.json`**: Target entries (`codex`, `agy`, `claude` / `cc`), optional `model` and `effort` (`null` uses each CLI's own default), and role defaults.
- **`policy.json`** (public fresh-install defaults; existing live policies are never overwritten):

| Caller | Target | `launch_new` | `resume` | `stage_into_interactive` |
|---|---|---|---|---|
| `human` | `claude`, `codex`, `agy` | `allow` | `allow` | `allow` |
| `claude`, `codex`, `agy` | `claude`, `codex`, `agy` | `allow` | `allow` (`owned_task_tree`) | `deny` |
| `unknown` | any | `deny` | `deny` | `deny` |

Note: `claude` has no background executor in LordOfAgent (`roster.json` marks it `note_only` / `neverLaunch: true`), so interactive staging from a human works out of the box while background `hub delegate --to claude` refuses launch unless configured as a passive `note_only` card memo.

---

## Security, Limitations & Trust Boundary

- **Policy & UI approval tokens**: LordOfAgent enforces `policy.json` on hub channels (`delegate`, `stage`, `task message`, `task cancel/extend/release-held`, `hooks`, `config`, `policy`, `cleanup`, `skills`) and re-checks staging provenance and policy at hook claim time. Human UI actions are authenticated with single-use tokens bound to a canonical SHA-256 digest of `(action, resolved destination, resources)`.
- **Not an OS sandbox**: Because your CLIs and agents run under **the same OS user account**, any process with filesystem access under your user account can in principle read or modify local LordOfAgent files (`config/`, `state/`, `runtime/`). LordOfAgent's policy engine guards hub channels against accidental cross-agent escalation and misrouting — it is **not** an operating-system isolation boundary. Use OS accounts, containers, or VM/sandbox tooling when running untrusted code.
- **Platform & runtime limitations**:
  - **macOS is experimental**: background delegation (`hub delegate`), external terminal hosts, and macOS process-tree PID inspection are unsupported in 0.9.3.
  - **VS Code integrated terminals only**: external terminal hosts (Windows Terminal, iTerm2) are not created by 0.9.3.
  - **PowerShell background wrappers on Windows**: background delegation requires Windows PowerShell (`powershell.exe`) and, for Codex background workers, Node.js `>= 18`.

---

## Privacy, Delegation Storage & Retention Defaults

- **Nothing leaves your machine except your official CLIs and the optional LiteLLM price catalogue**: LordOfAgent has no telemetry, no analytics, and no backend service.
- **Managed-only capture (`capture.scope = "managed"`)**: Hooks and per-session statusLine rate logs only record Hub-launched terminals, explicitly imported sessions (`LordOfAgent: 手动导入对话`, which verifies transcript identity or imports view-only metadata), and Hub-dispatched tasks. `storePromptBodies`, `storeToolOutput`, and `telemetry` are `false`.
- **Persistent delegation & roundtable storage (what is retained on disk)**:
  - Each background round stores its files under `%LOCALAPPDATA%\LordOfAgent\tasks\<task_id>\` (or `<cwd>\tmp\loa_tasks\<task_id>\` when `taskDirMode = "cwd_tmp"`): `brief.md`, `result.md`, `log.jsonl`, `usage.json`, and `wrapper_stdout.log`/`wrapper_stderr.log`. Temporary request payloads stay inside the task directory (never OS `%TEMP%`) and are removed on exit. `state.json` stores compact metadata and bounded result excerpts only.
  - **Roundtable archives (`state/roundtables/<rt_id>/`)**: Complete roundtable charters (`charter.md`), canonical round packets (`rounds/<NNN>/packet.json`, `packet.md`), verbatim participant and host answers (`rounds/<NNN>/answers/`), issue/proposition/experiment ledgers, and sealed experiment results (`experiments/`) remain on disk under `%LOCALAPPDATA%\LordOfAgent\state\roundtables\<rt_id>\` even after optional `data` cleanup removes `state.json`. Purge closed roundtable archives separately via **Settings → Hooks 与诊断 → 清理 Roundtable 存档…** or `cleanup apply --items roundtables`.
- **Exact files read & opt-in account usage probes**:
  - With default privacy settings (`privacy.readAccountUsageFiles = false`), LoA reads only `<task_dir>/usage.json` and direct verified managed transcript paths (`task.transcript_path`, managed `session.transcript_path`, and direct managed `agy` log paths) — **no broad recursive filename enumeration** runs under your Codex `sessions/` directory, and `codex_quota_*.json` is neither scanned nor written.
  - **Transcripts shown in the interface**: the sidebar and the monitor read the transcripts of tracked sessions and tasks to show the last prompt, replies and progress. For Codex they list the folder of the known rollout file to find parts of the same session, and for inherited history the day folders given by the ancestor's id; for agy they prefer `transcript_full.jsonl` beside the known transcript. A bounded recent excerpt stays in memory only.
  - **Account identity**: to keep quotas and staged context of different accounts apart, LoA reads the account name or id (never a token value) from the CLIs' own files: Codex `auth.json` (including the claims of its `id_token`), Claude `.claude.json` and `settings.json`, and agy `.gemini/google_accounts.json` and `.gemini/antigravity-cli/account.json`. The files are parsed locally, login tokens are neither used, copied nor sent, and `doctor` masks identities unless you pass `--full`.
  - When `privacy.readAccountUsageFiles = true`, LoA additionally enables budgeted filename lookup under Codex `sessions/` for managed tasks lacking a recorded path and reads the newest Codex rollout tail for quota snapshots.
  - `privacy.autoAgyUsageProbes` defaults to `false` (when off, neither background Monitor refreshes nor `invoke_agy` run `agy usage --json`; manual clicks on **刷新 agy 额度** still work).
  - Existing pre-0.9 installs preserve their prior behaviour automatically on upgrade.
- **Community model price lookup (`pricing.autoFetchLiteLLM`, default `true`)**:
  - **This is the only non-CLI outbound network call made by LordOfAgent.** All pricing calculations read local `config/pricing.json` (plus optional `config/litellm_pricing_cache.json`), and user-edited entries in `pricing.json` always win.
  - When enabled, LordOfAgent spawns a lease-guarded background refresh of the public LiteLLM model price catalogue (`raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json`) **only** when a model with recorded usage has no local price (with a 24-hour negative cache per unknown model) or when the local pricing table is older than 30 days while in use.
- **Task log retention**: `retention.taskLogDays` defaults to `30` days. Prune expired completed task records and owned task artifact files anytime via **Settings → Hooks 与诊断 → 清理任务记录** (active running tasks and interactive delivery history are always protected; locked files are tracked in `state/cleanup_journal.json` for retry).

---

## Recovery, Uninstall & Cleanup

### Runtime Recovery (No Reload Window Required)

- **Python path fixed after activation**: Set `lordOfAgent.pythonPath` to a Python `>= 3.11` executable (or fix `paths.python` in **LordOfAgent 设置 → 执行与路径**). LordOfAgent automatically validates the interpreter, deploys the bundled runtime, and refreshes the sidebar.
- **Runtime rollback (Windows PowerShell)**: Versioned runtimes keep up to 3 previous verified versions under `$env:LOCALAPPDATA\LordOfAgent\runtime\versions\`. Roll back using the validated Python `>= 3.11` executable and resolved `hub.py` path (works with spaces in paths and without `python` on `PATH`):
  ```powershell
  $LoaHub = Join-Path $env:LOCALAPPDATA 'LordOfAgent\runtime\core\hub.py'
  $LoaPy = $env:LORDOFAGENT_PYTHON
  if (-not $LoaPy) {
    $cfg = Join-Path $env:LOCALAPPDATA 'LordOfAgent\config\profile.json'
    if (Test-Path $cfg) { $LoaPy = (Get-Content $cfg -Raw | ConvertFrom-Json).paths.python }
  }
  if (-not $LoaPy) {
    $LoaPy = (py -0p 2>$null | ForEach-Object { if ($_ -match '^\s*-(?:V:)?3\.(\d+)(?:-\S+)?(?:\s+\*)?\s+(.+)$' -and [int]$Matches[1] -ge 11 -and $Matches[2] -notmatch 'WindowsApps') { $Matches[2].Trim() } } | Select-Object -First 1)
  }
  if (-not $LoaPy) { $LoaPy = (Get-Command python -ErrorAction SilentlyContinue).Source }
  & $LoaPy -S $LoaHub deploy-runtime --rollback
  ```
- **Stuck extension host**: Use the VS Code command **`Developer: Restart Extension Host`** (`workbench.action.restartExtensionHost`) instead of reloading the full VS Code window.

### Complete Uninstall & Cleanup

Cleanup is strictly ownership-verified file by file (never recursive directory deletion) and refuses symlink/junction roots or ancestors before resolving paths:
- Removes only manifest-owned hook entries, per-path owned Claude `statusLine` entries, unmodified manifest-owned skills, manifest-verified runtime files + explicitly generated shims, and schema-validated files under `config/`, `state/`, `state/inbox/`, and `state/usage/`.
- **Explicit exclusions**: `data` cleanup keeps your settings (`profile.json`, `roster.json`, `policy.json`, `pricing.json` and their backups), `state/roundtables/`, `tasks/`, sibling `backups/`, and any unknown file. The separate `config` item removes your settings; it is never selected by default. Runtime removal refuses to run while hooks or `statusLine` still reference it (unless `--allow-leftovers` is passed).
- **Separate roundtable purge**: Closed roundtable archives under `state/roundtables/<rt_id>/` are purged only when explicitly previewed and confirmed via the separate `roundtables` category (active roundtables and unknown or modified files are preserved).

#### Option A: While the Extension Is Installed (Recommended)

1. Run **`LordOfAgent: 清理所有集成`** from the Command Palette (or click **清理所有集成…** / **清理 Roundtable 存档…** in **Settings → Hooks 与诊断**).
2. Review the exact verified target paths across your current and previously recorded CLI homes (`hooks`, `statusline`, `skills`, `runtime`, optional `data`, and separate optional `roundtables`), copy the pre-filled standalone PowerShell command if needed, and confirm.
3. Uninstall the **LordOfAgent** extension from VS Code.

#### Option B: Standalone Cleanup After Removing the Extension

Before uninstalling, you can copy the pre-filled PowerShell command (`& '<validated-python>' -S '<resolved-hub.py>' cleanup apply --items hooks,statusline,skills,runtime`) directly from **Settings → Hooks 与诊断 → 卸载后独立清理命令**.

If you already uninstalled the extension (including on `py`-launcher-only machines or machines where `python` on `PATH` is missing or `< 3.11`), recover the validated Python executable from VS Code's user `settings.json` (`lordOfAgent.pythonPath`), `$env:LOCALAPPDATA\LordOfAgent\config\profile.json` (`paths.python`), or `py -0p`, then run cleanup in **Windows PowerShell**:

```powershell
# 1. Recover validated Python >= 3.11 and deployed hub.py (handles spaces in paths):
$LoaHub = Join-Path $env:LOCALAPPDATA 'LordOfAgent\runtime\core\hub.py'
$LoaPy = $env:LORDOFAGENT_PYTHON
if (-not $LoaPy) {
  $vsc = Join-Path $env:APPDATA 'Code\User\settings.json'
  if (Test-Path $vsc) {
    $m = Select-String -Path $vsc -Pattern '"lordOfAgent\.pythonPath"\s*:\s*"([^"]+)"' | Select-Object -First 1
    if ($m) { $LoaPy = $m.Matches[0].Groups[1].Value -replace '\\\\', '\' }
  }
}
if (-not $LoaPy) {
  $cfg = Join-Path $env:LOCALAPPDATA 'LordOfAgent\config\profile.json'
  if (Test-Path $cfg) { $LoaPy = (Get-Content $cfg -Raw | ConvertFrom-Json).paths.python }
}
if (-not $LoaPy) {
  $LoaPy = (py -0p 2>$null | ForEach-Object { if ($_ -match '^\s*-(?:V:)?3\.(\d+)(?:-\S+)?(?:\s+\*)?\s+(.+)$' -and [int]$Matches[1] -ge 11 -and $Matches[2] -notmatch 'WindowsApps') { $Matches[2].Trim() } } | Select-Object -First 1)
}
if (-not $LoaPy) { $LoaPy = (Get-Command python -ErrorAction SilentlyContinue).Source }

# 2. Preview everything that will be cleaned (zero writes):
& $LoaPy -S $LoaHub cleanup inventory --json

# 3. Remove hooks, statusline, unmodified skills, and verified runtime files
#    (add ",data" for owned config/state/usage files; add ",roundtables" separately to purge closed roundtable archives):
& $LoaPy -S $LoaHub cleanup apply --items hooks,statusline,skills,runtime
```

**macOS (experimental, zsh/bash):**
```bash
python3 -S "$HOME/Library/Application Support/LordOfAgent/runtime/core/hub.py" cleanup inventory --json
python3 -S "$HOME/Library/Application Support/LordOfAgent/runtime/core/hub.py" cleanup apply --items hooks,statusline,skills,runtime
```

---

## Key Commands & Shortcuts

- `LordOfAgent: 附加会话上下文` (`Ctrl+Alt+H`): Preview and stage selected turns from another session for the target's next prompt.
- `LordOfAgent: 跳转到下一个待处理` (`Ctrl+Alt+J`): Jump to the next pending approval or unseen reply.
- `LordOfAgent: ＋ 新终端`: Launch a Hub-tracked VS Code integrated terminal (installed CLIs listed first).
- `LordOfAgent: 打开监视窗`: Open the standalone Monitor window (shared time axis; unread replies stay marked in gold until opened).
- `LordOfAgent: 打开设置`: Configure policy, roster, execution paths, privacy, retention, hooks, and statusline.
- `LordOfAgent: 环境与版本诊断 (doctor)`: Per-area readiness check (`interactive`, `hooks`, `delegation`, `usage`).
- `LordOfAgent: 清理所有集成`: Inventory and safely remove owned LordOfAgent integrations across current and recorded homes.
