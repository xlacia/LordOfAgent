# Changelog

## 0.9.3 — first public preview (Windows)

0.9.3 (2026-12-24): new sidebar and monitor, first-run readiness, roundtable host relay with budgets, usage backfill and unified accounting, ownership-verified cleanup.

**Interface**
- New default style 总谱 for the sidebar and the monitor: names on the left, one shared time axis on the right, with usage curves, dispatches, relays and roundtables on it. A compact single-column style (紧凑) can be chosen in Settings.
- Opening an item shows what was last said, extracted from local transcripts by fixed rules without model calls.
- Conversations also show as running while the CLI animates its terminal title (Claude Code, Codex), which covers turns the CLI starts itself.
- Cards fold at once and save in the background; a failed save restores the card with a notice.
- Running counts separate conversations, commanders and workers; items that need the user are ordered by urgency.

**First run**
- Finds Python >= 3.11 through `py -3`, `py -0p`, `py -3.x` and `PATH`; an explicitly configured but invalid interpreter is reported, never silently replaced.
- Recovers from a missing Python without Reload Window, including non-ASCII and space-containing paths.
- An empty sidebar shows a readiness panel (Python/core status, detected CLIs, links to doctor, hooks and skills).
- Shell snippets in skills and docs resolve the validated Python and hub path instead of calling bare `python`.

**Roundtable**
- The host can be asked in chat to extend rounds, experiments, reviewer attempts or the packet size, or to authorize an experiment. These host relays are recorded with the user's request and capped at the roundtable's original limits (packet size at 4x); beyond that the user extends directly.
- The host must be bound to a LoA task, session or terminal; an unbound host cannot act on a roundtable.
- Experiment results enter packets by reference (path, SHA-256, short summary) instead of verbatim.
- Experiment worker tasks are counted in roundtable usage; the host's own interactive session is shown as not counted.
- Sidebar roundtable groups fold per card.

**Usage**
- Finished tasks without recorded usage are backfilled once from their own transcripts; unknown, confirmed zero, backfilled and quota-only stay distinct and unknown never shows as $0.
- One cached per-task usage record feeds the monitor, roundtable inspection and export.
- Weekly shares are keyed by CLI home, pool and reset window, so separate accounts never add up.
- Broad transcript discovery runs only with `privacy.readAccountUsageFiles` enabled.
- Timeline rate can be shown as tokens per minute or weekly quota percent per hour.

**Speed**
- Hooks load only what the current event needs, under the same import restrictions as before; a full prompt hook takes about a third of the previous time.
- Hub commands start in about 0.1 s; starting a terminal in a card is one command and one state write instead of two.
- Waiting for a roundtable no longer polls with write locks; it reacts to changes and deadlines.
- State writes hold the lock for a shorter time; the interface rebuilds its data several times faster on large states.

**Privacy**
- `doctor` masks account emails and ids unless `--full` is given.
- Reading a Codex conversation looks only in the known file's folder and the matching day folders unless `privacy.readAccountUsageFiles` is enabled.
- A failed task downloads the public price list only when its model has no local price or the list is older than 30 days, and only with `pricing.autoFetchLiteLLM`.

**Cleanup**
- Removal deletes only files LoA can prove it owns (verified manifests, generated shims, schema-validated data); unknown files are preserved and reported. Your settings are kept unless you select them separately.
- Closed roundtable archives have their own previewed purge.

## Before 0.9.3

Private development builds (0.1–0.9.2): VS Code card sidebar over tracked integrated terminals, hook-based
turn sharing between Claude Code, Codex CLI and Antigravity, background delegation with work trees, ETA
watchdogs and mid-run messages, a floating monitor with timelines, plan quota and cost tracking, a
caller × target × action policy matrix with a settings page, versioned runtime with hot update, read-only
conversation reading, and multi-party roundtables.
