export const SUPPORTED_SCHEMA_VERSION_MAX = 2;
export const SUPPORTED_PROTOCOL_VERSION_MAX = 2;

export type CliKind = "claude" | "codex" | "agy";

export type PackingMode = "full_qa" | "index_only" | "independent_review";

export type ModeFamily = "normal" | "review";

export type SessionStatus =
  | "running"
  | "waiting_for_approval"
  | "your_turn"
  | "idle"
  | "unknown"
  | "hook_untrusted"
  | "closed";

export type BindingState =
  | "pending_first_turn"
  | "pending_reopen"
  | "locked"
  | "unbound";

export type ReopenState = "pending" | "confirmed" | "unconfirmed" | null;

export type StagedPolicy = "refuse" | "withdraw" | "keep";

export type BatchItemStatus =
  | "staged"
  | "verifying"
  | "attached"
  | "unconfirmed"
  | "interrupted";

export type TerminalBackendKind = "vscode" | "windowsTerminal" | "iterm2";

export type ProcessLivenessState = "alive" | "exited" | "unknown";

export interface TerminalRecord {
  /** Set by `hub task request-handover`: a delegated resume asks this idle terminal to close. */
  handover_request?: {
    requested_at: string;
    requested_at_ms: number;
    requester?: string | null;
    session_key: string;
    backend?: TerminalBackendKind | string;
    manual_exit_required?: boolean;
  } | null;
  term_id: string;
  cli: CliKind | null;
  label: string;
  created_by_hub: boolean;
  binding_state: BindingState;
  backend?: TerminalBackendKind;
  launch_id?: string | null;
  session_key: string | null;
  expected_session_key?: string | null;
  reopen_state?: ReopenState;
  reopen_reason?: string | null;
  reopen_actual_session_key?: string | null;
  deferred_session_start?: boolean;
  shell_pid: number | null;
  shell_pid_started_at_ms?: number | null;
  wrapper_pid?: number | null;
  wrapper_started_at_ms?: number | null;
  cli_pid: number | null;
  cli_pid_started_at_ms?: number | null;
  wt_window_name?: string | null;
  wt_tab_title?: string | null;
  card_id?: string | null;
  window_id_hint?: string | null;
  iterm_session_id?: string | null;
  pid?: number | null;
  process_started_at?: number | null;
  closed: boolean;
  closed_at: string | null;
  focused: boolean;
  created_at: string;
  updated_at: string;
  binding_source?: string;
}

export type TaskCliKind =
  | "codex"
  | "agy"
  | "claude_note"
  | "claude_handoff"
  | "note_only";

export type TaskRole = "worker" | "reviewer" | "commander";

export type TaskStatus =
  | "queued"
  | "starting"
  | "running"
  | "cancelling"
  | "stop_unconfirmed"
  | "completed"
  | "completed_unconfirmed"
  | "needs_review"
  | "failed"
  | "cancelled"
  | "waiting_approval"
  | "waiting_user"
  | "taken_over";

export interface TaskFollowUpEntry {
  followup_id: string;
  brief_text?: string;
  brief_path?: string | null;
  title?: string | null;
  requested_by?: string | null;
  created_at: string;
}

export interface TaskTargetSnapshot {
  nickname: string;
  cli: string;
  resolvedModel: string | null;
  effort: string | null;
  cliHome: string | null;
  role: TaskRole | string;
}

export interface TaskDeadlineExtensionEntry {
  extension_index?: number;
  extended_at: string;
  previous_deadline_at: string | null;
  new_deadline_at: string;
  previous_eta_s: number | null;
  added_eta_s: number;
  new_eta_s: number;
  reason: string;
}

export interface TaskInboxMessageRecord {
  message_id: string;
  from_caller: string;
  from_task_id?: string | null;
  created_at: string;
  text: string;
  delivered_at?: string | null;
}

export type WorkOwnerKind =
  | "session"
  | "task"
  | "card"
  | "human"
  | "owner_unverified";

export interface WorkOwnerRef {
  kind: WorkOwnerKind;
  id: string | null;
  session_key?: string | null;
}

export type RoundSubState =
  | "waiting_approval"
  | "waiting_user"
  | "waiting_child"
  | "held";

export interface NativeActivityRecord {
  subagents_active?: number;
  status_note?: string | null;
  active?: boolean;
  [key: string]: unknown;
}

export interface WorkBlockingReasonRecord {
  code?: string;
  reason?: string;
  waiting_on?: string[];
  label?: string | null;
  [key: string]: unknown;
}

export interface TaskStartReceiptRecord {
  ok?: boolean;
  started_at?: string;
  cli?: string;
  pid?: number | null;
  [key: string]: unknown;
}

export type TokenObservationQuality =
  | "observed"
  | "partial"
  | "backfilled"
  | "no_usage"
  | "unavailable";

export type WeightSourceKind = "model_price" | "default_weights";

export type TimelineRateLevel = 0 | 1 | 2 | 3 | 4 | 5 | null;

export interface TaskFrozenUsageRecord {
  cost_usd?: number | null;
  cost_known_usd?: number | null;
  tokens?: Partial<TaskTokenTotals> | null;
  model?: string | null;
  by_model?: Record<string, Partial<TaskTokenTotals>> | null;
  models_used?: string[];
  unpriced_models?: string[];
  has_unpriced?: boolean;
  weighted_tokens?: number | null;
  weight_source?: WeightSourceKind | null;
  observation_quality?: TokenObservationQuality | null;
  backfilled?: boolean;
  baseline_uncertain?: boolean;
  cli_calls?: number | null;
  frozen?: boolean;
  source?: string | null;
  usage_available?: boolean;
  usage_status?: string | null;
  usage_label?: string | null;
  weekly_share_pct?: number | null;
  weekly_share_status?: string | null;
  weekly_share_reason?: string | null;
  weekly_share_label?: string | null;
  quota_start?: Record<string, unknown> | null;
  quota_end?: Record<string, unknown> | null;
  [key: string]: unknown;
}

export interface WorkRoundSummary {
  round_id: string;
  work_id: string;
  round_index: number;
  round_no?: number;
  task_id?: string | null;
  status: TaskStatus;
  sub_state?: string | null;
  held?: boolean;
  held_reason?: string | null;
  execution_generation?: string | null;
  termination_failed?: boolean;
  kill_warning?: string | null;
  possible_hang?: boolean;
  cpu_stalled_minutes?: number | null;
  blocking_reason?: WorkBlockingReasonRecord | null;
  waiting_on?: string[];
  created_at?: string | null;
  started_at?: string | null;
  ended_at?: string | null;
  parent_task_id?: string | null;
  exit_code?: number | null;
  error_reason?: string | null;
  last_message_excerpt?: string | null;
  brief_text?: string | null;
  brief_path?: string | null;
  result_path?: string | null;
  log_path?: string | null;
  usage?: TaskFrozenUsageRecord | null;
  start_receipt?: TaskStartReceiptRecord | null;
  native_activity?: NativeActivityRecord | null;
  requested_by?: "user" | "model" | null;
  unread?: boolean;
  inferred?: boolean;
  cascade_cancelled?: boolean;
  cascade_reason?: string | null;
  result_unknown?: boolean;
}

export interface WorkRecord {
  work_id: string;
  owner_ref: WorkOwnerRef;
  owner_work_id?: string | null;
  owner_session_key?: string | null;
  owner_card_id?: string | null;
  owner_inference?: string | null;
  spawned_in_round?: string | null;
  root_task_id?: string | null;
  head_round_id?: string | null;
  latest_round_id?: string | null;
  round_ids?: string[] | null;
  rounds?: string[] | WorkRoundSummary[] | null;
  round_count?: number | null;
  queue?: Array<string | Record<string, unknown>> | null;
  queued_rounds?: number | null;
  cli?: TaskCliKind | string | null;
  cli_home?: string | null;
  model?: string | null;
  role?: TaskRole | string | null;
  cwd?: string | null;
  title?: string | null;
  status?: TaskStatus | string | null;
  sub_state?: string | null;
  held?: boolean;
  held_reason?: string | null;
  execution_generation?: string | null;
  termination_failed?: boolean;
  kill_warning?: string | null;
  possible_hang?: boolean;
  cpu_stalled_minutes?: number | null;
  blocking_reason?: WorkBlockingReasonRecord | null;
  last_blocking_reason?: WorkBlockingReasonRecord | null;
  waiting_on?: string[];
  created_at?: string | null;
  started_at?: string | null;
  ended_at?: string | null;
  updated_at?: string | null;
  native_session_id?: string | null;
  session_key?: string | null;
  forked_from?: string | null;
  replaces?: string | null;
  replaced_by?: string | null;
  replaces_work_id?: string | null;
  replaced_by_work_id?: string | null;
  legacy_task_ids?: string[] | null;
  inferred?: boolean;
  inferred_label?: string | null;
  work_inferred?: boolean;
  legacy_round_count?: number | null;
  result_unknown?: boolean;
  taken_over_unknown?: boolean;
  native_activity?: NativeActivityRecord | null;
  usage?: TaskFrozenUsageRecord | null;
  target_nickname?: string | null;
  target_snapshot?: TaskTargetSnapshot | null;
  requested_by?: "user" | "model" | null;
  unread?: boolean;
  card_id?: string | null;
  roundtable_id?: string | null;
  roundtable_round?: number | null;
  roundtable_participant?: string | null;
  [key: string]: unknown;
}

export interface OwnerEventRecord {
  event_id?: string;
  kind?: string;
  ts?: string;
  task_id?: string;
  work_id?: string;
  reason?: string;
  owner_ref?: WorkOwnerRef | null;
  [key: string]: unknown;
}

export interface TaskRecord {
  task_id: string;
  parent_task_id: string | null;
  parent_session_key: string | null;
  card_id: string | null;
  cli: TaskCliKind;
  model: string | null;
  role: TaskRole;
  cwd: string;
  cli_home: string | null;
  native_session_id: string | null;
  session_key: string | null;
  transcript_path?: string | null;
  writer: string | null;
  status: TaskStatus;
  created_at: string;
  started_at: string | null;
  ended_at: string | null;
  exit_code: number | null;
  retries: number;
  wrapper_pid: number | null;
  wrapper_started_at_ms: number | null;
  brief_path: string | null;
  result_path: string | null;
  log_path: string | null;
  title: string;
  last_message_excerpt: string | null;
  error_reason: string | null;
  partial_permission_denied?: boolean;
  permission_warning?: string | null;
  updated_at: string;
  target_nickname?: string | null;
  target_snapshot?: TaskTargetSnapshot | null;
  effort?: string | null;
  requested_by?: "user" | "model" | null;
  followups?: TaskFollowUpEntry[];
  handoff_batch_id?: string | null;
  handoff_item_id?: string | null;
  handoff_target_key?: string | null;
  attention_event_id?: string | null;
  eta_s?: number | null;
  deadline_at?: string | null;
  last_extension_eta_s?: number | null;
  deadline_history?: TaskDeadlineExtensionEntry[];
  inbox?: TaskInboxMessageRecord[];
  work_id?: string | null;
  round_id?: string | null;
  round_index?: number | null;
  round_no?: number | null;
  followup_id?: string | null;
  cascade_cancelled?: boolean;
  cascade_reason?: string | null;
  replaces?: string | null;
  replaced_by?: string | null;
  owner_ref?: WorkOwnerRef | null;
  owner_work_id?: string | null;
  sub_state?: string | null;
  held?: boolean;
  held_reason?: string | null;
  execution_generation?: string | null;
  termination_failed?: boolean;
  kill_warning?: string | null;
  possible_hang?: boolean;
  cpu_stalled_minutes?: number | null;
  blocking_reason?: WorkBlockingReasonRecord | null;
  waiting_on?: string[];
  start_receipt?: TaskStartReceiptRecord | null;
  native_activity?: NativeActivityRecord | null;
  usage?: TaskFrozenUsageRecord | null;
  roundtable_id?: string | null;
  roundtable_round?: number | null;
  roundtable_participant?: string | null;
  roundtable_attempt?: number | null;
}

export interface SessionRecord {
  /** Handover in progress: `requested` -> `released` (terminal closed) -> cleared on reopen. */
  handover?: {
    term_id: string;
    requested_at: string;
    requested_at_ms: number;
    state: "requested" | "released";
    updated_at?: string;
    backend?: TerminalBackendKind | string;
    manual_exit_required?: boolean;
  } | null;
  session_key: string;
  cli: CliKind;
  session_id: string;
  label: string;
  note?: string;
  user_label?: string | null;
  native_title?: string | null;
  first_prompt_title?: string | null;
  title_source?: string | null;
  transcript_path: string | null;
  cwd: string | null;
  term_id: string | null;
  binding_state: "locked" | "unbound";
  status: SessionStatus;
  turn_count: number;
  turn_id: string | null;
  active_turn_id?: string | null;
  active_turn_number?: number | null;
  claim_seq?: number;
  submit_seq?: number;
  unseen_reply: boolean;
  approval_pending: boolean;
  approval_summary: string | null;
  approval_since: string | null;
  compacted: boolean;
  compacted_at: string | null;
  closed: boolean;
  reopen_term_id?: string | null;
  reopen_status?: ReopenState;
  reopen_notice?: string | null;
  last_unattached_notice?: string | null;
  last_event_name: string | null;
  last_event_at: string | null;
  created_at: string;
  updated_at: string;
  extra: Record<string, unknown>;
  binding_source?: string;
  task_id?: string | null;
  cli_home?: string | null;
  turn_fingerprints?: string[];
  latest_complete_turn?: number | null;
  latest_complete_turn_fp?: string | null;
  parent_session_key?: string | null;
  active_turn_human_interactive?: boolean;
}

export interface LatestCompleteRoundResult {
  ok: boolean;
  error?: string;
  message?: string;
  source_key?: string;
  has_complete_turn?: boolean;
  latest_complete_turn?: number | null;
  latest_complete_turn_id?: string | null;
  latest_complete_turn_fp?: string | null;
  total_turns?: number;
  is_generating?: boolean;
  tail_unverified?: boolean;
  latest_user_prompt?: string;
  target_key?: string;
  target_closed?: boolean;
  dest_empty?: boolean;
  dest_batch_id?: string | null;
  dest_revision?: number | null;
  round_state?: "incremental" | "upgradeable" | "in_flight" | "already_full";
  classification?: TurnClassification;
  snapshot?: PreviewSnapshot;
  source_transcript_sig?: [number, number];
}

export interface CardRecord {
  card_id: string;
  name: string;
  note: string;
  order: number;
  members: string[];
  collapsed: boolean;
  created_at: string;
  updated_at: string;
}

export interface EvidenceFileSpec {
  path: string;
  display_path: string;
  include_content: boolean;
}

export interface BudgetCheck {
  target_cli: CliKind;
  unit: "chars" | "tokens" | "bytes";
  raw_value: number;
  wrapper_overhead: number;
  effective_value: number;
  soft_limit: number;
  hard_limit: number;
  status: "ok" | "near_limit" | "over_budget";
  soft_warning: boolean;
  over_budget: boolean;
  summary_text: string;
  limit_text: string;
}

export interface BatchItem {
  item_id: string;
  marker: string;
  source_key: string;
  source_label: string;
  source_cli: CliKind;
  mode: PackingMode;
  turns: number[];
  source_turn_count_at_stage: number;
  source_turn_fps?: Record<string, string>;
  rewind_warning?: string | null;
  neutral_prompt: string;
  evidence_files: EvidenceFileSpec[];
  rendered_text: string;
  item_status: BatchItemStatus;
  receipt_text?: string;
  attached_turn: number | null;
  attached_turn_id: string | null;
  attached_line: number | null;
  verified_at: string | null;
  staged_at: string;
  staged_by_caller?: string | null;
  staged_by_caller_source?: string | null;
  staged_by_caller_task_id?: string | null;
  staged_source_session?: string | null;
  staged_target_session?: string | null;
  staged_target_entry?: string | null;
  staged_target_account_home?: string | null;
  staged_target_home_key?: string | null;
}

export interface BatchRecord {
  batch_id: string;
  target_key: string;
  target_cli: CliKind;
  target_label: string;
  target_term_id: string | null;
  migrated_from_term_id?: string | null;
  status: BatchItemStatus;
  mode_family: ModeFamily;
  revision?: number;
  items: BatchItem[];
  combined_budget: BudgetCheck;
  created_at: string;
  updated_at: string;
  claimed_at: string | null;
  verified_at: string | null;
  pre_submit_turn_count?: number;
  attached_turn?: number | null;
  claimed_turn_id?: string;
  claimed_submit_seq?: number;
  staged_by_caller?: string | null;
  staged_by_caller_source?: string | null;
  staged_by_caller_task_id?: string | null;
  staged_target_session?: string | null;
  staged_target_entry?: string | null;
  staged_target_account_home?: string | null;
  staged_target_home_key?: string | null;
  needs_reconfirm?: boolean;
  policy_blocked_reason?: string | null;
  policy_blocked_effect?: string | null;
  policy_blocked_at?: string | null;
}

export interface LedgerDelivery {
  mode: PackingMode;
  target_turn: number | null;
  batch_id: string;
  item_id: string;
  timestamp: string;
}

export interface LedgerEntry {
  source_key: string;
  target_key: string;
  turn: number;
  modes: PackingMode[];
  latest_mode: PackingMode;
  deliveries: LedgerDelivery[];
  possibly_compacted: boolean;
  compacted_at: string | null;
  first_delivered_at: string;
  last_delivered_at: string;
  source_turn_fp?: string | null;
}

export interface HistoryRecord {
  history_id: string;
  timestamp: string;
  batch_id: string;
  item_id: string;
  source_key: string;
  source_label: string;
  source_cli: CliKind | null;
  target_key: string;
  target_label: string;
  target_cli: CliKind;
  mode: PackingMode;
  turns: number[];
  attached_turn: number | null;
  interrupted?: boolean;
}

export interface HubState {
  schema_version: number;
  paused: boolean;
  updated_at: string;
  terminals: Record<string, TerminalRecord>;
  sessions: Record<string, SessionRecord>;
  cards: CardRecord[];
  batches: Record<string, BatchRecord>;
  pending_receipts: Record<string, BatchRecord>;
  ledger: Record<string, Record<string, Record<string, LedgerEntry>>>;
  history: HistoryRecord[];
  last_source_by_target: Record<string, string>;
  tasks?: Record<string, TaskRecord>;
  works?: Record<string, WorkRecord>;
  roundtables?: Record<string, RoundtableIndexRecord>;
  owner_events?: OwnerEventRecord[];
  unread_task_ids?: string[];
  flash_events?: Record<string, { claimed_at?: string; monitor_flashed?: boolean }>;
}

export interface UpgradeableTurnDetail {
  modes: PackingMode[];
  last_delivered_at: string | null;
  latest_mode: PackingMode | null;
}

export interface DeliveredFullTurnDetail {
  possibly_compacted: boolean;
  compacted_at: string | null;
  last_delivered_at: string | null;
  latest_mode: PackingMode | null;
}

export interface TurnClassification {
  incremental: number[];
  upgradeable: number[];
  delivered_full: number[];
  in_flight: {
    staged: number[];
    verifying: number[];
    unconfirmed: number[];
  };
  upgradeable_details: Record<string, UpgradeableTurnDetail>;
  delivered_full_details: Record<string, DeliveredFullTurnDetail>;
}

export interface PriorExposureDetail {
  turn: number;
  timestamp: string | null;
  possibly_compacted: boolean;
}

export interface PriorExposureInfo {
  exposed: boolean;
  exposed_turns: number[];
  target_key: string;
  latest_timestamp: string | null;
  details: PriorExposureDetail[];
}

export interface ExpectedStagedBatchSnapshot {
  target_key: string;
  batch_id: string;
  revision: number;
}

export interface CardStagedTargetInfo {
  target_key: string;
  target_label: string;
  batch_id: string | null;
  revision?: number;
  item_count: number;
  items: BatchItem[];
}

export interface CardClaimedTargetInfo {
  target_key: string;
  target_label: string;
  batch_id: string | null;
  status: string;
  item_count: number;
  items: BatchItem[];
  location: "batches" | "pending_receipts";
}

export interface CardStagedRefusal {
  ok: false;
  error: "staged_batches_present";
  message: string;
  card_id: string;
  staged_targets: CardStagedTargetInfo[];
  claimed_targets: CardClaimedTargetInfo[];
  expected_staged_batches?: ExpectedStagedBatchSnapshot[];
  expected_members?: string[] | null;
  choices: Array<"withdraw" | "keep" | "cancel">;
}

export interface HubErrorResult {
  ok: false;
  error: string;
  message: string;
  budget?: BudgetCheck;
  options?: string[];
  existing_batch_id?: string;
  existing_batch_revision?: number;
  existing_batch?: BatchRecord | null;
  conflicting_turns?: number[];
  card_id?: string;
  staged_targets?: CardStagedTargetInfo[];
  claimed_targets?: CardClaimedTargetInfo[];
  expected_staged_batches?: ExpectedStagedBatchSnapshot[];
  expected_members?: string[] | null;
  choices?: string[];
}

export interface StatusResult {
  ok: true;
  schema_version: number;
  paused: boolean;
  pending_count: number;
  approvals: number;
  your_turn: number;
  staged_batches: number;
  session_count: number;
  terminal_count: number;
  card_count?: number;
  history_count: number;
  sessions: Record<string, SessionRecord>;
  cards?: CardRecord[];
  batches: Record<string, BatchRecord>;
}

export interface SessionsResult {
  ok: true;
  sessions: SessionRecord[];
  count: number;
}

export interface ReadResult {
  ok: true;
  source_key: string;
  text: string;
  total_chars: number;
  offset: number;
  returned_chars: number;
  has_more: boolean;
  next_offset: number;
  turns_included: number[];
}

export interface StructuredTurnRecord {
  turn: number;
  user_text: string;
  assistant_text: string;
  timestamp: string | null;
  turn_id: string | null;
  user_len: number;
  assistant_len: number;
}

export interface ReadStructuredResult {
  ok: true;
  source_key: string;
  turns: StructuredTurnRecord[];
  total_turns: number;
  returned_turns: number;
  returned_chars: number;
  offset: number;
  has_more: boolean;
  next_offset: number;
  turns_included: number[];
}

export interface PreviewSnapshot {
  item_id: string;
  marker: string;
  source_key: string;
  source_label: string;
  source_cli: CliKind;
  mode: PackingMode;
  turns: number[];
  source_turn_count_at_stage: number;
  neutral_prompt: string;
  evidence_files: EvidenceFileSpec[];
  rendered_text: string;
  digest: string;
  created_at: string;
}

export interface PreviewSuccessResult {
  ok: true;
  source_key: string;
  target_key: string;
  target_cli: CliKind;
  target_label: string;
  mode: PackingMode;
  turns: number[];
  source_turn_count: number;
  rendered_text: string;
  item: {
    item_id: string;
    marker: string;
    mode: PackingMode;
    turns: number[];
    neutral_prompt: string;
    evidence_files: EvidenceFileSpec[];
    rendered_text: string;
  };
  snapshot: PreviewSnapshot;
  budget: BudgetCheck;
  combined_budget: BudgetCheck;
  classification: TurnClassification;
  prior_exposure: PriorExposureInfo;
}

export type PreviewResult = PreviewSuccessResult | HubErrorResult;

export interface StageSuccessResult {
  ok: true;
  batch: BatchRecord;
  item: BatchItem;
  budget: BudgetCheck;
}

export type StageResult = StageSuccessResult | HubErrorResult;

export interface UnstageSuccessResult {
  ok: true;
  removed_all?: boolean;
  removed_targets?: string[];
  removed_batch_id?: string;
  removed_item_id?: string;
  target_key?: string;
  batch?: BatchRecord | null;
  budget?: BudgetCheck;
}

export type UnstageResult = UnstageSuccessResult | HubErrorResult;

export interface BatchShowSuccessResult {
  ok: true;
  batch_id?: string;
  target_key?: string;
  batch?: BatchRecord | null;
  batches?: Record<string, BatchRecord>;
  pending_receipts?: Record<string, BatchRecord>;
}

export type BatchShowResult = BatchShowSuccessResult | HubErrorResult;

export interface RetargetSuccessResult {
  ok: true;
  old_target_key?: string;
  target_key: string;
  batch: BatchRecord;
  budget: BudgetCheck;
}

export type RetargetResult = RetargetSuccessResult | HubErrorResult;

export interface VerifySuccessResult {
  ok: true;
  batch_id?: string;
  target_key: string;
  batch: BatchRecord | null;
  matched_items: BatchItem[];
  missing_items: BatchItem[];
  all_attached: boolean;
}

export type VerifyResult = VerifySuccessResult | HubErrorResult;

export interface BatchCopySuccessResult {
  ok: true;
  batch_id?: string;
  target_key: string;
  status?: BatchItemStatus;
  text: string;
  batch?: BatchRecord;
}

export type BatchCopyResult = BatchCopySuccessResult | HubErrorResult;

export interface DismissReceiptSuccessResult {
  ok: true;
  batch_id: string;
  target_key: string;
  removed_from: "batches" | "pending_receipts";
  status: BatchItemStatus;
}

export type DismissReceiptResult = DismissReceiptSuccessResult | HubErrorResult;

export interface BatchEditItemSuccessResult {
  ok: true;
  old_target_key: string;
  target_key: string;
  batch: BatchRecord;
  item: BatchItem;
  budget: BudgetCheck;
}

export type BatchEditItemResult = BatchEditItemSuccessResult | HubErrorResult;

export interface BatchReconcileSuccessResult {
  ok: true;
  checked_batches: string[];
  attached_batches: string[];
  unconfirmed_batches: string[];
}

export type BatchReconcileResult = BatchReconcileSuccessResult | HubErrorResult;

export interface RegisterTerminalSuccessResult {
  ok: true;
  already_pending?: boolean;
  term_id?: string;
  updated?: boolean;
  skipped_ownership_mismatch?: boolean;
  skipped_legacy_unsafe_sync?: boolean;
  reason?: string;
  terminal?: TerminalRecord;
}

export type RegisterTerminalResult = RegisterTerminalSuccessResult | HubErrorResult;

export interface MarkReopenFailedSuccessResult {
  ok: true;
  session_key: string;
  term_id: string | null;
  reason: string;
  session: SessionRecord;
}

export type MarkReopenFailedResult =
  | MarkReopenFailedSuccessResult
  | HubErrorResult;

export interface BindSessionSuccessResult {
  ok: true;
  terminal: TerminalRecord;
  session: SessionRecord;
  migrated_batch_id: string | null;
}

export type BindSessionResult = BindSessionSuccessResult | HubErrorResult;

export interface UnbindResult {
  ok: true;
  term_id: string | null;
  session_key: string | null;
}

export interface FocusTerminalSuccessResult {
  ok: true;
  term_id: string;
  session_key: string | null;
  cleared_unseen_reply: boolean;
}

export type FocusTerminalResult = FocusTerminalSuccessResult | HubErrorResult;

export interface CloseTerminalSuccessResult {
  ok: true;
  term_id: string;
  session_key: string | null;
  closed?: boolean;
  skipped_ownership_mismatch?: boolean;
  skipped_legacy_unsafe_close?: boolean;
  reason?: string;
}

export type CloseTerminalResult = CloseTerminalSuccessResult | HubErrorResult;

export interface PauseResumeResult {
  ok: true;
  paused: boolean;
  updated_at: string;
}

export interface InstallHooksDryRunResult {
  ok: true;
  dry_run: boolean;
  files_written: number;
  targets: Record<
    CliKind,
    {
      target_path: string;
      note?: string;
      config: unknown;
    }
  >;
}

export interface CardListResult {
  ok: true;
  cards: CardRecord[];
  count: number;
}

export interface CardCreateSuccessResult {
  ok: true;
  card: CardRecord;
  cards: CardRecord[];
}

export type CardCreateResult = CardCreateSuccessResult | HubErrorResult;

export interface CardSingleSuccessResult {
  ok: true;
  card: CardRecord;
}

export type CardSingleResult = CardSingleSuccessResult | HubErrorResult;

export interface CardOrderSuccessResult {
  ok: true;
  card: CardRecord;
  cards: CardRecord[];
}

export type CardOrderResult = CardOrderSuccessResult | HubErrorResult;

export interface CardAssignSuccessResult {
  ok: true;
  already_in_card: boolean;
  moved_from_card_id: string | null;
  moved_from_card_name: string | null;
  member_key: string;
  card: CardRecord;
  to_card_id?: string;
}

export type CardAssignResult = CardAssignSuccessResult | HubErrorResult;

export interface CardRemoveSuccessResult {
  ok: true;
  card_id: string;
  removed_member: string;
  staged_policy: StagedPolicy;
  withdrawn_batches: CardStagedTargetInfo[];
  kept_staged_batches: CardStagedTargetInfo[];
  preserved_claimed_batches: CardClaimedTargetInfo[];
  card: CardRecord;
}

export type CardRemoveResult = CardRemoveSuccessResult | CardStagedRefusal | HubErrorResult;

export interface CardDeleteSuccessResult {
  ok: true;
  card_id: string;
  deleted_card: CardRecord;
  staged_policy: StagedPolicy;
  withdrawn_batches: CardStagedTargetInfo[];
  kept_staged_batches: CardStagedTargetInfo[];
  preserved_claimed_batches: CardClaimedTargetInfo[];
  cards: CardRecord[];
}

export type CardDeleteResult = CardDeleteSuccessResult | CardStagedRefusal | HubErrorResult;

export interface TargetDetailSummary {
  target_key: string;
  target_kind: "session" | "pending_terminal";
  cli: CliKind;
  label: string;
  term_id: string | null;
  status: string;
  card_id: string | null;
  card_name: string | null;
  card_order: number | null;
  group: "same_card" | "other_card" | "uncarded";
  detail: string;
  action: "view_staged" | "stage_new" | "preview_only" | "none";
  budget: BudgetCheck | null;
  estimate_text: string | null;
  has_staged_from_source: boolean;
  staged_batch_id: string | null;
  staged_item_ids: string[];
  staged_turns: number[];
  incremental: number[];
  upgradeable: number[];
  delivered_full: number[];
  in_flight: {
    staged: number[];
    verifying: number[];
    unconfirmed: number[];
  };
  has_ledger_record: boolean;
  default_turns: number[];
}

export interface TargetsForSourceSuccessResult {
  ok: true;
  source_key: string;
  source_label: string;
  source_cli: CliKind;
  source_card_id: string | null;
  source_card_name: string | null;
  total_source_turns: number;
  targets: TargetDetailSummary[];
  count: number;
}

export type TargetsForSourceResult = TargetsForSourceSuccessResult | HubErrorResult;

export interface DeployRuntimePlanEntry {
  source: string;
  dest: string;
  rel_path: string;
  size_bytes: number;
  sha256: string;
}

export interface DeployRuntimeDryRunSuccessResult {
  ok: true;
  dry_run: boolean;
  apply: boolean;
  files_written: number;
  source_root: string;
  dest_dir: string;
  file_count: number;
  plan: DeployRuntimePlanEntry[];
}

export type DeployRuntimeDryRunResult =
  | DeployRuntimeDryRunSuccessResult
  | HubErrorResult;

export interface DeployRuntimeApplySuccessResult {
  ok: true;
  dry_run: boolean;
  apply: boolean;
  changed: boolean;
  reused_version: boolean;
  files_written: number;
  verified_sha256: boolean;
  layout: string;
  source_root: string;
  dest_dir: string;
  core_version: string;
  version_id: string;
  version_dir: string;
  pointer_path: string;
  previous_version: string | null;
  shims_written: number;
  keep_versions: number;
  tree_sha256: string;
  migrated_from_flat: boolean;
  legacy_flat_deferred_cleanup: boolean;
  pruned_versions: string[];
  prune_warnings: string[];
  file_count: number;
  plan: DeployRuntimePlanEntry[];
  skipped_downgrade?: boolean;
  deferred?: boolean;
  active_task_ids?: string[];
  reason?: string;
  message?: string;
}

export type DeployRuntimeApplyResult =
  | DeployRuntimeApplySuccessResult
  | HubErrorResult;

export interface HubVersionSuccessResult {
  ok: true;
  core_version: string;
  schema_version: number;
  protocol_version: number;
  min_extension_version?: string;
  runtime_version_id?: string | null;
  runtime_root?: string | null;
  core_path?: string;
  legacy_shim_metadata?: boolean;
}

export type HubVersionResult = HubVersionSuccessResult | HubErrorResult;

export type CoreCompatibilityCheckStatus =
  | "compatible"
  | "incompatible"
  | "unknown";

export type CoreCompatGateState =
  | "pending"
  | "compatible"
  | "incompatible"
  | "unknown";

export interface CoreCompatibilityStatus {
  status: CoreCompatibilityCheckStatus;
  compatible: boolean;
  restartRequired: boolean;
  reason: string | null;
  coreVersion: string | null;
  schemaVersion: number | null;
  protocolVersion: number | null;
  minExtensionVersion: string | null;
  runtimeVersionId: string | null;
}

export type HotUpdateResult =
  | {
      ok: true;
      runtimeChanged: boolean;
      runtimeVersionId: string;
      vsixInstalled: string | null;
      extensionRestarted: boolean;
      restartPromptShown?: boolean;
      restartRequired?: boolean;
      activeCoreHubPath: string;
      activeRuntimeVersionId: string | null;
      activeCoreOverridden: boolean;
      activeCoreVerified?: boolean;
      overrideWarning: string | null;
    }
  | {
      ok: false;
      stage:
        | "in_flight"
        | "source_not_configured"
        | "invalid_source"
        | "missing_config"
        | "unaccepted_build"
        | "cancelled"
        | "deploy_failed"
        | "vsix_install_failed";
      message: string;
    };

export interface LatestUserPromptInfo {
  fullText: string;
  previewText: string;
  timestamp: string | null;
}

export interface ParsedVisibleTurn {
  turn: number;
  userText: string;
  assistantText: string;
}

export interface TaskListSuccessResult {
  ok: true;
  tasks: TaskRecord[];
  count: number;
  reconciled?: string[];
}

export type TaskListResult = TaskListSuccessResult | HubErrorResult;

export interface TaskDismissSuccessResult {
  ok: true;
  task_id: string;
  dismissed: boolean;
}

export type TaskDismissResult = TaskDismissSuccessResult | HubErrorResult;

export interface TaskTakeOverSuccessResult {
  ok: true;
  task_id: string;
  task: TaskRecord;
}

export type TaskTakeOverResult = TaskTakeOverSuccessResult | HubErrorResult;

export interface WriterKeyInfo {
  cli: CliKind;
  cli_home: string | null;
  native_session_id: string;
}

export interface TaskWriterCheckSuccessResult {
  ok: true;
  blocked: boolean;
  blockedBy?: string;
  writerType?: "terminal" | "task";
  hint?: string;
  writer_key: WriterKeyInfo;
}

export type TaskWriterCheckResult = TaskWriterCheckSuccessResult | HubErrorResult;

export interface RosterModelResolver {
  type: string;
  family: string;
  excludeVersions?: string[];
  fallback?: string | null;
}

export type RosterRoleDefaultSpec =
  | string
  | null
  | {
      target?: string | null;
      model?: string | null;
      effort?: string | null;
    };

export interface RosterDefaults {
  codex?: Record<string, RosterRoleDefaultSpec>;
  agy?: Record<string, RosterRoleDefaultSpec>;
  claude?: Record<string, RosterRoleDefaultSpec>;
  worker?: string;
  commander?: string;
  subordinate?: string;
  reviewer?: string;
  [key: string]: unknown;
}

export interface RosterEntry {
  canonical: string;
  aliases: string[];
  kind: "launch" | "note_only" | "copy_for_user" | "handoff";
  cli: TaskCliKind;
  target_cli?: string;
  model: string | null;
  default_effort: string | null;
  allowed_efforts: string[];
  never_launch: boolean;
  label: string;
  description: string;
  modelsByEffort?: Record<string, string>;
  modelResolver?: RosterModelResolver;
}

export interface RosterSuccessResult {
  ok: true;
  entries?: RosterEntry[];
  roster: RosterEntry[];
  defaults?: RosterDefaults;
}

export type RosterResult = RosterSuccessResult | HubErrorResult;

export interface DelegateTargetInfo {
  canonical: string;
  nickname: string;
  aliases: string[];
  kind: "launch" | "note_only" | "copy_for_user" | "handoff";
  cli: TaskCliKind;
  target_cli?: string;
  model: string | null;
  effort: string | null;
  default_effort: string | null;
  allowed_efforts: string[];
  never_launch: boolean;
}

export interface DelegateHandoffCandidate {
  target_key: string;
  session_key: string | null;
  cli: CliKind;
  label: string;
  closed: boolean;
  status: string | null;
}

export interface DelegateSuccessResult {
  ok: true;
  kind?: string;
  message?: string;
  task_id: string;
  work_id?: string | null;
  round_id?: string | null;
  round_index?: number | null;
  card_id: string | null;
  result_path: string | null;
  log_path?: string | null;
  brief_path?: string | null;
  wrapper_pid?: number | null;
  status?: TaskStatus;
  handoff_batch_id?: string | null;
  handoff_item_id?: string | null;
  handoff_target_key?: string | null;
  target: DelegateTargetInfo;
}

export interface DelegateErrorResult extends HubErrorResult {
  task_id?: string;
  result_path?: string | null;
  target?: DelegateTargetInfo;
  blockedBy?: string;
  candidates?: DelegateHandoffCandidate[];
}

export type DelegateResult = DelegateSuccessResult | DelegateErrorResult;

export interface TaskResultSuccessOutput {
  ok: true;
  task_id: string;
  status: TaskStatus;
  exit_code: number | null;
  final_message: string;
  truncated: boolean;
  result_path: string | null;
  error_reason: string | null;
  partial_permission_denied?: boolean;
  permission_warning?: string | null;
  session_key: string | null;
  native_session_id: string | null;
  card_id: string | null;
}

export type TaskResultOutput = TaskResultSuccessOutput | HubErrorResult;

export interface TaskCancelSuccessResult {
  ok: true;
  task_id: string;
  already_cancelled?: boolean;
  terminated?: boolean;
  termination_failed?: boolean;
  retryable?: boolean;
  status?: TaskStatus;
  killed_pid: number | null;
  unstaged_handoff?: unknown;
  kill_warning?: string;
  kill_skipped_reason?: string;
  task: TaskRecord;
}

export type TaskCancelResult = TaskCancelSuccessResult | HubErrorResult;

export interface TaskFollowUpQueuedResult {
  ok: true;
  queued: true;
  parent_task_id: string;
  work_id?: string | null;
  round_id?: string | null;
  followup_id: string;
  queue_length: number;
}

export interface TaskFollowUpResumedResult extends DelegateSuccessResult {
  queued: false;
  parent_task_id: string;
}

export type TaskFollowUpResult =
  | TaskFollowUpQueuedResult
  | TaskFollowUpResumedResult
  | DelegateErrorResult;

export interface TaskMessageSuccessResult {
  ok: true;
  task_id: string;
  work_id?: string | null;
  round_id?: string | null;
  message: TaskInboxMessageRecord;
  unacked_count: number;
  inbox_path: string;
}

export interface TaskMessageErrorResult extends HubErrorResult {
  error:
    | "policy_note_only"
    | "policy_denied"
    | "message_too_large"
    | "empty_message"
    | "task_not_active"
    | "no_executing_round"
    | "round_not_executing"
    | "task_not_found"
    | string;
  effect?: PolicyEffectKind | string;
  work_id?: string | null;
  round_id?: string | null;
}

export type TaskMessageResult = TaskMessageSuccessResult | TaskMessageErrorResult;

export interface TaskWorksSuccessResult {
  ok: true;
  works: WorkRecord[] | Record<string, WorkRecord>;
  owner_events?: OwnerEventRecord[];
  native_count?: number;
  inferred_count?: number;
  total_count?: number;
  count?: number;
  effective_task_count?: number;
  unread_task_ids?: string[];
}

export type TaskWorksResult = TaskWorksSuccessResult | HubErrorResult;

export interface TaskInboxSuccessResult {
  ok: true;
  task_id: string;
  unacked_count: number;
  total_count: number;
  acked_ids: string[];
  delivered_at?: string | null;
  messages: TaskInboxMessageRecord[];
}

export type TaskInboxResult = TaskInboxSuccessResult | HubErrorResult;

export interface ReapDeadResult {
  ok: boolean;
  checked?: number;
  closed?: Array<{
    term_id: string;
    shell_pid: number;
    session_key: string | null;
  }>;
  reconciled_sessions?: string[];
  refreshed_titles?: Array<{
    session_key: string;
    label?: string;
    previous_label?: string;
    title_source?: string;
  }>;
  skipped_unknown?: Array<{
    term_id: string;
    shell_pid: number;
  }>;
}

export interface SessionNoteSuccessResult {
  ok: true;
  session_key: string;
  note: string;
  session: SessionRecord;
}

export type SessionNoteResult = SessionNoteSuccessResult | HubErrorResult;

export interface SessionRenameSuccessResult {
  ok: true;
  session_key: string;
  label: string;
  user_label: string | null;
  title_source: string | null;
  session: SessionRecord;
}

export type SessionRenameResult = SessionRenameSuccessResult | HubErrorResult;

export interface RefreshSessionTitlesSuccessResult {
  ok: true;
  probe_only: boolean;
  total: number;
  updated_count: number;
  skipped_unchanged: number;
  refreshed: Array<{
    session_key: string;
    label?: string;
    previous_label?: string;
    title_source?: string;
  }>;
  sessions: Array<{
    session_key: string;
    resolved_title?: string;
    title_source?: string;
  }>;
}

export type RefreshSessionTitlesResult =
  | RefreshSessionTitlesSuccessResult
  | HubErrorResult;

export interface TaskUnreadMutationSuccessResult {
  ok: true;
  task_id: string | null;
  all?: boolean;
  changed: boolean;
  removed?: string[];
  unread_task_ids: string[];
}

export type TaskUnreadMutationResult =
  | TaskUnreadMutationSuccessResult
  | HubErrorResult;

export interface FlashWindowOptions {
  pid?: number;
  workspaceName?: string;
  cardTabTitles?: readonly string[];
  wtTabTitles?: readonly string[];
  wtWindowName?: string;
  cardId?: string;
  monitorTitle?: string;
  eventKey?: string;
  monitorOnly?: boolean;
  dryRun?: boolean;
}

export interface FlashWindowSuccessResult {
  ok: true;
  flashed: boolean;
  deduped: boolean;
  dry_run: boolean;
  would_flash: boolean;
  claimed: boolean;
  event_key: string | null;
  start_pid: number;
  main_pid: number | null;
  match_reason: string;
  fallback_used: boolean;
  matched_hwnds: number[];
  matched_titles: string[];
  monitor_hwnds: number[];
  excluded_other_pid_count: number;
  wt_matched_hwnds?: number[];
  wt_matched_titles?: string[];
  wt_match_reason?: string;
  duration_ms: number;
}

export type FlashWindowResult = FlashWindowSuccessResult | HubErrorResult;

export interface TerminalCheckWtSuccessResult {
  ok: true;
  available: boolean;
  wt_exe: string | null;
  backend: TerminalBackendKind;
}

export type TerminalCheckWtResult =
  | TerminalCheckWtSuccessResult
  | HubErrorResult;

export interface TerminalBackendHandleRecord {
  term_id: string;
  backend: TerminalBackendKind;
  cli: CliKind | null;
  title: string;
  cwd: string | null;
  card_id: string | null;
  launch_id: string | null;
  shell_pid: number | null;
  shell_pid_started_at_ms: number | null;
  wrapper_pid: number | null;
  wrapper_started_at_ms: number | null;
  cli_pid: number | null;
  cli_pid_started_at_ms: number | null;
  wt_window_name: string | null;
  wt_tab_title: string | null;
  window_id_hint?: string | null;
  iterm_session_id?: string | null;
  pid?: number | null;
  process_started_at?: number | null;
  expected_session_key?: string | null;
  spec_path: string | null;
  extra?: Record<string, unknown>;
}

export interface TerminalLaunchOptions {
  backend?: TerminalBackendKind;
  cardId?: string | null;
  cmd: string;
  cwd?: string;
  title?: string;
  cli?: CliKind;
  termId?: string;
  prelude?: string;
  expectedSessionKey?: string;
  envOverrides?: Record<string, string | null | undefined>;
  dryRun?: boolean;
}

export type PolicyCallerKind = "human" | "claude" | "codex" | "agy" | "unknown";
export type PolicyTargetCliKind = "codex" | "agy" | "claude";
export type PolicyActionKind =
  | "launch_new"
  | "resume"
  | "stage_into_interactive"
  | "read";
export type PolicyEffectKind = "allow" | "note_only" | "deny";
export type PolicyResumeScopeKind = "owned_task_tree" | "any";

export interface PolicyDecision {
  allowed: boolean;
  effect: PolicyEffectKind;
  caller: PolicyCallerKind;
  caller_source: string;
  target: PolicyTargetCliKind;
  action: string;
  resumeScope: PolicyResumeScopeKind | null;
  autoHandover: boolean | null;
  reason: string;
  rule_index: number | null;
  config_valid: boolean;
  caller_task_id: string | null;
  caller_role: string | null;
  target_task_id: string | null;
  ui_token_verified: boolean;
  fork_check?: Record<string, unknown> | null;
  config_dir?: string | null;
  policy_path?: string | null;
}

export interface PolicyExplainResult {
  ok: boolean;
  error?: string;
  schemaVersion?: number;
  config_dir?: string | null;
  policy_path?: string | null;
  caller_identity?: Record<string, unknown>;
  rules?: Array<Record<string, unknown>>;
  cells?: Array<Record<string, unknown>>;
  cell_count?: number;
  summary?: Record<string, number>;
  errors?: string[];
}

export type PolicyCheckResult = ({ ok: true } & PolicyDecision) | HubErrorResult;

export interface PolicySetSuccessResult {
  ok: true;
  config_dir: string;
  policy_path: string;
  caller_identity: Record<string, unknown>;
  previous: Record<string, unknown>;
  updated: Record<string, unknown>;
  rule_count: number;
  cell_count: number;
}

export type PolicySetResult = PolicySetSuccessResult | HubErrorResult;

export interface TerminalLaunchSuccessResult {
  ok: true;
  dry_run: boolean;
  backend: TerminalBackendKind;
  capabilities: {
    prefill: boolean;
    dispose: boolean;
    auto_yield?: boolean;
  };
  handle: TerminalBackendHandleRecord;
  fallback_warning?: string | null;
}

export type TerminalLaunchResult = TerminalLaunchSuccessResult | HubErrorResult;

export interface TerminalFocusOptions {
  termId?: string;
  backend?: TerminalBackendKind;
  wtWindowName?: string;
  wtTabTitle?: string;
  windowIdHint?: string;
  itermSessionId?: string;
  title?: string;
  cardTabTitles?: readonly string[];
  tabIndex?: number;
}

export interface TerminalFocusResult {
  ok: boolean;
  method?: string;
  reason?: string;
  message?: string;
  error?: string;
  term_id?: string;
  hwnd?: number;
  title?: string;
  [key: string]: unknown;
}

export interface TerminalLivenessOptions {
  termId?: string;
  backend?: TerminalBackendKind;
  pid?: number;
  startedAtMs?: number;
}

export interface TerminalLivenessSuccessResult {
  ok: true;
  term_id: string | null;
  backend: TerminalBackendKind;
  liveness: ProcessLivenessState;
  started_at_ms: number | null;
}

export type TerminalLivenessResult =
  | TerminalLivenessSuccessResult
  | HubErrorResult;

export type HooksOwnershipKind = "managed" | "preexisting" | "third_party" | "absent";

export interface HookEntryPlanStatus {
  event: string;
  ownership: HooksOwnershipKind;
  already_present: boolean;
  would_add: boolean;
  adopt_existing?: boolean;
  command: string;
}

export interface HookTargetPlan {
  cli: CliKind;
  target_path: string;
  resolved_path: string;
  exists: boolean;
  valid_json: boolean;
  error: string | null;
  original_sha256: string | null;
  needs_modify: boolean;
  manifest_tracked: boolean;
  counts: {
    managed: number;
    preexisting: number;
    third_party: number;
    would_add: number;
  };
  entries: HookEntryPlanStatus[];
  diff_text: string;
}

export interface PythonProbeInfo {
  ok: boolean;
  exists?: boolean;
  path: string | null;
  version: string | null;
  version_tuple?: number[] | null;
  meets_minimum?: boolean;
  error?: string | null;
}

export interface BatchReconfirmSuccessResult {
  ok: true;
  batch: BatchRecord;
  caller_identity?: Record<string, unknown>;
}

export type BatchReconfirmResult = BatchReconfirmSuccessResult | HubErrorResult;

export interface HooksPlanSuccessResult {
  ok: true;
  dry_run: boolean;
  files_written: number;
  config_dir: string;
  runtime_dir: string;
  python_executable: string;
  python_discovered: boolean;
  python_probe?: PythonProbeInfo;
  runtime_ready?: boolean;
  runtime_errors?: string[];
  selected_clis?: CliKind[];
  preview_hash?: string;
  manifest_path: string;
  manifest_exists: boolean;
  counts: {
    managed: number;
    preexisting: number;
    third_party: number;
    would_add: number;
  };
  files_to_modify: number;
  expected_sha256: Record<string, string | null>;
  targets: HookTargetPlan[];
  summary_lines: string[];
  notes: string[];
}

export type HooksPlanResult = HooksPlanSuccessResult | HubErrorResult;

export interface HooksApplySuccessResult {
  ok: true;
  applied: boolean;
  caller_identity: Record<string, unknown>;
  files_written: number;
  written_paths: string[];
  manifest_written: boolean;
  manifest_path: string;
  preview_hash?: string;
  selected_clis?: CliKind[];
  backup_dir: string | null;
  backup_files: string[];
  counts: HooksPlanSuccessResult["counts"];
  targets: HookTargetPlan[];
  notes: string[];
}

export type HooksApplyResult = HooksApplySuccessResult | HubErrorResult;

export interface HookTargetDoctorReport {
  cli: CliKind;
  target_path: string;
  resolved_path: string;
  file_exists: boolean;
  valid_json: boolean;
  error: string | null;
  script_path: string;
  script_exists: boolean;
  desired_count: number;
  matched_count: number;
  matched_events: string[];
  missing_events: string[];
  modified_entries: Array<Record<string, unknown>>;
  third_party_count: number;
  manifest_tracked: boolean;
  managed_count: number;
  preexisting_count: number;
  healthy: boolean;
  trust_status?: string;
  trust_detail?: Record<string, unknown>;
}

export interface HooksDoctorSuccessResult {
  ok: true;
  healthy: boolean;
  config_dir: string;
  runtime_dir: string;
  python_executable: string;
  python_exists: boolean;
  python_discovered: boolean;
  manifest_path: string;
  manifest_exists: boolean;
  manifest_error: string | null;
  targets: HookTargetDoctorReport[];
}

export type HooksDoctorResult = HooksDoctorSuccessResult | HubErrorResult;

export interface HookRemoveTargetReport {
  cli: CliKind;
  target_path: string;
  resolved_path: string;
  exists: boolean;
  valid_json: boolean;
  error: string | null;
  original_sha256: string | null;
  needs_modify: boolean;
  removed: Array<Record<string, unknown>>;
  skipped_modified: Array<Record<string, unknown>>;
  skipped_preexisting: Array<Record<string, unknown>>;
  already_absent: string[];
  preserved_third_party: number;
  diff_text: string;
}

export interface HooksRemoveSuccessResult {
  ok: true;
  dry_run: boolean;
  applied: boolean;
  caller_identity?: Record<string, unknown> | null;
  files_written: number;
  files_to_modify?: number;
  written_paths?: string[];
  config_dir?: string;
  manifest_written?: boolean;
  manifest_path: string;
  expected_sha256?: Record<string, string | null>;
  backup_dir?: string | null;
  backup_files?: string[];
  removed: Array<Record<string, unknown>>;
  skipped_modified: Array<Record<string, unknown>>;
  skipped_preexisting: Array<Record<string, unknown>>;
  targets: HookRemoveTargetReport[];
  summary_lines: string[];
}

export type HooksRemoveResult = HooksRemoveSuccessResult | HubErrorResult;

export interface SessionImportSuccessResult {
  ok: true;
  session_key: string;
  created: boolean;
  managed: boolean;
  imported: boolean;
  imported_at: string;
  card_id: string | null;
  session: SessionRecord;
}

export type SessionImportResult = SessionImportSuccessResult | HubErrorResult;

export interface DoctorDependencyInfo {
  found: boolean;
  path: string | null;
  version?: string | null;
  compatible?: boolean;
  error?: string | null;
}

export interface CliAccountInfo {
  contract_version?: number;
  cli: CliKind;
  executable: string | null;
  executable_found: boolean;
  executable_source: string;
  home: string;
  home_source: string;
  home_normalized?: string;
  home_key: string;
  home_hash: string;
  config_dir: string;
  cli_config_dir?: string;
  hooks_config_path: string;
  extra_hook_paths?: string[];
  account_id?: string | null;
  account_key?: string;
  account_label?: string | null;
  env_overrides: Record<string, string>;
  runtime_module?: string | null;
  codex_mode?: string;
  use_proxy_check?: boolean;
  isolation?: Record<string, unknown> | null;
}

export interface AccountsResolveSuccessResult {
  ok: true;
  contract_version?: number;
  cli?: CliKind;
  accounts: Record<string, CliAccountInfo>;
}

export type AccountsResolveResult =
  | AccountsResolveSuccessResult
  | HubErrorResult;

export interface DoctorAreaReadiness {
  ready: boolean;
  status?: string;
  reasons?: string[];
  summary?: string;
  reason?: string | null;
  installed_clis?: string[];
  missing_clis?: string[];
  [key: string]: unknown;
}

export interface DoctorReadinessSummary {
  interactive?: DoctorAreaReadiness;
  hooks?: DoctorAreaReadiness;
  delegation?: DoctorAreaReadiness;
  usage?: DoctorAreaReadiness;
}

export type CleanupCategory =
  | "hooks"
  | "statusline"
  | "skills"
  | "runtime"
  | "data"
  | "roundtables"
  | "config";

export interface CleanupInventorySuccessResult {
  ok: true;
  config_dir: string;
  state_dir: string;
  runtime_dir: string;
  inventory_digest?: string;
  active_tasks_running?: boolean;
  active_task_ids?: string[];
  active_roundtable_ids?: string[];
  resolved_targets?: Record<string, string[]> | Array<{
    category: string;
    path: string;
    kind: string;
    owned?: boolean;
    [key: string]: unknown;
  }>;
  categories: Record<
    string,
    {
      present: boolean;
      summary?: string;
      paths?: string[];
      unowned_entries?: string[];
      excluded_entries?: string[];
      unsafe_root?: boolean;
      unsafe_reason?: string | null;
      tables?: Array<{
        roundtable_id: string;
        title: string;
        status: string;
        active: boolean;
        purgeable: boolean;
        owned_file_count: number;
        unowned_count: number;
        bytes: number;
      }>;
      details?: unknown;
      [key: string]: unknown;
    }
  >;
  standalone_command?: string | null;
}

export type CleanupInventoryResult =
  | CleanupInventorySuccessResult
  | HubErrorResult;

export interface CleanupApplySuccessResult {
  ok: true;
  dry_run: boolean;
  applied: boolean;
  selected?: string[];
  items?: string[];
  results: Record<string, unknown>;
  partial?: boolean;
  errors?: string[];
  warnings?: string[];
  remaining_integrations?: Array<Record<string, unknown>>;
  preserved_unowned_paths?: string[];
}

export type CleanupApplyResult = CleanupApplySuccessResult | HubErrorResult;

export interface TaskCleanupSuccessResult {
  ok: true;
  dry_run: boolean;
  applied: boolean;
  older_than_days: number;
  plan_digest?: string;
  partial?: boolean;
  fs_errors?: string[];
  retryable_paths?: string[];
  deleted_tasks: number;
  deleted_works: number;
  deleted_history?: number;
  deleted_dirs: string[];
  deleted_files?: string[];
  pruned_task_ids?: string[];
  skipped_active?: number;
  bytes_freed?: number;
}

export type TaskCleanupResult = TaskCleanupSuccessResult | HubErrorResult;

export interface DoctorSuccessResult {
  ok: boolean;
  healthy: boolean;
  extension: {
    version: string | null;
    reported_by_extension_process: boolean;
  };
  active_core: {
    version: string;
    active_version_id: string | null;
    layout: "versioned" | "checkout" | "bundled";
    runtime_dir: string;
    schema_version: number;
  };
  executors: {
    version: string;
    ok: boolean;
    executors_dir: string;
    present: string[];
    missing: string[];
    manifest_verified: boolean | null;
  };
  hooks: {
    version: string;
    ok: boolean;
    healthy: boolean;
    python_executable?: string | null;
    python_exists?: boolean;
    manifest_exists?: boolean;
    codex_trust_status: "trusted" | "untrusted" | "unknown";
    per_cli: Record<
      string,
      {
        installed: number;
        missing: number;
        modified: number;
        desired: number;
        third_party: number;
        healthy: boolean;
        resolved_path?: string;
        trust_status?: string;
      }
    >;
    targets: HookTargetDoctorReport[];
    error?: string;
  };
  config: {
    config_dir: string;
    config_dir_source: string;
    profile_schema: number | null;
    roster_schema: number | null;
    policy_schema: number | null;
    valid: boolean;
    errors: Array<Record<string, unknown>>;
    warnings: Array<Record<string, unknown>>;
  };
  policy: {
    valid: boolean;
    default: string | null;
    matrix_cells: number;
    errors: Array<Record<string, unknown>>;
  };
  dependencies: {
    python: DoctorDependencyInfo;
    node: DoctorDependencyInfo;
    codex: DoctorDependencyInfo;
    agy: DoctorDependencyInfo;
    claude: DoctorDependencyInfo;
  };
  accounts?: Record<string, CliAccountInfo>;
  readiness?: DoctorReadinessSummary;
  version_mismatch: boolean;
  warnings: string[];
  formatted_text?: string;
}

export type DoctorResult = DoctorSuccessResult | HubErrorResult;

export interface SkillsInstallSuccessResult {
  ok: true;
  installed: boolean;
  forced: boolean;
  files_written: number;
  written_files: string[];
  backup_dir: string | null;
  backup_files: string[];
  dest_dir: string;
  source_dir: string;
  caller_identity: Record<string, unknown>;
}

export interface SkillsInstallErrorResult extends HubErrorResult {
  existing_files?: string[];
  files_written?: number;
  written_files?: string[];
  backup_dir?: string | null;
  backup_files?: string[];
  dest_dir?: string;
  source_dir?: string;
  caller_identity?: Record<string, unknown>;
}

export type SkillsInstallResult =
  | SkillsInstallSuccessResult
  | SkillsInstallErrorResult;

export type OwnershipAttachmentKind =
  | "session"
  | "card_direct"
  | "human"
  | "owner_unverified"
  | "ungrouped";

export interface OwnershipActiveCounts {
  running: number;
  queued: number;
  waitingApproval: number;
  waitingUser: number;
  attention: number;
  totalActive: number;
}

export interface OwnershipCycleEdge {
  taskId: string;
  brokenParentTaskId: string;
}

export interface OwnershipTaskNode {
  task: TaskRecord;
  taskId: string;
  parentTaskId: string | null;
  effectiveParentTaskId: string | null;
  attachmentKind: OwnershipAttachmentKind;
  ownerSessionKey: string | null;
  ownerCardId: string | null;
  isActive: boolean;
  isFinished: boolean;
  hasActiveInSubtree: boolean;
  hasFinishedInSubtree: boolean;
  subtreeActiveCounts: OwnershipActiveCounts;
  subtreeUnreadCount: number;
  hasUnreadInSubtree: boolean;
  cycleDetected: boolean;
  brokenParentTaskId: string | null;
  depth: number;
  children: OwnershipTaskNode[];
  workId?: string;
  work?: WorkRecord;
  ownerRef?: WorkOwnerRef;
  ownerWorkId?: string | null;
  isUserOwned?: boolean;
  isOwnerUnverified?: boolean;
  workInferred?: boolean;
  roundCount?: number;
  activeRoundIndex?: number;
  queuedRoundCount?: number;
  rounds?: WorkRoundSummary[];
  replacesWorkId?: string | null;
  replacedByWorkId?: string | null;
  waitingChildLabel?: string | null;
  nativeParallelHidden?: boolean;
}

export interface OwnershipFinishedEntry {
  node: OwnershipTaskNode;
  sourceParentTaskId: string | null;
  sourceParentTitle: string | null;
}

export interface OwnershipConversationGroup {
  sessionKey: string;
  cardId: string | null;
  session: SessionRecord | null;
  activeRootTasks: OwnershipTaskNode[];
  finishedEntries: OwnershipFinishedEntry[];
  activeCounts: OwnershipActiveCounts;
  finishedCount: number;
  finishedFailedCount: number;
  finishedUnreadCount: number;
  unreadActiveCount: number;
  totalUnreadCount: number;
  hasActiveDescendants: boolean;
  hasFinishedDescendants: boolean;
  allFinished: boolean;
  totalTaskCount: number;
}

export interface OwnershipCardBucket {
  cardId: string;
  card: CardRecord;
  conversations: OwnershipConversationGroup[];
  cardDirectActiveRoots: OwnershipTaskNode[];
  cardDirectFinishedEntries: OwnershipFinishedEntry[];
  cardDirectActiveCounts: OwnershipActiveCounts;
  cardDirectFinishedCount: number;
  cardDirectFinishedFailedCount: number;
  cardDirectFinishedUnreadCount: number;
  cardDirectHasUnread: boolean;
  totalTaskCount: number;
}

export interface OwnershipUngroupedBucket {
  conversations: OwnershipConversationGroup[];
  directActiveRoots: OwnershipTaskNode[];
  directFinishedEntries: OwnershipFinishedEntry[];
  directFinishedCount: number;
  directFinishedFailedCount: number;
  directFinishedUnreadCount: number;
  directHasUnread: boolean;
  totalTaskCount: number;
}

export interface OwnershipModel {
  allTasksById: Map<string, TaskRecord>;
  nodesById: Map<string, OwnershipTaskNode>;
  worksById?: Map<string, WorkRecord>;
  sessionToCardId: Map<string, string>;
  cardBuckets: OwnershipCardBucket[];
  cardBucketById: Map<string, OwnershipCardBucket>;
  conversationBySessionKey: Map<string, OwnershipConversationGroup>;
  ungroupedBucket: OwnershipUngroupedBucket;
  ownerUnverifiedRoots?: OwnershipTaskNode[];
  ownerUnverifiedFinishedEntries?: OwnershipFinishedEntry[];
  ownerUnverifiedTaskCount?: number;
  ownerEvents?: OwnerEventRecord[];
  cycleEdges: OwnershipCycleEdge[];
  totalTaskCount: number;
  sourceState?: HubState;
}

export interface UsageWindowQuota {
  used_percent: number | null;
  resets_at?: string | number | null;
  resets_at_iso?: string | null;
  window_minutes?: number | null;
  remaining_fraction?: number | null;
}

export interface ClaudeQuotaSnapshot {
  available: boolean;
  plan?: string | null;
  five_hour?: UsageWindowQuota | null;
  seven_day?: UsageWindowQuota | null;
  cost_total_usd?: number | null;
  captured_at?: string | null;
  age_sec?: number | null;
  stale?: boolean;
  statusline_state?: string | null;
  error?: string | null;
  [key: string]: unknown;
}

export interface CodexQuotaSnapshot {
  available: boolean;
  plan_type?: string | null;
  five_hour?: UsageWindowQuota | null;
  weekly?: UsageWindowQuota | null;
  credits_balance?: number | string | null;
  captured_at?: string | null;
  age_sec?: number | null;
  stale?: boolean;
  error?: string | null;
  [key: string]: unknown;
}

export interface AgyQuotaGroup {
  name?: string;
  label?: string;
  id?: string;
  five_hour?: UsageWindowQuota | null;
  weekly?: UsageWindowQuota | null;
  buckets?: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

export interface AgyQuotaSnapshot {
  available: boolean;
  groups: AgyQuotaGroup[];
  captured_at?: string | null;
  age_sec?: number | null;
  stale?: boolean;
  last_error?: string | null;
  error?: string | null;
  [key: string]: unknown;
}

export interface TaskTokenTotals {
  input: number;
  cached_input: number;
  cache_write: number;
  output: number;
  total: number;
}

export interface TaskUsageRecord {
  task_id: string;
  cli?: string | null;
  home_key?: string | null;
  tokens: TaskTokenTotals;
  models_used: string[];
  unpriced_models: string[];
  cost_usd: number | null;
  cost_known_usd?: number | null;
  weighted_tokens?: number | null;
  weight_source?: WeightSourceKind | null;
  observation_quality?: TokenObservationQuality | null;
  backfilled?: boolean;
  baseline_uncertain?: boolean;
  has_unpriced: boolean;
  quota_only_pricing?: boolean;
  cost_status?: string | null;
  cost_label?: string | null;
  usage_available?: boolean;
  usage_status?: string | null;
  usage_label?: string | null;
  /** Compact sparse per-task rate buckets from transcript ingestion/backfill: [bucket_start_sec, weighted_tokens, usd_or_null] */
  buckets_1m?: Array<[number, number, number | null]>;
  buckets_5m?: Array<[number, number, number | null]>;
  buckets_15m?: Array<[number, number, number | null]>;
  bucket_coverage?: string | null;
  profile_revision?: string | null;
  weekly_share_pct: number | null;
  weekly_share_status?: string | null;
  weekly_share_reason?: string | null;
  weekly_share_label?: string | null;
  weekly_share_pool?: string | null;
  weekly_share_pool_key?: string | null;
  frozen?: boolean;
  cli_calls?: number | null;
  estimated?: boolean;
  subtree_usage?: {
    task_ids?: string[];
    node_count?: number;
    descendant_count?: number;
    tokens: TaskTokenTotals;
    weighted_tokens?: number | null;
    cost_usd: number | null;
    cost_known_usd?: number | null;
    has_unpriced: boolean;
    quota_only_pricing?: boolean;
    has_unknown_unpriced?: boolean;
    cost_status?: string | null;
    cost_label?: string | null;
    unpriced_models?: string[];
    weekly_share_by_cli?: Record<string, number | Record<string, unknown> | null>;
    weekly_share_by_pool?: Record<string, Record<string, unknown>>;
    [key: string]: unknown;
  } | null;
  [key: string]: unknown;
}

export interface PoolCalibrationRecord {
  pool_key: string;
  cli: string;
  home_key: string;
  pool: string;
  reset_key: string;
  resets_at_iso?: string | null;
  status: "calibrated" | "insufficient";
  reason?: string | null;
  unit: "usd" | "weighted_tokens";
  k_pct_per_unit: number | null;
  k_pct_per_1m_weighted_tokens?: number | null;
  window_start?: string | null;
  window_end?: string | null;
  window_delta_pct?: number | null;
  window_units?: number | null;
  integer_pool?: boolean;
  increments?: number | null;
  quota_samples?: number;
  consumer_count?: number;
  unmeasured_consumers?: number;
  main_session_units?: number;
}

export interface MainSessionRateProfile {
  session_key: string;
  session_id?: string;
  cli: string;
  home_key?: string | null;
  pool?: string | null;
  model?: string | null;
  coverage: "complete" | "partial" | "unavailable" | string;
  profile_revision: string;
  total_weighted_tokens: number;
  total_cost_usd: number | null;
  weight_source?: WeightSourceKind | null;
  quota_only_pricing?: boolean;
  cost_status?: string | null;
  cost_label?: string | null;
  last_event_at?: string | null;
  weekly_share_pct?: number | null;
  weekly_share_estimated?: boolean;
  weekly_share_status?: string | null;
  weekly_share_label?: string | null;
  weekly_share_reason?: string | null;
  weekly_share_pool?: string | null;
  weekly_share_pool_key?: string | null;
  /** Compact sparse buckets: [bucket_start_sec, weighted_tokens, usd_or_null] */
  buckets_1m?: Array<[number, number, number | null]>;
  buckets_5m?: Array<[number, number, number | null]>;
  buckets_15m?: Array<[number, number, number | null]>;
}

export interface PricingModelRates {
  input: number;
  cached_input: number;
  cache_write: number;
  output: number;
}

export interface UnpricedModelRecord {
  provider: string;
  model: string;
  tokens?: number;
  task_ids?: string[];
  [key: string]: unknown;
}

export interface UsageSnapshotSuccessResult {
  ok: true;
  captured_at: string;
  capture_scope: string;
  state_dir: string;
  config_dir: string;
  providers: {
    claude: ClaudeQuotaSnapshot;
    codex: CodexQuotaSnapshot;
    agy: AgyQuotaSnapshot;
  };
  calibrations?: Record<string, unknown>;
  pool_calibrations?: Record<string, PoolCalibrationRecord>;
  main_sessions?: Record<string, MainSessionRateProfile>;
  tasks: Record<string, TaskUsageRecord>;
  works?: Record<string, TaskUsageRecord>;
  task_ingest_stats?: Record<string, unknown>;
  pricing: {
    schemaVersion: number;
    pricing_revision?: string;
    pricing_path: string;
    user_file_exists: boolean;
    relativeWeights?: Record<string, PricingModelRates>;
    providers: Record<string, Record<string, PricingModelRates>>;
    provenance: Record<string, Record<string, string>>;
    negative_cache?: Record<string, string>;
    entries?: Array<Record<string, unknown>>;
  };
  unpriced_models: UnpricedModelRecord[];
}

export type UsageSnapshotResult = UsageSnapshotSuccessResult | HubErrorResult;

export interface ConfigVersionsInfo {
  profile_sha256: string;
  roster_sha256: string;
  policy_sha256: string;
  pricing_sha256?: string;
  bundle_version: string;
}

export interface PolicyRuleRecord {
  caller: PolicyCallerKind[];
  target: PolicyTargetCliKind[];
  targetEntry?: string;
  actions: Partial<Record<PolicyActionKind, PolicyEffectKind>>;
  constraints?: {
    resumeScope?: PolicyResumeScopeKind;
    autoHandover?: boolean;
  };
}

export interface ConfigSnapshotSuccessResult {
  ok: true;
  config_dir: string;
  profile: Record<string, unknown>;
  roster: Record<string, unknown>;
  policy: {
    schemaVersion: number;
    default: PolicyEffectKind;
    rules: PolicyRuleRecord[];
  };
  pricing: {
    schemaVersion: number;
    pricing_path?: string;
    user_file_exists?: boolean;
    providers: Record<string, Record<string, PricingModelRates>>;
    provenance: Record<string, Record<string, string>>;
    negative_cache?: Record<string, string>;
    entries?: Array<Record<string, unknown>>;
  };
  versions: ConfigVersionsInfo;
  provenance?: Record<string, unknown>;
  warnings?: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

export type ConfigSnapshotResult = ConfigSnapshotSuccessResult | HubErrorResult;

export interface ConfigApplyPayload {
  expected_versions: Partial<ConfigVersionsInfo>;
  profile_patch?: Record<string, unknown> | null;
  roster?: Record<string, unknown> | null;
  policy?: Record<string, unknown> | null;
  pricing?: Record<string, unknown> | null;
}

export interface ConfigApplySuccessResult {
  ok: true;
  config_dir: string;
  applied_sections: string[];
  versions: ConfigVersionsInfo;
  backup_dir?: string | null;
  bundle?: ConfigSnapshotSuccessResult;
  [key: string]: unknown;
}

export type ConfigApplyResult = ConfigApplySuccessResult | HubErrorResult;

export type SettingsSectionId =
  | "permissions"
  | "roster"
  | "execution"
  | "usage"
  | "terminal"
  | "diagnostics";

export interface SettingsDeepLink {
  section?: SettingsSectionId;
  action?: PolicyActionKind;
  caller?: PolicyCallerKind;
  target?: PolicyTargetCliKind;
  targetEntry?: string;
  provider?: string;
  model?: string;
  reason?: string;
  historicalRuleSummary?: string;
}

export type RoundtableStatus =
  | "created"
  | "awaiting_host"
  | "dispatching"
  | "collecting"
  | "round_complete"
  | "attention_required"
  | "recovery_required"
  | "finished"
  | "stopped";

export type RoundtableOutcome =
  | "agreed"
  | "action_agreed"
  | "evidence_needed"
  | "disputed"
  | "stalled"
  | "budget_reached"
  | "incomplete"
  | "stopped_by_user";

export interface RoundtableAttemptRecord {
  attempt_no: number;
  status: string;
  task_id?: string | null;
  work_id?: string | null;
  detached?: boolean;
  accepted_for_voting?: boolean;
  partial_permission_denied?: boolean;
  malformed_structured?: boolean;
  result_path?: string | null;
  started_at?: string | null;
  ended_at?: string | null;
  [key: string]: unknown;
}

export interface RoundtableRoundRecord {
  number: number;
  packet_id?: string | null;
  packet_sha256?: string | null;
  packet_bytes?: number;
  status: string;
  host_answer?: {
    sealed?: boolean;
    sha256?: string | null;
    sealed_at?: string | null;
    artifact_rel?: string | null;
    malformed_structured?: boolean;
    eligible_for_agreement?: boolean;
  } | null;
  attempts?: Record<string, RoundtableAttemptRecord[]>;
  accepted_attempt?: Record<string, number>;
  material_progress?: boolean;
  [key: string]: unknown;
}

export interface RoundtableReviewerSpec {
  participant_id: string;
  to?: string;
  cli?: string;
  target_snapshot?: Record<string, unknown> | null;
  capabilities?: Record<string, unknown> | null;
  warnings?: string[];
  [key: string]: unknown;
}

export interface RoundtableIndexRecord {
  roundtable_id: string;
  schema_version?: number;
  title: string;
  card_id?: string | null;
  cwd?: string | null;
  artifact_dir?: string | null;
  status: RoundtableStatus | string;
  outcome?: RoundtableOutcome | string | null;
  current_round: number;
  revision: number;
  open_blockers?: number;
  external_attempts_used?: number;
  experiments_run_count?: number;
  incomplete_continuity?: boolean;
  host?: {
    participant_id: string;
    cli: string;
    owner_caller?: string;
    owner_session_key?: string | null;
    account_key?: string | null;
  };
  participants: string[];
  reviewers?: Record<string, RoundtableReviewerSpec>;
  limits?: {
    max_rounds: number;
    max_external_attempts: number;
    max_packet_bytes?: number;
    max_experiments?: number;
    max_concurrent_reviewers?: number;
    min_rounds_for_agreement?: number;
    stall_rounds_limit?: number;
    extensions?: Array<Record<string, unknown>>;
  };
  experiment_quorum?: {
    mode?: string;
    fixed_count?: number | null;
    required_count: number;
    total_participants: number;
    reviewer_count: number;
  };
  counters?: {
    open_issues?: number;
    open_blockers?: number;
    resolved_issues?: number;
    propositions_count?: number;
    experiments_proposed?: number;
    experiments_quorum_met?: number;
    experiments_run?: number;
    consecutive_stall_rounds?: number;
  };
  rounds?: RoundtableRoundRecord[];
  created_at?: string;
  updated_at?: string;
  [key: string]: unknown;
}

export interface RoundtableParticipantUsageRow {
  participant_id?: string;
  cli?: string;
  cost_usd: number | null;
  cost_status?: string;
  not_counted?: boolean;
  note?: string;
  input_tokens?: number | null;
  output_tokens?: number | null;
  estimated_session_level?: boolean;
  unknown?: boolean;
  provider_pool?: string | null;
  [key: string]: unknown;
}

export interface RoundtableExperimentUsageAttempt {
  exp_id?: string;
  attempt_no?: number;
  task_id?: string;
  work_id?: string | null;
  cli?: string;
  cost_usd?: number | null;
  cost_status?: string;
  [key: string]: unknown;
}

export interface RoundtableUsageSummary {
  total_known_cost_usd?: number | null;
  known_cost_usd?: number | null;
  total_cost_usd?: number | null;
  has_unknown_cost?: boolean;
  host_not_counted?: boolean;
  host_note?: string;
  by_participant?: Record<string, RoundtableParticipantUsageRow>;
  experiments?: {
    attempts_count?: number;
    attempts?: RoundtableExperimentUsageAttempt[];
    cost_usd?: number | null;
    cost_known_usd?: number | null;
    cost_status?: string;
    [key: string]: unknown;
  };
  by_provider_pool?: Record<string, Record<string, unknown>>;
  projected_next_round?: Record<string, unknown> | null;
  included_task_ids?: string[];
  included_work_ids?: string[];
  [key: string]: unknown;
}

export interface RoundtableInspectSuccessResult {
  ok: true;
  roundtable: RoundtableIndexRecord;
  participant_states?: Record<string, Record<string, unknown>>;
  propositions?: Array<Record<string, unknown>> | Record<string, Record<string, unknown>>;
  issues?: Array<Record<string, unknown>> | Record<string, Record<string, unknown>>;
  experiments?: Array<Record<string, unknown>> | Record<string, Record<string, unknown>>;
  evidence?: Array<Record<string, unknown>> | Record<string, Record<string, unknown>>;
  comments?: Array<Record<string, unknown>>;
  latest_responses?: Record<string, Record<string, unknown>>;
  unexplained_revisions?: Array<Record<string, unknown>>;
  agreement_eligible?: boolean;
  agreement_unmet_conditions?: string[];
  stall?: Record<string, unknown>;
  usage?: RoundtableUsageSummary;
  [key: string]: unknown;
}

export type RoundtableInspectResult = RoundtableInspectSuccessResult | HubErrorResult;

export interface RoundtableListSuccessResult {
  ok: true;
  count: number;
  roundtables: RoundtableIndexRecord[];
  [key: string]: unknown;
}

export type RoundtableListResult = RoundtableListSuccessResult | HubErrorResult;

export interface RoundtableReadSuccessResult {
  ok: true;
  roundtable_id: string;
  round: number;
  answers?: Record<string, Record<string, unknown>>;
  [key: string]: unknown;
}

export type RoundtableReadResult = RoundtableReadSuccessResult | HubErrorResult;

export interface RoundtableIssuesSuccessResult {
  ok: true;
  roundtable_id: string;
  count: number;
  open_blockers: number;
  issues: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

export type RoundtableIssuesResult = RoundtableIssuesSuccessResult | HubErrorResult;

export interface RoundtableExportSuccessResult {
  ok: true;
  roundtable_id: string;
  format: "markdown" | "json";
  content?: string;
  output_path?: string | null;
  [key: string]: unknown;
}

export type RoundtableExportResult = RoundtableExportSuccessResult | HubErrorResult;

export interface RoundtableMutationSuccessResult {
  ok: true;
  roundtable_id: string;
  [key: string]: unknown;
}

export type RoundtableMutationResult = RoundtableMutationSuccessResult | HubErrorResult;

export interface RoundtableMemberLockInfo {
  roundtableId: string;
  round: number;
  participantId: string;
  taskId?: string | null;
  workId?: string | null;
}

