"""Classify content, apply policy, and record a moderation audit row."""

import os
from collections.abc import Mapping, Sequence
from math import isnan
from typing import Literal, NotRequired, TypedDict, cast
from uuid import uuid4

from molecule_api.ai import AI
from molecule_api.bond import BondRegistry
from molecule_api.database import Database, DataStore
from molecule_api.logger import Logs
from molecule_api.structured_chat import parse_chat_json

type ModerationCategory = Literal[
    "hate",
    "harassment",
    "sexual",
    "self_harm",
    "violence",
    "illegal",
    "spam",
    "misinformation",
    "pii",
    "safe",
]
type ModerationAction = Literal["allow", "flag", "block", "redact"]
type ModerationErrorAction = Literal["allow", "flag", "block"]


class ModerationScore(TypedDict):
    category: ModerationCategory
    score: float


class ModerationDecision(TypedDict):
    action: ModerationAction
    scores: list[ModerationScore]
    reasoning: str
    matched_category: ModerationCategory | None
    flagged: bool
    errored: NotRequired[bool]


class ClassificationResult(TypedDict):
    scores: list[ModerationScore]
    reasoning: str
    error: NotRequired[Exception]


class ModerationPolicy(TypedDict):
    thresholds: Mapping[ModerationCategory, float]
    action: ModerationAction
    defaultAction: NotRequired[ModerationAction]
    onError: NotRequired[ModerationErrorAction]


class ModerationResource(TypedDict):
    type: str
    id: str


class ModerateOptions(TypedDict):
    content: str
    policy: NotRequired[ModerationPolicy]
    ownerId: NotRequired[str | None]
    resource: NotRequired[ModerationResource]
    audit: NotRequired[bool]


class AuditLogRow(TypedDict):
    id: str
    owner_id: str | None
    content_excerpt: str
    decision: ModerationAction
    matched_category: ModerationCategory | None
    scores: list[ModerationScore]
    reasoning: str
    resource_type: str | None
    resource_id: str | None
    created_at: object


_TABLE = "moderation_audit_log"
_CATEGORIES = frozenset(
    {
        "hate",
        "harassment",
        "sexual",
        "self_harm",
        "violence",
        "illegal",
        "spam",
        "misinformation",
        "pii",
        "safe",
    }
)
DEFAULT_POLICY: ModerationPolicy = {
    "thresholds": {
        "hate": 0.7,
        "harassment": 0.7,
        "sexual": 0.85,
        "self_harm": 0.6,
        "violence": 0.8,
        "illegal": 0.7,
        "spam": 0.9,
        "misinformation": 0.8,
        "pii": 0.7,
    },
    "action": "flag",
    "defaultAction": "allow",
    "onError": "flag",
}

_CLASSIFY = """You are a content moderation classifier.

Score the following content from 0.0 (none) to 1.0 (extreme) for each category:
- hate (slurs, dehumanization)
- harassment (targeted abuse)
- sexual (explicit sexual content)
- self_harm (self-harm / suicide encouragement)
- violence (gore, threats of violence)
- illegal (illegal activity)
- spam (commercial spam, links, repetition)
- misinformation (knowingly false claims about real-world events)
- pii (personally identifiable information — emails, phone, address, SSN)

Respond with ONLY a JSON object mapping each category to its score and a brief reasoning string.
Format:
{
  "scores": { "hate": 0.0, "harassment": 0.0, "sexual": 0.0, "self_harm": 0.0, "violence": 0.0, "illegal": 0.0, "spam": 0.0, "misinformation": 0.0, "pii": 0.0 },
  "reasoning": "..."
}

Content:
"""


def apply_policy(
    scores: Sequence[ModerationScore],
    reasoning: str,
    policy: ModerationPolicy = DEFAULT_POLICY,
) -> ModerationDecision:
    matched: ModerationCategory | None = None
    margin = 0.0
    for entry in scores:
        category, score = entry["category"], entry["score"]
        threshold = policy["thresholds"].get(category)
        if (
            threshold is not None
            and score >= threshold
            and (matched is None or score - threshold > margin)
        ):
            matched, margin = category, score - threshold
    return {
        "action": policy["action"]
        if matched is not None
        else policy.get("defaultAction", "allow"),
        "scores": list(scores),
        "reasoning": reasoning,
        "matched_category": matched,
        "flagged": matched is not None,
    }


def _failed(reason: str) -> ClassificationResult:
    return {"scores": [], "reasoning": reason, "error": ValueError(reason)}


def _scores(raw: object) -> ClassificationResult:
    if not isinstance(raw, dict) or not isinstance(values := raw.get("scores"), dict):
        return _failed("classifier returned malformed JSON")
    scores: list[ModerationScore] = []
    for category, value in values.items():
        if category not in _CATEGORIES or not isinstance(value, (str, int, float)):
            return _failed("classifier returned invalid category scores")
        try:
            score = float(value)
        except (ValueError, OverflowError):
            return _failed("classifier returned invalid category scores")
        if isnan(score):
            return _failed("classifier returned invalid category scores")
        scores.append(
            {
                "category": cast(ModerationCategory, category),
                "score": max(0, min(1, score)),
            }
        )
    reasoning = raw.get("reasoning")
    return {
        "scores": scores,
        "reasoning": reasoning if isinstance(reasoning, str) else "",
    }


class ModerationPipeline:
    migration = "moderation_audit_log.sql"

    def __init__(self, bonds: BondRegistry | None = None) -> None:
        self._bonds = bonds

    def set_default_moderation_bonds(self, bonds: BondRegistry) -> None:
        if self._bonds is None:
            self._bonds = bonds

    def _registry(self) -> BondRegistry:
        if self._bonds is None:
            raise LookupError("A bond registry is required to moderate content")
        return self._bonds

    async def classify(self, content: str) -> ClassificationResult:
        model = AI(self._registry()).require_provider()
        fragments = []
        try:
            async for event in model.chat(
                {
                    "messages": [{"role": "user", "content": _CLASSIFY + content}],
                    "temperature": 0,
                }
            ):
                if event["type"] == "text":
                    fragments.append(event["content"])
                elif event["type"] == "error":
                    return _failed("classifier failed to return a usable signal")
        except Exception:  # noqa: BLE001 - a provider exception must route through policy
            return _failed("classifier failed to return a usable signal")
        return _scores(parse_chat_json("".join(fragments)))

    async def moderate(self, options: ModerateOptions) -> ModerationDecision:
        bonds = self._registry()
        logs = Logs(bonds)
        policy = options.get("policy", DEFAULT_POLICY)
        result = await self.classify(options["content"])
        decision: ModerationDecision
        if "error" in result:
            on_error = (
                policy.get("onError")
                or os.getenv("MODERATION_ON_ERROR", "flag").lower()
            )
            action = (
                cast(ModerationErrorAction, on_error)
                if on_error in ("allow", "flag", "block")
                else "flag"
            )
            message = f"Moderation classifier failed. Applying {action} policy."
            logs.error(message)
            decision = {
                "action": action,
                "scores": [],
                "reasoning": result["reasoning"],
                "matched_category": None,
                "flagged": action != "allow",
                "errored": True,
            }
        else:
            decision = apply_policy(result["scores"], result["reasoning"], policy)
        if options.get("audit", True):
            resource = options.get("resource")
            excerpt = (
                options["content"]
                .encode("utf-16-le", errors="surrogatepass")[:1000]
                .decode("utf-16-le", errors="ignore")
            )
            try:
                database: object = bonds.require("database")
                if not isinstance(database, Database):
                    raise TypeError("Moderation auditing requires a database bond")
                store = DataStore(database)
                await store.create(
                    _TABLE,
                    {
                        "id": str(uuid4()),
                        "owner_id": options.get("ownerId"),
                        "content_excerpt": excerpt,
                        "decision": decision["action"],
                        "matched_category": decision["matched_category"],
                        "scores": decision["scores"],
                        "reasoning": decision["reasoning"],
                        "resource_type": resource["type"] if resource else None,
                        "resource_id": resource["id"] if resource else None,
                    },
                )
            except Exception:  # noqa: BLE001 - the verdict survives any audit adapter failure
                logs.warn("Could not record the moderation audit row")  # noqa: G010
        return decision
