"""Condense the Pi CLI's LF-framed event stream into a run summary."""

import json
from typing import NotRequired, TypedDict

from molecule_api.agent_run import AgentRunUsage


class PiRunSummary(TypedDict):
    sawSessionHeader: bool
    settled: bool
    lastStopReason: NotRequired[str]
    lastErrorMessage: NotRequired[str]
    lastText: str
    answeredBy: list[str]
    retryFailure: NotRequired[str]
    usage: NotRequired[AgentRunUsage]
    lines: list[str]
    unparsed: int


def split_jsonl_records(text: str) -> list[str]:
    return [line.removesuffix("\r") for line in text.split("\n") if line.strip()]


def _display(value: object) -> str:
    if value is None:
        return "undefined"
    if isinstance(value, bool):
        return str(value).lower()
    return str(value)


def _add_usage(summary: PiRunSummary, fields: object) -> None:
    if not isinstance(fields, dict):
        return
    usage = summary.setdefault(
        "usage",
        {
            "inputTokens": 0,
            "outputTokens": 0,
            "cacheReadTokens": 0,
            "cacheCreationTokens": 0,
        },
    )
    for target, source in (
        ("inputTokens", "input"),
        ("outputTokens", "output"),
        ("cacheReadTokens", "cacheRead"),
        ("cacheCreationTokens", "cacheWrite"),
    ):
        value = fields.get(source)
        if type(value) is int and value >= 0:
            usage[target] += value


def summarize_pi_events(stdout: str) -> PiRunSummary:
    summary: PiRunSummary = {
        "sawSessionHeader": False,
        "settled": False,
        "lastText": "",
        "answeredBy": [],
        "lines": [],
        "unparsed": 0,
    }
    for index, record in enumerate(split_jsonl_records(stdout)):
        try:
            event = json.loads(record)
        except ValueError:
            summary["unparsed"] += 1
            continue
        if not isinstance(event, dict):
            continue
        match event.get("type"):
            case "session":
                if index == 0:
                    summary["sawSessionHeader"] = True
            case "agent_settled":
                summary["settled"] = True
            case "message_end":
                message = event.get("message")
                if not isinstance(message, dict) or message.get("role") != "assistant":
                    continue
                _add_usage(summary, message.get("usage"))
                for source, target in (
                    ("stopReason", "lastStopReason"),
                    ("errorMessage", "lastErrorMessage"),
                ):
                    value = message.get(source)
                    if isinstance(value, str):
                        summary[target] = value
                    else:
                        summary.pop(target, None)
                summary["lastText"] = "\n\n".join(
                    block["text"]
                    for block in (message.get("content") or [])
                    if isinstance(block, dict)
                    and block.get("type") == "text"
                    and isinstance(block.get("text"), str)
                )
                provider, model = message.get("provider"), message.get("model")
                if (
                    isinstance(provider, str)
                    and provider
                    and isinstance(model, str)
                    and model
                ):
                    who = f"{provider}/{model}"
                    if who not in summary["answeredBy"]:
                        summary["answeredBy"].append(who)
                reason = summary.get("lastStopReason")
                if reason in {"error", "aborted"}:
                    summary["lines"].append(
                        f"[pi] assistant {reason}: {summary.get('lastErrorMessage', '')}"
                    )
            case "tool_execution_start":
                args = event.get("args")
                detail = ""
                if isinstance(args, dict):
                    detail = next(
                        (
                            args[key]
                            for key in ("command", "path")
                            if isinstance(args.get(key), str)
                        ),
                        "",
                    )
                summary["lines"].append(
                    f"[pi] {_display(event.get('toolName'))} {detail}".rstrip()[:300]
                )
            case "tool_execution_end":
                if event.get("isError") is True:
                    summary["lines"].append(
                        f"[pi] {_display(event.get('toolName'))} failed"
                    )
            case "compaction_end":
                result = event.get("result")
                if isinstance(result, dict):
                    _add_usage(summary, result.get("usage"))
                summary["lines"].append(
                    f"[pi] context compacted ({_display(event.get('reason'))})"
                )
            case "auto_retry_start":
                summary["lines"].append(
                    f"[pi] retry {_display(event.get('attempt'))}/{_display(event.get('maxAttempts'))}: {event.get('errorMessage') or ''}"
                )
            case "auto_retry_end":
                if event.get("success") is False:
                    error = (
                        str(event["finalError"])
                        if event.get("finalError") is not None
                        else "retries exhausted"
                    )
                    summary["retryFailure"] = error
                    summary["lines"].append(f"[pi] retries exhausted: {error}")
                else:
                    summary.pop("retryFailure", None)
    return summary
