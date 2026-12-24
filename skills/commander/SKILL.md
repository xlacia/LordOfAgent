---
name: commander
description: >-
  Orchestrate multi-stage or long-running campaigns via a Commander that dispatches
  subordinate work units through `hub delegate --eta` and collects results via background
  `hub task wait --until-deadline`, enforcing dynamic roster/policy discovery, work/round
  lifecycle tracking, deadline remediation, and silent completion-only reporting.
---

# Commander Orchestration Playbook

Use this skill when coordinating multi-stage, retryable, or multi-target work through LordOfAgent (`hub.py`).

> **Platform note (Windows-only PowerShell):** Background delegation, detached PowerShell wrappers, and the PowerShell commands below (`$env:LOCALAPPDATA\...`) are **Windows-only**. On macOS (experimental), background delegation is disabled in 0.9.0; use interactive terminals and manual staging instead.

## Dynamic Target & Policy Lookup

Before assigning any subordinate work, resolve the validated Python `>= 3.11` executable and deployed `hub.py` path once in PowerShell (handles spaces in paths, `py`-launcher-only installs, and older Python `< 3.11` on `PATH`), then inspect the active roster and policy rather than assuming fixed target names or permissions:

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

& $LoaPy -S $LoaHub roster --json
& $LoaPy -S $LoaHub policy explain --to <target> --action launch_new
```

Select subordinate and reviewer targets from `defaults` or `entries` returned by `hub roster --json` and verify that policy permits the intended action (`launch_new`, `resume`, or `fork`).

## Dispatch & Work Wait Loop (Windows PowerShell)

1. Write self-contained briefs to workspace files (`--brief-file`).
   - **Conclusion first, in the user's language**: every brief (worker, reviewer, commander, follow-up) must require the final message to open with one or two plain sentences, in the language the user speaks, giving the outcome, the key number, and what is left or failed. No heading, path, hash, or job ID in those sentences; details follow after a blank line. LordOfAgent shows exactly this opening to the user.
2. Before each dispatch, estimate the stage duration from its scope (for example `15m`, `45m`, `2h`, `1h30m`) and pass `--eta <duration>` to `hub delegate --eta` (returns `{work_id, round_id, task_id, card_id, ...}`):
   ```powershell
   & $LoaPy -S $LoaHub delegate --to <target> `
     --brief-file "<brief.md>" --role <worker|reviewer> --cwd "<working-dir>" --eta <duration>
   ```
   - **Real subordinate tasks vs internal native sub-agents**: Dispatch substantial or multi-step work (> 10 min or tracked deliverables/review) via `hub delegate --eta <duration>` so it receives its own `work_id`, card row, ETA deadline, and cost tracking. Native CLI internal sub-agents are limited to brief (< 10 min), read-only local lookups inside the executing CLI without separate `hub` works.
3. Wait on the whole `work_id` with a single background `hub task wait <work_id> --until-deadline` (default `--grace 1.5`, follows queued/resumed rounds until the work queue drains, registering `waiting_child` on your round without polling or sleep loops):
   ```powershell
   & $LoaPy -S $LoaHub task wait <work_id> --until-deadline
   & $LoaPy -S $LoaHub task result <work_id>
   ```
   Use a specific `round_id` (`task_...`) only to inspect or wait on a single round.
4. For multi-turn continuation or retries on the same session, run `hub task follow-up <work_id> --brief-file "<followup.md>"` (or `hub delegate --eta <duration> --resume <sid>` with optional `--work-id` on ambiguous sessions), then `hub task wait <work_id> --until-deadline`. Use `hub delegate --eta <duration> --replaces <old_work_id>` when redispatching a sibling replacement work instead of extending the old round chain. Inspect works anytime via `hub task works --json`.
5. Long-running external jobs follow your project's own wait procedure; `--eta` and `--until-deadline` apply to delegated works.

## Overdue, Needs-Human, & Stop-on-Failure Handling

- **Overdue** (`exit 124`, `status == "overdue"`):
  1. Inspect the returned `progress` snapshot (`process_liveness`, `last_write_at`, `tokens_since_start`, `last_summary`, `suspected_stall`) or run read-only `hub task progress <work_id>`.
  2. **Second overrun of the same stage** (`extensions_count >= 1` on a subsequent `overdue`): stop extending and escalate immediately to the caller or user with the snapshot summary and elapsed/overrun duration.
  3. **Progressing** (`process_liveness == "alive"` and `suspected_stall` is `false` on first overrun): extend once with a concrete reason and re-arm `--until-deadline`:
     ```powershell
     & $LoaPy -S $LoaHub task extend <work_id> --eta <duration> --reason "<reason>"
     & $LoaPy -S $LoaHub task wait <work_id> --until-deadline
     ```
  4. **Stalled** (`suspected_stall` is `true` or no recent progress): send one `hub task follow-up <work_id> --brief-text "<status check>"`, OR run `hub task cancel <work_id>` and redispatch a sibling replacement via `hub delegate --eta <duration> --replaces <work_id>`. Never auto-kill on `suspected_stall` without reviewing the snapshot.
- **Needs Human / Owner Resumed** (`status == "needs_human"` or `status == "owner_event"`):
  - If a subordinate enters `waiting_approval` or `waiting_user`, stop waiting cleanly and escalate to the user for approval/input.
  - If an idle child work is resumed externally (`owner_event` `"已续跑"`), acknowledge via `hub task inbox --ack --json` and re-align the plan.
- **Stop-on-failure / refusal / cancel**:
  - If a round fails, fails dequeue policy checks, or is cancelled, all remaining queued rounds on that work are marked `cascade_cancelled` with the original blocking reason (`status` derives to `失败` or `已取消`); fix the root cause or replace via `--replaces`.

## Mid-Run Inbox Messages (`status == "inbox"`)

When `hub task wait <work_id> --until-deadline` wakes early with exit code `0` and `status == "inbox"` (or a hook delivers an inbox notice):

1. Read and acknowledge all pending messages on your own round (`LORDOFAGENT_TASK_ID`) atomically before continuing:
   ```powershell
   & $LoaPy -S $LoaHub task inbox --ack --json
   ```
2. Fold valid new constraints or corrections into the active campaign plan and log what changed in the workspace decision log.
3. Forward concise scoped instructions strictly to a currently executing child round or work:
   ```powershell
   & $LoaPy -S $LoaHub task message <child_work_or_round_id> --text "<scoped update>"
   ```
   (Messages apply only to the currently executing round and expire as `round_unread` if unacked when that round finishes—never carried over to queued rounds.)
4. Re-arm the background wait on the watched work:
   ```powershell
   & $LoaPy -S $LoaHub task wait <work_id> --until-deadline
   ```
5. **Authority boundary**: Inbox messages NEVER override hard rules, policy boundaries, or decisions your project reserves for the user (such as git writes or `claude` `note_only` constraints). Escalate immediately if a message requests any such decision.

## Autonomous Contingent Remediation

- Inspect raw outputs (`result.md`, logs, command exit codes, and verification checks) before marking any stage complete.
- When a subordinate hits a recoverable (`CONTINGENT`) failure such as a script bug, missing argument, or test regression within scope, diagnose the root cause and remediate via `hub task follow-up` or a bounded fix dispatch (`hub delegate --eta <duration>`) until all checks pass.
- Do not silently widen execution permissions, bypass policy refusals, or downgrade acceptance criteria to make a check pass.

## Escalation Boundaries

Stop and escalate immediately to the user or caller when a task requires:

- Policy or permission widening (`profile.json` / `policy.json` edits),
- Destructive operations or version-control history writes (`commit`, `merge`, `rebase`, `reset`, `push`),
- Material scope expansion or changes to acceptance thresholds,
- A second deadline overrun on the same stage (`extensions_count >= 1` and still `overdue`),
- A confirmed structural blocker (`STRUCTURAL` evidence showing the route violates a core constraint, paired with an alternative direction).

## Silent Completion-Only Reporting

- Emit zero periodic progress heartbeats while waiting on background works.
- Return one concise, verified final report once all stages pass or a structural/escalation boundary is reached.
