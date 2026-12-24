# LordOfAgent State Schema (v2)

`SCHEMA_VERSION = 2`

This document specifies the persistent state format, v1 -> v2 forward migration, file layout, locking and atomic persistence guarantees, budget formulas, card grouping invariants, reopen state transitions, ledger state transitions, target-detail helpers, and CLI contracts used by `core/lordofagent/`, `core/hub.py`, CLI hooks, and the VS Code extension.

---

## 1. Directory Layout & Path Resolution

Resolution order for `<state_dir>` (`resolve_state_dir(explicit=None)`):

1. Explicit argument (`--state-dir <path>` on CLI or `explicit` parameter in Python).
2. Environment variable `LORDOFAGENT_STATE_DIR` (when set and non-empty).
3. Default Windows directory `%LOCALAPPDATA%\LordOfAgent\state` (with XDG fallback `~/.local/share/LordOfAgent/state` on POSIX or when `LOCALAPPDATA` is unset).

Files inside `<state_dir>`:

| File | Role | Lifecycle |
|---|---|---|
| `state.json` | Canonical JSON state document (`schema_version: 2`, UTF-8 without BOM) | Created on first mutation; absent on clean install (`load()` returns default v2 state). Existing v1 files (`schema_version: 1`) forward-migrate in memory to v2 on read and persist as v2 on the next mutation. |
| `state.lock` | Cross-process lock anchor file (`0`-byte lock range at offset `0`) | Opened with `O_CREAT \| O_RDWR`, never truncated while held. |
| `paused.flag` | Fast-path pause sentinel (`"paused\n"`) | Present iff `state["paused"] is True`; removed atomically on resume. Enables hooks to exit in `< 30 ms` via `os.path.exists()`. |
| `staged_active.json` | Fast-path index of targets with an active `"staged"` batch | Present iff at least one batch in `state["batches"]` has `status == "staged"`; removed atomically when zero staged batches remain. Hooks exit immediately when absent (`os.path.exists()` before `import json`). |

### `staged_active.json` Format

```json
{
  "schema_version": 2,
  "updated_at": "2026-12-17T14:00:00Z",
  "targets": {
    "codex:00000000-0000-7000-8000-000000000001": {
      "batch_id": "b_1a2b3c4d5e6f",
      "cli": "codex",
      "session_id": "00000000-0000-7000-8000-000000000001",
      "term_id": "term_01",
      "item_count": 1
    }
  }
}
```

When a pre-turn-1 Hub-created terminal has a staged batch (`target_key = "term:<term_id>"`), `cli` matches the terminal's configured CLI (if known), `session_id` is `null`, and `term_id` holds `<term_id>`.

---

## 2. Concurrency, Locking & Atomic Persistence

### Cross-Process Locking (`StateLock`)
- Acquires an in-process per-path `threading.RLock` first using one shared bounded deadline (`timeout=5.0 s` across both thread lock and OS lock acquisition) to serialize threads within the same interpreter.
- Opens `<state_dir>/state.lock` using `os.O_CREAT | os.O_RDWR` without writing to the locked byte range.
- **Windows**: seeks to byte `0` (`os.lseek(fd, 0, os.SEEK_SET)`) and calls `msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)` in a bounded retry loop with exponential backoff (`5 ms` to `50 ms`, sharing the overall `StateLock` deadline). On release, seeks to byte `0` and calls `msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)`.
- **POSIX fallback**: `fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)` with the same shared deadline and `LOCK_UN` release.
- Raises `StateLockTimeoutError` if the timeout expires.

### Atomic Write (`atomic_write_json`)
1. Creates a uniquely named temporary file in the target's parent directory (`<dir>/.<name>.<pid>.<tid>.<rand>.tmp`).
2. Writes UTF-8 JSON (no BOM, `ensure_ascii=False`, `indent=2`, trailing `\n`).
3. Calls `f.flush()` and `os.fsync(f.fileno())`, then closes the handle.
4. Calls `os.replace(tmp_path, target_path)` inside a short retry loop (`12` attempts, `5 ms` to `50 ms` exponential backoff) to tolerate transient Windows `PermissionError` caused by concurrent readers or watchers. `atomic_remove` uses the same `12`-attempt retry loop. Cleans up the temp file on failure.

### Fail-Safe Load, Migration & Mutation
- `migrate_state(data)` / `validate_state(data)`:
  - Accepts `schema_version` in `(1, 2)` (rejecting booleans, floats, strings, `0`, `3`, and other unsupported values with `CorruptStateError`).
  - When loading a `schema_version: 1` object, forward-migrates in memory to `schema_version: 2` with `"cards": []` while preserving every existing field (`paused`, `updated_at`, `terminals`, `sessions`, `batches`, `pending_receipts`, `ledger`, `history`, `last_source_by_target`) without data loss.
  - Validates `cards` as a `list` of `dict` records, enforcing non-empty string `card_id`, string `name`, string `note`, non-bool `int` `order`, `list[str]` of non-empty `members`, `bool` `collapsed`, unique `card_id` values, and the one-card membership invariant (rejecting any member key appearing in multiple cards with `CorruptStateError`).
- `StateStore.load(fail_open=False)`:
  - Missing `state.json` returns a clean default v2 state dict (`"cards": []`).
  - Malformed JSON, non-object root, unsupported `schema_version`, or invalid container/card structures raise `CorruptStateError` (when `fail_open=True`, returns default v2 state for fail-open hooks).
- `StateStore.mutate(fn)`:
  - Acquires `StateLock`, reloads and migrates `state.json` in memory, runs `fn(state)`, stamps `schema_version = 2` and `updated_at`, validates via `validate_state`, writes `state.json` atomically, and synchronizes `paused.flag` and `staged_active.json` best-effort as repairable derived caches before releasing the lock (a post-commit cache error never aborts a committed canonical mutation).

---

## 3. Canonical JSON Schema (`state.json`)

```json
{
  "schema_version": 2,
  "paused": false,
  "updated_at": "2026-12-17T14:00:00Z",
  "terminals": {},
  "sessions": {},
  "tasks": {},
  "cards": [],
  "batches": {},
  "pending_receipts": {},
  "ledger": {},
  "history": [],
  "unread_task_ids": [],
  "flash_events": {},
  "last_source_by_target": {}
}
```

### 3.1 `terminals` (`dict[term_id, TerminalRecord]`)

Keyed by `term_id` (from `CLI_HUB_TERM_ID` for Hub-created terminals, or VS Code / shell terminal identifier for self-opened terminals).

| Field | Type | Description |
|---|---|---|
| `term_id` | `string` | Unique terminal identifier. |
| `cli` | `"claude" \| "codex" \| "agy" \| null` | CLI running in this terminal, if known. |
| `label` | `string` | Human-readable tab/display label (e.g., `"接口审查"`). |
| `created_by_hub` | `bool` | `true` for terminals opened via Hub `"＋ 新终端"`. Pre-turn-1 batch staging is allowed strictly when `created_by_hub == true`. |
| `binding_state` | `"pending_first_turn" \| "pending_reopen" \| "locked" \| "unbound"` | Hub-created starts as `"pending_first_turn"` and transitions to `"locked"` on first submit; reopen launches (`expected_session_key` set) start as `"pending_reopen"` and transition to `"locked"` upon verified match; self-opened starts `"unbound"` (or `"locked"` via Toolhelp32/manual bind). |
| `session_key` | `string \| null` | Bound `"<cli>:<session_id>"` when `"locked"`. |
| `expected_session_key` | `string \| null` | Present on reopen terminals (`"pending_reopen"`); exact `"<cli>:<session_id>"` required for identity confirmation. |
| `reopen_state` | `"pending" \| "confirmed" \| "unconfirmed" \| null` | Lifecycle state of a reopen terminal launch. |
| `reopen_reason` | `string \| null` | Failure reason (`"session_mismatch"`, `"closed_before_confirm"`, `"launch_failed"`) when `reopen_state == "unconfirmed"`. |
| `reopen_actual_session_key` | `string \| null` | Actual session key observed when a reopen attempt fails with `"session_mismatch"`. |
| `deferred_session_start` | `bool` | `true` when `SessionStart` arrived before `shell_pid` registration, deferring verification until the first submit. |
| `shell_pid` | `int \| null` | Integrated terminal shell process ID (`Terminal.processId`). |
| `cli_pid` | `int \| null` | Child CLI process ID, if observed. |
| `closed` | `bool` | `true` once terminal closes. |
| `closed_at` | `string \| null` | ISO-8601 UTC timestamp of close. |
| `focused` | `bool` | Whether this terminal currently has editor focus. |
| `created_at` | `string` | ISO-8601 UTC timestamp. |
| `updated_at` | `string` | ISO-8601 UTC timestamp. |

### 3.2 `sessions` (`dict[session_key, SessionRecord]`)

Keyed by `session_key = "<cli>:<session_id>"`.

| Field | Type | Description |
|---|---|---|
| `session_key` | `string` | `"<cli>:<session_id>"`. |
| `cli` | `"claude" \| "codex" \| "agy"` | Native CLI family. |
| `session_id` | `string` | Claude `session_id`, Codex `session_id`, or `agy` root `conversationId`. |
| `label` | `string` | Display name (e.g., `"示例项目主持"`). |
| `transcript_path` | `string \| null` | Path to native JSONL transcript (`claude` JSONL, `codex` rollout JSONL, or `agy` `transcript_full.jsonl`). |
| `cwd` | `string \| null` | Session working directory. |
| `term_id` | `string \| null` | Currently bound `term_id`, if any. |
| `binding_state` | `"locked" \| "unbound"` | `"locked"` when bound to a terminal; `"unbound"` otherwise. |
| `status` | `string` | One of: `"running"`, `"waiting_for_approval"`, `"your_turn"`, `"idle"`, `"unknown"`, `"hook_untrusted"`, `"closed"`. |
| `turn_count` | `int` | Latest visible turn count observed. |
| `turn_id` | `string \| null` | Latest active turn ID (Codex `turn_id` or Claude UUID). |
| `active_turn_id` | `string \| null` | Currently running native turn ID while a turn is active, cleared on finish. |
| `active_turn_number` | `int \| null` | Currently running 1-based turn number while active, cleared on finish. |
| `active_turn_prompt_digest` | `string \| null` | 32-hex SHA-256 prefix of the stripped active turn prompt (`sha256(prompt.strip()).hexdigest()[:32]`); used for ID-less finish correlation with zero raw prompt persistence, cleared on finish. |
| `claim_seq` | `int` | Monotonic per-session counter incremented each time a batch is claimed. |
| `status_seq` | `int` | Monotonic per-session generation counter incremented on authoritative status transitions so stale out-of-order finish scans never clobber a newer turn's state. |
| `submit_seq` | `int` | Monotonic per-session counter incremented on every accepted user submission (both with and without staged attachments). |
| `recent_submits` | `list[dict]` | Bounded list (capped to the last `16` accepted submissions) of `{submit_seq, prompt_digest, turn_id, has_claim, completed}` records storing 32-hex SHA-256 prompt digests only (never raw prompt text) to separate session completion from attachment interruption attribution. |
| `completed_turn_ids` | `list[string]` | Bounded MRU list (at most `32` entries) of recently completed native turn IDs preventing delayed status/approval events from reviving finished turns. |
| `unseen_reply` | `bool` | `true` when assistant finished while terminal was unfocused (`"your_turn"` badge). |
| `approval_pending` | `bool` | `true` while awaiting user approval (Claude/Codex only). |
| `approval_summary` | `string \| null` | Tool name / short summary for pending approval. |
| `approval_since` | `string \| null` | ISO-8601 UTC timestamp when approval prompt opened. |
| `compacted` | `bool` | `true` after target context compaction (`claude` / `codex`). |
| `compacted_at` | `string \| null` | ISO-8601 UTC timestamp of latest compaction. |
| `closed` | `bool` | `true` when session/terminal is closed (retained as read-only source). |
| `reopen_term_id` | `string \| null` | Active pending reopen terminal ID (`"pending"` state) while waiting for identity confirmation; cleared upon confirmation, failure, or premature close. |
| `reopen_status` | `"pending" \| "confirmed" \| "unconfirmed" \| null` | Latest reopen lifecycle status for this session. |
| `reopen_notice` | `string \| null` | User-visible Chinese reopen status notice (`"附件已跟到新窗口"` on migrated batch confirmation or `"恢复未确认"` on failure/mismatch). |
| `last_unattached_notice` | `string \| null` | Set to `"本轮未附"` when a submit occurs on an unverified or mismatched reopen terminal; cleared upon confirmed reopen. |
| `last_event_name` | `string \| null` | Last hook event name observed. |
| `last_event_at` | `string \| null` | ISO-8601 UTC timestamp of last event. |
| `created_at` | `string` | ISO-8601 UTC timestamp. |
| `updated_at` | `string` | ISO-8601 UTC timestamp. |
| `extra` | `dict` | Optional CLI-specific metadata (`model`, `root_conversation_id`, etc.). |

### 3.3 `batches` (`dict[target_key, BatchRecord]`) & `pending_receipts` (`dict[batch_id, BatchRecord]`)

`target_key` is either `"<cli>:<session_id>"` (bound session) or `"term:<term_id>"` (Hub-created pre-turn-1 terminal only). At most one active `"next question"` batch lives at `batches[target_key]`. When a pre-turn-1 terminal locks to a session ID, any batch under `"term:<term_id>"` migrates atomically to `"<cli>:<session_id>"` (refusing migration with `foreign_target_term_batch` if `"<cli>:<session_id>"` already holds a staged batch owned by another terminal). When a new `"staged"` batch starts or migrates onto a target whose older batch still has `"verifying"` or `"unconfirmed"` items, the older batch moves to `pending_receipts[batch_id]` so turn tracking and verification preserve in-flight receipts.

**`pending_receipts` pruning & archival rules:**
- Whenever a newer `"staged"` batch supersedes an already-resolved batch (every item `"attached"` or `"interrupted"`), or after receipt verification / reconciliation resolves a batch in `pending_receipts` (`status == "attached"` or all items in `("attached", "interrupted")`), `_prune_attached_pending` removes it from `pending_receipts`.
- Any resolved `"interrupted"` items not yet present in `history` are archived to `history` (with `"interrupted": true, "archived": true`) prior to removal so handoff history is preserved without leaving stale receipt cards behind.

#### `BatchRecord`

| Field | Type | Description |
|---|---|---|
| `batch_id` | `string` | Unique batch ID (`"b_<hex>"`). |
| `target_key` | `string` | `"<cli>:<session_id>"` or `"term:<term_id>"`. |
| `target_cli` | `"claude" \| "codex" \| "agy"` | Target CLI type. |
| `target_label` | `string` | Target display label. |
| `target_term_id` | `string \| null` | Bound `term_id` if known. |
| `migrated_from_term_id` | `string \| null` | Previous `target_term_id` recorded when a staged batch automatically follows a verified reopen confirmation to a new terminal window. |
| `status` | `string` | Derived from items: `"staged"`, `"verifying"`, `"attached"`, `"unconfirmed"`, `"interrupted"`. |
| `mode_family` | `"normal" \| "review"` | `"review"` when `mode == "independent_review"`; `"normal"` for `"full_qa"` and `"index_only"`. |
| `revision` | `int` | Monotonic per-batch revision counter (`1` at creation, incremented on edits, item additions/removals, and pre-turn migration); checked alongside `batch_id` before replacement. |
| `items` | `list[BatchItem]` | Ordered items concatenated with `"\n\n"`. |
| `combined_budget` | `BudgetCheck` | Budget evaluation over `render_batch(items)` in `target_cli` native units. |
| `created_at` | `string` | ISO-8601 UTC timestamp. |
| `updated_at` | `string` | ISO-8601 UTC timestamp. |
| `claimed_at` | `string \| null` | Timestamp when prompt-submit hook released batch to CLI. |
| `verified_at` | `string \| null` | Timestamp when all items reached `"attached"`. |
| `claim_seq` | `int \| null` | Optional target session `claim_seq` recorded when claimed. |
| `claimed_submit_seq` | `int \| null` | Optional target session `submit_seq` recorded when claimed, matching `recent_submits[*].submit_seq` so ID-less finishes attribute receipts strictly to the matching submission. |
| `claimed_turn_id` | `string \| null` | Optional native turn ID captured when claimed (`null` for ID-less `agy`). |
| `claimed_prompt_digest` | `string \| null` | Optional 32-hex SHA-256 prefix of the stripped prompt captured when claimed (no raw prompt stored). |
| `claimed_initial_steps` | `int \| null` | Optional `initialNumSteps` integer captured on `agy` `PreInvocation` for ID-less finish disambiguation. |
| `pre_submit_turn_count` | `int \| null` | Optional completed visible turn count prior to submit (minimum turn floor during receipt scan). |
| `pre_submit_transcript_lines` | `int \| null` | Optional transcript line count prior to submit (minimum line floor during receipt scan). |

#### `BatchItem`

| Field | Type | Description |
|---|---|---|
| `item_id` | `string` | Unique item ID (`"itm_<hex>"`). |
| `marker` | `string` | Exact line-1 tag: `"[LOA-REF v1 id=<item_id>]"`. |
| `source_key` | `string` | Source `"<cli>:<session_id>"`. |
| `source_label` | `string` | Source display label. |
| `source_cli` | `"claude" \| "codex" \| "agy"` | Source CLI. |
| `mode` | `"full_qa" \| "index_only" \| "independent_review"` | Deterministic packing mode. |
| `turns` | `list[int]` | Sorted unique 1-based visible turn numbers included. |
| `source_turn_count_at_stage` | `int` | Source session visible turn count when staged (detects post-stage new turns). |
| `neutral_prompt` | `string` | Optional neutral task statement (`independent_review` only). |
| `evidence_files` | `list[dict]` | Evidence file descriptors `{path, display_path, include_content}` (`independent_review` only). |
| `rendered_text` | `string` | Exact deterministic text emitted by `packer.py` starting with `marker` on line 1. |
| `item_status` | `string` | `"staged"`, `"verifying"`, `"attached"`, `"unconfirmed"`, `"interrupted"`. |
| `attached_turn` | `int \| null` | Target 1-based visible turn number where `marker` was confirmed. |
| `attached_turn_id` | `string \| null` | Target native `turn_id` / UUID where `marker` was confirmed, if available. |
| `attached_line` | `int \| null` | 1-based JSONL line number in target transcript where `marker` was matched. |
| `verified_at` | `string \| null` | ISO-8601 UTC timestamp when this item's marker was confirmed. |
| `staged_at` | `string` | ISO-8601 UTC timestamp when staged. |
| `handoff_task_id` | `string \| null` | Legacy pre-0.5.2 `claude_handoff` task ID linked to a staged item (skips turn `ledger` pollution; hooks no longer auto-complete tasks). |
| `brief_path` | `string \| null` | Optional path to `<cwd>/tmp/loa_tasks/<task_id>/brief.md` for legacy `cc` handoff items. |

### 3.4 `ledger` (`dict[source_key, dict[target_key, dict[str(turn), LedgerEntry]]]`)

Nested map keyed by `(source_key, target_key, str(turn))`.

| Field | Type | Description |
|---|---|---|
| `source_key` | `string` | Source `"<cli>:<session_id>"`. |
| `target_key` | `string` | Target `"<cli>:<session_id>"`. |
| `turn` | `int` | 1-based visible turn number in source session. |
| `modes` | `list[string]` | Distinct modes confirmed delivered (`"full_qa"`, `"index_only"`, `"independent_review"`). |
| `latest_mode` | `string` | Most recently delivered mode. |
| `deliveries` | `list[dict]` | Append-only receipt records `{mode, target_turn, batch_id, item_id, timestamp}`. |
| `possibly_compacted` | `bool` | Set `true` when `target_key` (`claude` or `codex` only) undergoes context compaction; reset to `false` upon fresh delivery. |
| `compacted_at` | `string \| null` | Timestamp of target compaction event, if marked. |
| `first_delivered_at` | `string` | First confirmed delivery timestamp. |
| `last_delivered_at` | `string` | Latest confirmed delivery timestamp. |

### 3.5 `history` (`list[HistoryRecord]`)

Ordered log of verified item handoffs (newest appended at tail):

```json
{
  "history_id": "hist_a1b2c3d4e5f6",
  "timestamp": "2026-12-17T14:00:00Z",
  "batch_id": "b_1a2b3c4d5e6f",
  "item_id": "itm_112233445566",
  "source_key": "claude:src_01",
  "source_label": "示例项目主持",
  "source_cli": "claude",
  "target_key": "codex:tgt_01",
  "target_label": "接口审查",
  "target_cli": "codex",
  "mode": "full_qa",
  "turns": [8, 9, 10],
  "attached_turn": 13
}
```

### 3.6 Top-Level Scalar & Index Fields

- `paused` (`bool`): global pause toggle (`"桥接已暂停"`). Synchronized to `paused.flag`.
- `last_source_by_target` (`dict[target_key, source_key]`): updated when an item is staged so QuickPick step 1 prioritizes the most recent source with new turns.

### 3.7 `cards` (`list[CardRecord]`)

Ordered list of user-created sidebar cards (`0..N-1` contiguous `order`). Member keys are `"<cli>:<session_id>"` or pending Hub terminal `"term:<term_id>"`.

| Field | Type | Description |
|---|---|---|
| `card_id` | `string` | Unique card ID (`"card_<hex>"`). |
| `name` | `string` | User-assigned card title. |
| `note` | `string` | Local free-text note (retained locally and excluded from handoffs). |
| `order` | `int` | Contiguous `0`-based display order (`0..N-1`). |
| `members` | `list[string]` | Ordered member keys (`session_key` or `"term:<term_id>"`). Each member key belongs to at most one card. |
| `collapsed` | `bool` | Whether the card is collapsed in the sidebar. |
| `created_at` | `string` | ISO-8601 UTC timestamp. |
| `updated_at` | `string` | ISO-8601 UTC timestamp. |

**Card lifecycle & batch safety invariants (`cards.py`, `binding.py`):**
1. **One-card membership & eligibility**: `add_card_member` and `move_card_member` atomically move any existing member out of its previous card when assigning it to a new card. Session keys must exist in `state["sessions"]` (else `error: "member_not_found"`); `"term:<term_id>"` keys are accepted strictly when the terminal exists, `closed is False`, `created_by_hub is True`, `binding_state == "pending_first_turn"`, and `session_key is None` (else `error: "invalid_card_member"`).
2. **Pre-turn-1 terminal upgrade & close cleanup**: when a Hub-created terminal locks via `bind_session_in_state` (or `confirm_reopen_in_state`), `"term:<term_id>"` is replaced in-place with `session_key` inside its card (deduplicating cleanly). When a terminal closes with `session_key is None` and `binding_state != "pending_reopen"`, `"term:<term_id>"` is removed from any card.
3. **Batch safety on remove/delete (`staged_policy`)**: `remove_card_member` and `delete_card` inspect `"staged"` batches and `"verifying"` / `"unconfirmed"` items across `batches` and `pending_receipts`. `"refuse"` (default) aborts without modifying disk (`error: "staged_batches_present"`, `choices: ["withdraw", "keep", "cancel"]`, `staged_targets` with `revision`, canonical `expected_staged_batches`, and `expected_members` for `delete_card`) whenever staged batches exist; `"withdraw"` deletes only `"staged"` batches for affected members; `"keep"` leaves all batches untouched for status-bar management. When `expected_staged_batches` (or `expected_members` on `delete_card`) is passed under `"withdraw"` / `"keep"`, any concurrent mutation aborts without modifying disk (`error: "batch_changed"`). Claimed `"verifying"` / `"unconfirmed"` batches and `sessions` records are always preserved.

---

## 4. Target Budget Formulas

Budgets are evaluated on the exact final concatenated batch string (`"\n\n".join(item["rendered_text"] for item in items)`).

| Target CLI | Unit | Raw Value Formula | Wrapper Overhead | Effective Value | Soft Limit | Hard Limit | Notes |
|---|---|---|---|---|---|---|---|
| `claude` | `chars` | `len(text)` | `0` | `len(text)` | `8,500` | `10,000` | Above `10,000` chars Claude spills to a file. |
| `codex` | `tokens` | `ceil(ascii_chars / 4) + non_ascii_chars` | `0` | `raw_value` | `8,500` | `10,000` | Matches Codex's token estimator (`12,365` ASCII chars = `3,092` tokens). Hook config pins `additionalContextLimit: 10000`. |
| `agy` | `bytes` | `len(text.encode("utf-8"))` | `245` | `raw_value + 245` | `40,960` (`40 KiB`) | `49,152` (`48 KiB`) | Accounts for `agy`'s 245-byte `<SYSTEM_MESSAGE>` envelope; `agy` silently head-truncates above `48 KiB`. |

Status classification:
- `effective_value > hard_limit` -> `"over_budget"` (refuse to stage; offer `["shrink_range", "index_only", "cancel"]`; existing batch stays intact).
- `soft_limit < effective_value <= hard_limit` -> `"near_limit"` (`soft_warning = True`).
- `effective_value <= soft_limit` -> `"ok"`.

---

## 5. Ledger State Transitions & Batch Conflict Rules

### 5.1 Turn Classification (`classify_turns`)

For a given `(source_key, target_key)` and `available_turns`:
1. Collect all turns belonging to items in `batches` and `pending_receipts` targeting `target_key` from `source_key` whose `item_status` is `"staged"`, `"verifying"`, or `"unconfirmed"` (`in_flight`).
2. `incremental`: turns in `available_turns` with no `ledger` entry for `(source_key, target_key)` and absent from `in_flight`.
3. `upgradeable` (`"可补正文"`): turns in `available_turns` that have a `ledger` entry containing only `"index_only"` and/or `"independent_review"` (never `"full_qa"`) and absent from `in_flight`. Upgradeable turns are never auto-selected as incremental.
4. `delivered_full`: turns that have `"full_qa"` in their `ledger` entry `modes` (carrying `possibly_compacted` metadata).

### 5.2 Batch Conflict & Receipt Invariants

1. **Combined budget check (DESIGN §6 Counterexample 1)**: Adding item 2 to an existing `"staged"` batch evaluates `measure_text(target_cli, render_batch(existing_items + [new_item]))`. If `"over_budget"`, the call fails cleanly without modifying the existing batch, truncating, deferring, or switching mode.
2. **Review-batch isolation (DESIGN §6 Counterexample 2)**: An `"independent_review"` item must occupy its own single-item batch. Mixing `"review"` and `"normal"` in either order is refused with `error = "review_batch_conflict"` and options `["retarget", "cancel", "replace_batch"]` unless `replace=True` is explicitly passed (which replaces the existing batch and discards the old one without deferral).
3. **Per-item receipt verification**: `verify_batch_receipts` scans the target transcript for each item's exact marker `[LOA-REF v1 id=<item_id>]` independently. Confirming item 1 sets `item_status = "attached"` on item 1 alone and leaves item 2 `"verifying"` (or `"unconfirmed"` when `mark_missing_unconfirmed=True`). Unconfirmed items never auto-resend.
4. **Pre-turn-1 staging boundary**: Staging to `"term:<term_id>"` succeeds strictly when `terminals[term_id]["created_by_hub"] is True`, `closed is False`, and `binding_state != "pending_reopen"`; self-opened, unbound, or pending-reopen terminals are rejected.

### 5.3 Target-Detail Helpers & Reopen Rules

- **`format_turn_ranges_cn(turns)`** (`ledger.py`): formats sorted turn numbers with en-dash contiguous spans and Chinese enumeration commas (e.g., `[8, 10, 12, 13, 14]` -> `"8、10、12–14"`).
- **`format_target_unit_estimate(budget)`** (`budget.py`): formats target-native budget estimates (`约 N tokens` for Codex, `约 N 字符` for Claude, `约 X.Y KiB` for `agy`).
- **`build_target_detail(state, source_key, target_key, *, available_turns, incremental_budget=None)`** (`ledger.py`): computes QuickPick Step 1 target detail strings (`已待附 K 轮 · 查看`, `从没给过 · 共 N 轮`, `新增第 ... 轮还没给过它`, `... 只给过标题，可补正文` / `只给过问题，可补正文` / `只给过标题和问题，可补正文`, `有轮次正在核对中`, `全部 N 轮已给过`) and action classification (`view_staged`, `stage_new`, `preview_only`, `none`).
- **`compute_target_summaries(store, source_key)`** (`batch.py`): reads `source_key`'s transcript once and evaluates `build_target_detail` plus target-unit `full_qa` budgets across all active session targets and live pre-turn-1 Hub terminals, ordered same-card first, then other cards, then uncarded.
- **Reopen confirmation & mismatch (`binding.py`, `hook_runtime.py`)**:
  - `register_terminal(..., expected_session_key=S)` creates a `"pending_reopen"` terminal with repeated-launch protection (`already_pending: True`) and resets stale `reopen_notice` / `last_unattached_notice`. Ordinary `bind_session` and `unbind` refuse `"pending_reopen"` terminals (`error: "pending_reopen_locked"`).
  - `confirm_reopen_in_state` verifies open terminal state, `binding_state == "pending_reopen"`, exact `expected_session_key`, matching CLI, and absence of another live owner (`live_takeover_rejected`), locks `term <-> sess`, and migrates any `"staged"` batch's `target_term_id` (setting `migrated_from_term_id` and `reopen_notice = "附件已跟到新窗口"`, or clearing stale `reopen_notice` when no batch migrated).
  - `fail_reopen_mismatch_in_state`, `mark_reopen_failed`, and unrecoverable `pending_reopen` rejections (`pending_reopen_shell_pid_mismatch` on submit, `live_takeover_rejected`) mark `reopen_notice = "恢复未确认"` (plus `last_unattached_notice = "本轮未附"` on submit) while keeping `batches[S]` untouched. Attempt-scoped `mark_reopen_failed(..., term_id=...)` refuses stale callbacks after a newer reopen attempt (`error: "stale_reopen_attempt"`) or after confirmation (`error: "reopen_already_confirmed"`).
  - `SessionStart` arriving before `shell_pid` registration sets `deferred_session_start = True` and defers confirmation to the first submit without marking mismatch.

---

## 6. CLI Contracts Added in Schema v2

- **`hub card`** (`list`, `create`, `rename`, `note`, `collapsed`, `order`, `add`, `move`, `remove` with `--staged-policy refuse|withdraw|keep` and `--expected-staged-json <json>`, `delete` with `--staged-policy`, `--expected-staged-json <json>`, and `--expected-members-json <json>`).
- **`hub unstage --target <T> [--item-id <I> | --all] [--expected-batch-id <B>] [--expected-revision <R>]`**: optimistic `(batch_id, revision)` guard (`error: "batch_changed"`).
- **`hub targets --source <source_key> [--json]`**: emits structured `compute_target_summaries` output.
- **`hub bind register-terminal --expected-session-key <S>`** and **`hub bind mark-reopen-failed --session-key <S> [--term-id <T>] [--reason <R>]`**.
- **`hub deploy-runtime [--dry-run] [--apply] [--dest <path>] [--json]`**: computes SHA-256 and byte sizes for `core/hub.py`, `core/lordofagent/*.py`, and `hooks/*.py`, defaulting destination to `%LOCALAPPDATA%\LordOfAgent\runtime` (`~/.local/share/LordOfAgent/runtime` fallback). Refuses with `dry_run_or_apply_required` (exit `2`) when neither flag is given, resolves `--dest` lexically with zero destination filesystem stats/reads/writes under `--dry-run`, and stages temp files, replaces atomically with rollback on failure, and verifies post-write SHA-256 under `--apply`.

### 6.1 Phase 2 Additions (v5 / `CORE_VERSION = "0.5.0"`–`"0.5.2"`, additive within `schema_version = 2`)

#### `tasks` (`dict[task_id, TaskRecord]`, optional top-level map)

| Field | Type | Description |
|---|---|---|
| `task_id` | `string` | Unique background task ID (`"task_<hex>"`). |
| `parent_task_id` | `string \| null` | Parent task ID (`LORDOFAGENT_TASK_ID` or follow-up parent). |
| `parent_session_key` | `string \| null` | Resolved parent session key (`null` for `--requested-by user`). |
| `card_id` | `string \| null` | Owning card ID (`null` when uncarded). |
| `cli` | `"codex" \| "agy" \| "claude_note" \| "claude_handoff"` | Execution CLI or non-launching Claude card note (`claude_note`; legacy `"claude_handoff"` kept for migration only; neither launches a process nor auto-completes via hooks). |
| `model` | `string` | Resolved model identifier (`"claude"` for `claude_note` / legacy `claude_handoff`). |
| `target_nickname` | `string \| null` | Optional roster nickname passed to `hub delegate` (e.g. `"neon"`, `"astra-medium"`, `"cc"`). |
| `effort` | `string \| null` | Optional reasoning effort (`"xhigh" \| "high" \| "medium" \| "low"`). |
| `role` | `"worker" \| "reviewer" \| "commander"` | Delegation role (`reviewer` defaults codex sandbox to `read-only`). |
| `cwd` | `string` | Task working directory. |
| `cli_home` | `string \| null` | Normalized native store root (`CODEX_HOME` or `agy` profile home). |
| `native_session_id` | `string \| null` | Linked native thread/conversation ID (`null` for `claude_note`). |
| `session_key` | `string \| null` | Canonical `"<cli>:<native_session_id>"` (`null` for `claude_note`). |
| `writer` | `string \| null` | `"task"`, `"terminal:<term_id>"`, or `null`. |
| `status` | `string` | One of `"queued"`, `"running"`, `"completed"`, `"failed"`, `"cancelled"`, `"waiting_approval"`, `"waiting_user"`, `"taken_over"`. |
| `wrapper_pid` | `int \| null` | Wrapper OS PID (used with `wrapper_started_at_ms` for PID-reuse-safe reconciliation and `cancel` verification). |
| `wrapper_started_at_ms` | `int \| null` | Unix epoch creation time (ms) of `wrapper_pid`. |
| `brief_path` / `result_path` / `log_path` | `string \| null` | Workspace task folder paths under `<cwd>/tmp/loa_tasks/<task_id>/`. |
| `title` | `string` | First non-empty brief line (capped at 120 chars) or explicit `--title`. |
| `last_message_excerpt` | `string \| null` | Short completion excerpt or `claude_note` brief preview (capped at 400 chars). |
| `error_reason` | `string \| null` | Failure or cancellation reason (`"writer_busy"`, `"cancelled"`, `"wrapper exited without finish"`, etc.). |
| `requested_by` | `"user" \| "model" \| null` | Optional dispatch origin recorded by `hub delegate`. |
| `attention_event_id` | `string \| null` | Optional per-attention transition event token (`"<task_id>:<status>:<hex8>"`), regenerated whenever a task enters `completed`, `failed`, `waiting_approval`, or `waiting_user` for taskbar flash deduplication. |
| `followups` | `list[dict] \| null` | Optional queued follow-up descriptors `{followup_id, brief_text, brief_path, title, requested_by, created_at}` drained sequentially on `finish`. |
| `handoff_batch_id` / `handoff_item_id` / `handoff_target_key` | `string \| null` | Legacy pre-0.5.2 staged handoff linkage for `cli = "claude_handoff"` (unused by `claude_note`). |

#### Phase 2 CLI Contracts

- **`hub roster [--json]`**: prints all 7 canonical roster entries from `core/lordofagent/roster.py` (`cc` uses `kind = "copy_for_user"`, `cli = "claude_note"`, `never_launch = true`).
- **`hub delegate --to <nickname> (--brief-file F | --brief-text T) [--role worker|reviewer|commander] [--cwd D] [--card C] [--resume SID | --fork SID | --thread-of <session_key>] [--title T] [--requested-by user|model]`**: validates roster target (refuses Claude launches with `claude_launch_forbidden`), creates `<cwd>/tmp/loa_tasks/<task_id>/`, enforces single-writer + 0.4.1 handover on resume/`--thread-of` (exit `3` `writer_busy`), launches detached wrapper with `LORDOFAGENT_PRESET_TASK_ID` and returns JSON immediately (`< 2 s`); `--to cc|claude|克劳德` writes `brief.md`, records a `cli = "claude_note"` / `status = "waiting_user"` card note without staging any batch or launching any process, and returns `{ok: true, kind: "copy_for_user", ...}`.
- **`hub task wait ID [--timeout S]`**: polls silently every `1 s` (reconciling dead wrappers) until terminal status or timeout; exits `0` (`completed`/`taken_over`), `1` (`failed`/`cancelled`), `124` (timeout), `2` (`task_not_found`).
- **`hub task result ID`**: returns capped (`4000` chars) `final_message`, `truncated`, `result_path`, `error_reason`, `session_key`, `native_session_id`, `card_id`.
- **`hub task cancel ID`**: verifies `wrapper_pid` + `wrapper_started_at_ms` before `taskkill /F /T /PID`, or marks `waiting_user` (`claude_note` / legacy `claude_handoff`) `status = "cancelled"` without touching `state["batches"]`.
- **`hub task follow-up ID (--brief-file F | --brief-text T) [--title T] [--requested-by user|model]`**: refuses non-launch tasks (`claude_launch_forbidden`), queues onto active tasks for automatic drain on `hub task finish`, or immediately resumes ended tasks via `hub delegate`.
- **`hub bind reap-dead [--json]`** (0.5.2 G2): closes dead terminals and sweeps non-closed `running` sessions (`last_event_at >= 300s` old, not held by a `running`/`waiting_approval` task writer) whose O(1) transcript tail shows turn completion, reconciling them to `idle` and returning additive `reconciled_sessions`.

### 6.2 Phase 3 / v6 Additions (`CORE_VERSION = "0.6.0"`, additive within `schema_version = 2`)

Compatibility invariants preserved: `SCHEMA_VERSION = 2`, `CORE_PROTOCOL_VERSION = 2`, `MIN_EXTENSION_VERSION = "0.3.0"`. Older `schema_version = 2` files lacking `unread_task_ids` or `flash_events` migrate cleanly in memory with defaults `[]` and `{}`.

#### `unread_task_ids` (`list[string]`, optional top-level list)

- Deduplicated ordered list of `task_id` strings awaiting user attention, shared across VS Code windows and the floating monitor window and preserved across extension-host restarts.
- Automatically populated whenever a task enters `UNREAD_TRIGGER_TASK_STATUSES = {"completed", "failed", "waiting_approval", "waiting_user"}` (`finish_task`, `reconcile_tasks_in_state`, `delegate_task` `claude_note`, and `hook_runtime` `PermissionRequest`/`Notification` transitions to `waiting_approval`), stamping `task["attention_event_id"]` on attention transitions.
- Automatically cleared when a task moves from `waiting_approval` back to `running` (`UserPromptSubmit` / `PreInvocation` / `Stop` / `Interrupt` / `start_task`) or is `taken_over`, `cancelled`, or `dismissed`.
- CLI contracts:
  - **`hub task mark-read [task_id | --task-id ID] [--all]`**: emits JSON `{ok, task_id, all, changed, removed, unread_task_ids}`.
  - **`hub task mark-unread <task_id>`**: emits JSON `{ok, task_id, changed, unread_task_ids}`.

#### `flash_events` (`dict[event_key, FlashEventRecord | string]`, optional top-level map)

- Atomic cross-window deduplication table for taskbar flash notifications (`FlashWindowEx` with `FLASHW_TRAY | FLASHW_TIMERNOFG`, never stealing foreground focus), capped at `256` entries by oldest `claimed_at` eviction.
- Each entry stores `{"claimed_at": "<ISO-8601 UTC>", "monitor_flashed": bool}` (legacy string values are accepted on validation and upgraded on `--monitor-only`).
- CLI contract:
  - **`hub flash-window [--pid PID] [--workspace-name NAME] [--card-tab-title TITLE] [--monitor-title TITLE] [--event-key KEY] [--monitor-only] [--dry-run] [--json]`**: walks same-exe parent links strictly within the target `Code.exe` process tree, selects the unique matching VS Code window (card tab title -> workspace title -> all visible unowned top-level windows of `main_pid` fallback) plus any open monitor window (`"LordOfAgent 监视"`), deduplicates atomically on `--event-key`, and always prints JSON `{ok, flashed, deduped, dry_run, event_key, start_pid, main_pid, match_reason, fallback_used, matched_hwnds, matched_titles, monitor_hwnds, duration_ms}`.

#### Tri-State Process Liveness (`proc_win.inspect_process_liveness`, M4)

- Returns `("alive", start_ms)`, `("exited", actual_ms_or_none)` (on `ERROR_INVALID_PARAMETER` `87`, non-zero exit time, or `> 1000 ms` start-time mismatch), or `("unknown", None)` (on `ERROR_ACCESS_DENIED` `5`, other Win32 errors, non-Windows, or invalid PID).
- `reap_dead_terminals` and `reconcile_tasks_in_state` reap/fail **only** on `"exited"`. Terminals with `"unknown"` liveness keep their binding untouched and are reported in `reap_dead_terminals`'s additive `"skipped_unknown"` (`[{"term_id", "shell_pid"}]`) list. `cli_exited_in_terminal` requires `"alive"` before inspecting child processes.

---

### 6.3 v7 Additions (`CORE_VERSION = "0.7.0"`, additive within `schema_version = 2`)

Compatibility invariants preserved: `SCHEMA_VERSION = 2`, `CORE_PROTOCOL_VERSION = 2`, `MIN_EXTENSION_VERSION = "0.3.0"`. Existing `schema_version = 2` files without v7 fields validate and migrate cleanly in memory.

#### Session Notes & Native Title Fields (`sessions[session_key]`)

| Field | Type | Description |
|---|---|---|
| `note` | `string \| null` | Optional user-editable free-text local note attached to a session (excluded from handoffs). |
| `user_label` | `string \| null` | Explicit user-pinned display title set inside LordOfAgent (priority `1`). |
| `native_title` | `string \| null` | Extracted CLI native conversation title (priority `2`: Claude `custom-title` > `ai-title` > `summary`; Codex `session_index.jsonl` `thread_name` / newer rollout rename event; `agy` `conversation_summaries.db` `title`). |
| `first_prompt_title` | `string \| null` | First visible user prompt collapsed to single line and trimmed to `<= 40` characters (`text[:39].rstrip() + "…"` when longer), skipping Hub `[LOA-REF v1 ...]` attachment blocks and falling back to `agy` `preview` when transcript has no visible user prompt (priority `3`). |
| `title_source` | `"user" \| "native" \| "first_prompt" \| "generic" \| null` | Active source determining `sessions[session_key]["label"]`. |
| `title_source_mtimes` | `dict[string, [int, int]] \| null` | Normalized source file stat signatures (`[mtime_ns, size]`), including both `conversation_summaries.db` and `-wal` for `agy`; used to skip unchanged reads during `reap_dead_terminals` and `refresh-titles`. |

#### Terminal Backend & Windows Terminal Fields (`terminals[term_id]`)

| Field | Type | Description |
|---|---|---|
| `backend` | `"vscode" \| "windowsTerminal"` | Terminal host backend recorded per terminal at launch/registration (defaults to `"vscode"`). |
| `launch_id` | `string \| null` | Launch spec identifier (`<state_dir>/launches/<launch_id>.json`) for external terminals. |
| `wrapper_pid` | `int \| null` | Wrapper shell process ID (`wt_wrapper_<sha8>.ps1` staying alive inside the WT tab); defaulted into `shell_pid` when `shell_pid` is omitted. |
| `wrapper_started_at_ms` | `int \| null` | UTC epoch creation time (ms) of `wrapper_pid` for PID-reuse-safe liveness and reaping. |
| `cli_pid_started_at_ms` | `int \| null` | UTC epoch creation time (ms) of `cli_pid` for tri-state `cli_exited_in_terminal` verification. |
| `wt_window_name` | `string \| null` | Per-card Windows Terminal named window (`loa-<sanitized_card_id>`). |
| `wt_tab_title` | `string \| null` | Windows Terminal tab title set via `--title` and `$Host.UI.RawUI.WindowTitle`. |

When `backend == "windowsTerminal"`, `request_handover` stamps `"backend": "windowsTerminal"` and `"manual_exit_required": true` on both `term["handover_request"]` and the returned JSON payload (notifying the user to exit the conversation in Windows Terminal rather than killing processes).

#### v7 CLI Contracts

- **`hub session note <session_key> (--note TEXT | --note-stdin) [--json]`**: sets `sessions[session_key]["note"]`.
- **`hub session rename <session_key> (--label TEXT | --clear) [--json]`**: sets or clears `user_label` and recomputes effective `label` and `title_source`.
- **`hub sessions refresh-titles [--probe-only] [--json]`**: performs read-only mtime-gated title extraction outside `StateLock`; `--probe-only` returns `{session_key, cli, current_label, resolved_title, title_source, native_title, first_prompt_title, bound, closed, source_files}` with zero disk writes. `hub bind reap-dead` also refreshes titles on the 30 s tick and returns additive `refreshed_titles`.
- **`hub bind register-terminal`** accepts additive `--backend`, `--launch-id`, `--wrapper-pid`, `--wrapper-started-at-ms`, `--cli-pid-started-at-ms`, `--wt-window-name`, `--wt-tab-title`.
- **`hub flash-window`** accepts additive `--wt-tab-title` (repeatable), `--wt-window-name`, `--card-id`, flashing matching `WindowsTerminal.exe` windows alongside VS Code + monitor windows and returning additive `wt_matched_hwnds`, `wt_matched_titles`, `wt_match_reason`.
- **`hub terminal`** (`check-wt`, `launch`, `focus`, `liveness`): exposes `TerminalBackend` (`vscode` and `windowsTerminal`) and platform external terminal checks.
