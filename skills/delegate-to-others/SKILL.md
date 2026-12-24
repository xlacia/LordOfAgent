---
name: delegate-to-others
description: >-
  Cross-CLI background delegation bridge via `hub delegate` and `hub task wait`.
  Uses the three-entity session/work/round model (`work_id` + `round_id`), discovers
  targets via `hub roster --json` and `hub policy explain`, enforces note-only targets
  and single-writer locks, and uses runtime-owned executors for foreground calls.
---

# Delegate to External CLIs (`delegate-to-others`)

Use this skill to delegate bounded coding, analysis, or review tasks across supported CLIs through LordOfAgent (`hub.py`).

> **Platform note (Windows-only PowerShell):** Background delegation (`hub delegate`), runtime `.ps1` wrappers, and the PowerShell commands below (`$env:LOCALAPPDATA\...`) are **Windows-only**. On macOS (experimental), background delegation is disabled in 0.9.0; use interactive terminals and manual staging instead.

## Dynamic Roster & Policy Discovery (Windows PowerShell)

Never hard-code model names or permission assumptions. Resolve the validated Python `>= 3.11` executable and deployed `hub.py` path once in PowerShell (handles spaces in paths, `py`-launcher-only installs, and older Python `< 3.11` on `PATH`; or copy the pre-filled command from VS Code **LordOfAgent 设置 → Hooks 与诊断**):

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

# List configured targets, default roles, models, and supported efforts:
& $LoaPy -S $LoaHub roster --json

# Check effective policy decision and matching rule for a target and action:
& $LoaPy -S $LoaHub policy explain --to <target> --action launch_new
```

## Background Dispatch (`hub delegate` & `hub task`, Windows-Only PowerShell)

Background delegation via `$LoaHub` (`& $LoaPy -S $LoaHub`) is the default path for real subordinate tasks. Native CLI internal sub-agents are strictly for brief (< 10 min) local read-only lookups within the executing CLI; use `hub delegate --eta` for deliverables or tracked multi-step work. Write multi-line briefs to a workspace file (`--brief-file`), dispatch detached, then wait on `work_id` in the background without polling:

```powershell
# Dispatch a detached background work + round 1 (returns {work_id, round_id, task_id, card_id, result_path, target[, eta_s, deadline_at]}):
& $LoaPy -S $LoaHub delegate --to <target> `
  --brief-file "<abs-brief.md>" --role <worker|reviewer|commander> --cwd "<working-dir>" `
  [--eta <duration>] [--resume <sid> [--work-id <wid>] | --fork <sid> | --thread-of <session_key> | --replaces <old_work_id>]

# Block silently until the work's queue drains (or pass a single round_id for one round):
& $LoaPy -S $LoaHub task wait <work_id> [--timeout <s> | --until-deadline [--grace 1.5]]

# Extend an active round deadline (preserves deadline_history) or inspect read-only progress/stall state:
& $LoaPy -S $LoaHub task extend <work_id> --eta <duration> --reason "<reason>"
& $LoaPy -S $LoaHub task progress <work_id>

# Inspect works view, read result, queue/launch a new round, message an executing round, read own inbox, or cancel a work:
& $LoaPy -S $LoaHub task works [--card <card_id>] [--json]
& $LoaPy -S $LoaHub task result <work_id>
& $LoaPy -S $LoaHub task follow-up <work_id> (--brief-file "<followup.md>" | --brief-text "<text>") [--eta <duration>]
& $LoaPy -S $LoaHub task message <work_id_or_round_id> (--text "<message>" | --file "<message.md>")
& $LoaPy -S $LoaHub task inbox [--ack]
& $LoaPy -S $LoaHub task cancel <work_id>
```

- **Work/Round lifecycle**: `hub delegate` creates a persistent `work` (`owner_ref` immutable) and round 1. `--resume <sid>` appends a round to the unique matching work (`ambiguous_work` if multiple works share `<sid>`, resolved with `--work-id`); `--fork <sid>` creates a new `work` (`forked_from`) owned by the dispatcher; `--replaces <old_work_id>` creates a sibling replacement `work` (`replaces`/`replaced_by`) with the same owner. Failed, refused, or cancelled rounds stop remaining queued rounds with `cascade_cancelled`.
- **Inbox scoping & early wakes**: `task message` delivers strictly to the currently executing round (`no_executing_round` / `round_not_executing` if idle or ended) and expires unacked messages as `round_unread` at round end without carrying over. `task wait <work_id> --until-deadline [--grace 1.5]` wakes early on `inbox`, `needs_human`, `"已续跑"` `owner_event`, or `overdue` (`exit 124`, no auto-kill).

- **Conclusion first, in the user's language**: every brief (worker, reviewer, commander, follow-up) must require the final message to open with one or two plain sentences, in the language the user speaks, giving the outcome, the key number, and what is left or failed. No heading, path, hash, or job ID in those sentences; details follow after a blank line. LordOfAgent shows exactly this opening to the user.

## Note-Only Targets & Single-Writer Protection

- **Note-only targets** (such as `claude` / `cc` when configured with `note_only` policy or marked non-launchable in `roster.json`): under `note_only` policy, `hub delegate` records a `waiting_user` card note (`brief.md`) for the user to copy manually and never launches a target process, stages a batch, invokes target hooks, or writes to the clipboard automatically. If policy allows `launch_new` on a non-launchable roster target, `hub delegate` fails closed with `claude_launch_forbidden` instead of launching.
- **Single-writer lock**: `--resume`, `--thread-of`, and `follow-up` enforce single-writer checks before launching a round. If another live terminal or executing round holds the native session (and handover is not released), dispatch refuses with `writer_busy` (exit code `3`).
- **Policy & role clamping**: Reviewers cannot escalate into write roles or spawn write workers, and `owned_task_tree` follows explicit task ownership (`owner_ref`). Both `hub delegate` and direct foreground executors resolve sandbox/approval flags through one unified planner (`hub exec plan`).

## Runtime-Owned Executors (Windows-Only PowerShell)

Foreground wrapper scripts live inside the active versioned runtime under:

```text
<LocalAppData>\LordOfAgent\runtime\versions\<active>\executors\
  ├─ invoke_codex.ps1
  ├─ invoke_codex.js
  └─ invoke_agy.ps1
```

Direct executor calls enforce the same `profile.json`, `roster.json`, and `policy.json` rules as `hub delegate`:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "<LocalAppData>\LordOfAgent\runtime\versions\<active>\executors\invoke_codex.ps1" `
  -TaskFile "<brief.md>" -WorkingDirectory "<dir>" -Role worker [-Model "<model>"] [-ReasoningEffort "<effort>"] [-ResumeSessionId "<sid>" | -ForkSessionId "<sid>"]

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "<LocalAppData>\LordOfAgent\runtime\versions\<active>\executors\invoke_agy.ps1" `
  -TaskFile "<brief.md>" -WorkingDirectory "<dir>" -Role worker [-Model "<model>"] [-ResumeSessionId "<cid>"]
```

### Default Execution Modes

- **Codex**: `reviewer` uses `read-only` sandbox; `worker` and `commander` use `workspace-write` sandbox; all three use `approval_policy="never"`.
- **`agy`**: `reviewer` passes `--mode plan` (a CLI planning mode, not an OS-enforced filesystem sandbox); `worker` and `commander` run in normal permission mode without skipping permissions. Tool refusals may still exit `0` and are flagged as partial permission denial (`部分操作未获授权`).
