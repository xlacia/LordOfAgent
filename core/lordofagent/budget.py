"""Target-native budget measurement and formatting for LordOfAgent v1."""

from __future__ import annotations

from dataclasses import asdict, dataclass
import math
from typing import Any, Mapping

from .schema import validate_cli

CLAUDE_SOFT_LIMIT = 8_500
CLAUDE_HARD_LIMIT = 10_000

CODEX_SOFT_LIMIT = 8_500
CODEX_HARD_LIMIT = 10_000

AGY_WRAPPER_OVERHEAD_BYTES = 245
AGY_SOFT_LIMIT_BYTES = 40 * 1024  # 40,960 bytes
AGY_HARD_LIMIT_BYTES = 48 * 1024  # 49,152 bytes

OVER_BUDGET_OPTIONS: tuple[str, ...] = ("shrink_range", "index_only", "cancel")


@dataclass
class BudgetCheck:
    """Budget evaluation result in a target CLI's native unit."""

    target_cli: str
    unit: str
    raw_value: int
    wrapper_overhead: int
    effective_value: int
    soft_limit: int
    hard_limit: int
    status: str
    soft_warning: bool
    over_budget: bool
    summary_text: str
    limit_text: str

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def estimate_codex_tokens(text: str) -> int:
    """Deterministic stdlib token estimator: ceil(ascii_chars / 4) + non_ascii_chars."""
    ascii_chars = sum(1 for ch in text if ord(ch) < 128)
    non_ascii_chars = len(text) - ascii_chars
    return math.ceil(ascii_chars / 4) + non_ascii_chars


def format_limit_label(target_cli: str) -> str:
    """Return human-readable limit label matching UI mockups."""
    validate_cli(target_cli)
    if target_cli == "claude":
        return "Claude 上限 10,000 字符"
    if target_cli == "codex":
        return "Codex 上限 10,000 tokens"
    return "agy 上限 48 KiB（建议 ≤ 40 KiB）"


def format_budget_summary(
    target_cli: str,
    effective_value: int,
    wrapper_overhead: int = 0,
) -> str:
    """Return human-readable size + limit string matching UI mockups."""
    limit_label = format_limit_label(target_cli)
    if target_cli == "claude":
        return f"约 {effective_value:,} 字符 · {limit_label}"
    if target_cli == "codex":
        return f"约 {effective_value:,} tokens · {limit_label}"
    kib = effective_value / 1024.0
    return f"约 {kib:.1f} KiB（{effective_value:,} B，含 {wrapper_overhead} B 包装） · {limit_label}"


def measure_text(target_cli: str, text: str) -> BudgetCheck:
    """Measure final concatenated text against target_cli's native budget."""
    validate_cli(target_cli)

    if target_cli == "claude":
        unit = "chars"
        raw_value = len(text)
        wrapper_overhead = 0
        soft_limit = CLAUDE_SOFT_LIMIT
        hard_limit = CLAUDE_HARD_LIMIT
    elif target_cli == "codex":
        unit = "tokens"
        raw_value = estimate_codex_tokens(text)
        wrapper_overhead = 0
        soft_limit = CODEX_SOFT_LIMIT
        hard_limit = CODEX_HARD_LIMIT
    else:
        unit = "bytes"
        raw_value = len(text.encode("utf-8"))
        wrapper_overhead = AGY_WRAPPER_OVERHEAD_BYTES
        soft_limit = AGY_SOFT_LIMIT_BYTES
        hard_limit = AGY_HARD_LIMIT_BYTES

    effective_value = raw_value + wrapper_overhead
    over_budget = effective_value > hard_limit
    soft_warning = effective_value > soft_limit
    if over_budget:
        status = "over_budget"
    elif soft_warning:
        status = "near_limit"
    else:
        status = "ok"

    return BudgetCheck(
        target_cli=target_cli,
        unit=unit,
        raw_value=raw_value,
        wrapper_overhead=wrapper_overhead,
        effective_value=effective_value,
        soft_limit=soft_limit,
        hard_limit=hard_limit,
        status=status,
        soft_warning=soft_warning,
        over_budget=over_budget,
        summary_text=format_budget_summary(
            target_cli, effective_value, wrapper_overhead
        ),
        limit_text=format_limit_label(target_cli),
    )


def over_budget_options() -> list[str]:
    """Return allowed user choices when staging exceeds the target hard limit."""
    return list(OVER_BUDGET_OPTIONS)


def format_target_unit_estimate(budget: BudgetCheck | Mapping[str, Any]) -> str:
    """Format compact target-unit estimate for QuickPick target detail lines."""
    if isinstance(budget, BudgetCheck):
        target_cli = budget.target_cli
        effective_value = int(budget.effective_value)
    else:
        target_cli = str(budget["target_cli"])
        effective_value = int(budget["effective_value"])
    validate_cli(target_cli)
    if target_cli == "codex":
        return f"约 {effective_value:,} tokens"
    if target_cli == "claude":
        return f"约 {effective_value:,} 字符"
    return f"约 {effective_value / 1024.0:.1f} KiB"


def format_over_budget_message(check: BudgetCheck) -> str:
    """Format the refusal banner matching Mockup 2 / Attach.dc.html."""
    if check.target_cli == "agy":
        eff_kib = check.effective_value / 1024.0
        lim_kib = check.hard_limit / 1024.0
        return (
            f"合计约 {eff_kib:.1f} KiB（{check.effective_value:,} bytes），"
            f"超过 {lim_kib:.0f} KiB（{check.hard_limit:,} bytes） · 这一项没加入"
        )
    return (
        f"合计约 {check.effective_value:,}，超过 {check.hard_limit:,} · 这一项没加入"
    )
