"""Fitbit authorization, token rotation, and daily metric normalization."""

from collections.abc import Callable, Mapping
from datetime import timedelta
from hashlib import sha256
from math import floor
from typing import Any, ClassVar, Protocol, cast
from urllib.parse import quote

from molecule_api.bonds.wearable_oauth import (
    AuthorizeStart,
    WearableEndpoints,
    WearableOAuth,
    base64_url_encode,
    iso_utc,
    object_list,
    optional_metrics,
    utc_timestamp,
)
from molecule_api.secrets import SecretDefinition
from molecule_api.wearable import (
    DailyActivity,
    HeartRateSummary,
    HeartRateZone,
    SleepSession,
    SleepStage,
    SleepStageSummary,
    UserConnection,
    WearableCredentialsStore,
    WearableDateRange,
    WeightEntry,
)


class FitbitCodeVerifierStore(Protocol):
    async def put(self, state: str, verifier: str) -> None: ...
    async def take(self, key: str) -> str | None: ...


async def sha256_base64_url(value: str) -> str:
    return base64_url_encode(sha256(value.encode()).digest())


def from_fitbit_activity(date: str, raw: Mapping[str, Any]) -> DailyActivity:
    summary = raw.get("summary") or {}
    distances = object_list(summary.get("distances"))
    total = next((item for item in distances if item.get("activity") == "total"), None)
    kilometers = (
        total.get("distance", 0)
        if total
        else sum(item.get("distance") or 0 for item in distances)
    )
    result: DailyActivity = {
        "date": date,
        "steps": summary.get("steps") or 0,
        "distanceMeters": kilometers * 1000,
        "caloriesOut": summary.get("caloriesOut") or 0,
        "activeMinutes": sum(
            summary.get(key) or 0
            for key in (
                "fairlyActiveMinutes",
                "veryActiveMinutes",
                "lightlyActiveMinutes",
            )
        ),
    }
    metrics = optional_metrics(
        summary,
        {
            "floors": "floors",
            "elevationMeters": "elevation",
            "restingHeartRate": "restingHeartRate",
        },
    )
    return cast(DailyActivity, {**result, **metrics})


_STAGES: dict[str, SleepStage] = {
    "wake": "awake",
    "awake": "awake",
    "light": "light",
    "deep": "deep",
    "rem": "rem",
    "asleep": "asleep",
    "restless": "restless",
}


def map_sleep_stage(level: str) -> SleepStage:
    return _STAGES.get(level, "unknown")


def from_fitbit_sleep(date: str, raw: Mapping[str, Any]) -> list[SleepSession]:
    sessions = []
    for entry in object_list(raw.get("sleep")):
        duration = (entry.get("duration") or 0) / 60_000
        efficiency = entry.get("efficiency")
        speed = efficiency if efficiency is not None else 100
        result: SleepSession = {
            "id": str(entry["logId"]),
            "date": entry.get("dateOfSleep") or date,
            "start": entry["startTime"],
            "end": entry["endTime"],
            "timeInBedMinutes": entry.get("timeInBed", floor(duration + 0.5)),
            "timeAsleepMinutes": entry.get(
                "minutesAsleep", floor(duration * speed / 100 + 0.5)
            ),
            "isMainSleep": bool(entry.get("isMainSleep")),
        }
        if efficiency is not None:
            result["efficiency"] = efficiency
        levels = entry.get("levels") or {}
        summary = levels.get("summary") or {}
        wake = summary.get("wake") or summary.get("awake")
        stages = {
            f"{stage}Minutes": metric["minutes"]
            for stage, metric in (
                ("awake", wake),
                *(
                    (stage, summary.get(stage))
                    for stage in ("light", "deep", "rem", "restless")
                ),
            )
            if metric and metric.get("minutes") is not None
        }
        if stages:
            result["stageSummary"] = cast(SleepStageSummary, stages)
        if isinstance(levels.get("data"), list):
            result["segments"] = []
            for segment in object_list(levels["data"]):
                start = utc_timestamp(segment["dateTime"])
                seconds = segment["seconds"]
                result["segments"].append(
                    {
                        "stage": map_sleep_stage(segment["level"]),
                        "start": iso_utc(start),
                        "end": iso_utc(start + timedelta(seconds=seconds)),
                        "durationSeconds": seconds,
                    }
                )
        sessions.append(result)
    return sorted(sessions, key=lambda session: utc_timestamp(session["start"]))


def from_fitbit_heart_rate(date: str, raw: Mapping[str, Any]) -> HeartRateSummary:
    rows = object_list(raw.get("activities-heart"))
    day = rows[0] if rows else {}
    values = day.get("value") or {}
    result: HeartRateSummary = {"date": day.get("dateTime") or date}
    if values.get("restingHeartRate") is not None:
        result["restingHeartRate"] = values["restingHeartRate"]
    if isinstance(values.get("heartRateZones"), list):
        result["zones"] = []
        for raw_zone in object_list(values["heartRateZones"]):
            if raw_zone.get("min") is None or raw_zone.get("max") is None:
                continue
            zone: HeartRateZone = {
                "name": raw_zone.get("name", "unknown"),
                "minBpm": raw_zone["min"],
                "maxBpm": raw_zone["max"],
                "minutes": raw_zone.get("minutes") or 0,
            }
            if raw_zone.get("caloriesOut") is not None:
                zone["caloriesOut"] = raw_zone["caloriesOut"]
            result["zones"].append(zone)
    return result


def from_fitbit_weight(raw: Mapping[str, Any]) -> list[WeightEntry]:
    entries = []
    for entry in object_list(raw.get("weight")):
        record: WeightEntry = {
            "recordedAt": f"{entry['date']}T{entry.get('time') or '00:00:00'}Z",
            "date": entry["date"],
            "weightKg": entry["weight"],
        }
        if entry.get("logId") is not None:
            record["id"] = str(entry["logId"])
        entries.append(
            cast(
                WeightEntry,
                {
                    **record,
                    **optional_metrics(entry, {"bodyFatPercent": "fat", "bmi": "bmi"}),
                },
            )
        )
    return sorted(entries, key=lambda row: row["recordedAt"])


class FitbitWearable(WearableOAuth):
    provider_name = "fitbit"
    _display_name = "Fitbit"
    _default = WearableEndpoints(
        "https://api.fitbit.com/1",
        "https://www.fitbit.com/oauth2/authorize",
        "https://api.fitbit.com/oauth2/token",
        "https://api.fitbit.com/oauth2/revoke",
    )
    _scopes = ("activity", "heartrate", "sleep", "weight", "profile")
    _confidential = False
    _revoke_field = "token"
    _resource_headers: ClassVar[Mapping[str, str]] = {"Accept-Language": "metric"}
    secret_definitions: ClassVar[tuple[SecretDefinition, ...]] = (
        SecretDefinition("OAUTH_FITBIT_CLIENT_ID", "Fitbit OAuth application ID."),
        SecretDefinition(
            "OAUTH_FITBIT_CLIENT_SECRET",
            "Fitbit confidential-client secret.",
            required=False,
        ),
    )

    def __init__(
        self,
        credentials_store: WearableCredentialsStore,
        redirect_uri: str | Callable[[], str],
        *,
        code_verifier_store: FitbitCodeVerifierStore | None = None,
        **options: Any,
    ) -> None:
        super().__init__(credentials_store, redirect_uri, **options)
        self._verifiers = code_verifier_store

    async def start_authorize(self) -> AuthorizeStart:
        if self._verifiers is None:
            raise ValueError(
                "Fitbit requires a code verifier store to start authorization."
            )
        verifier = base64_url_encode(self._random(32))
        state = base64_url_encode(self._random(16))
        url = self._authorize(
            state,
            code_challenge=await sha256_base64_url(verifier),
            code_challenge_method="S256",
        )
        try:
            await self._verifiers.put(state, verifier)
        except Exception:  # noqa: BLE001 - caller-owned stores may include credentials in arbitrary errors.
            raise RuntimeError("Fitbit could not store a code verifier.") from None
        return {"url": url, "state": state}

    async def connect(self, user_id: str, code: str) -> UserConnection:
        if self._verifiers is None:
            raise ValueError(
                "Fitbit requires a code verifier store or connect_with_verifier()."
            )
        try:
            verifier = await self._verifiers.take(code)
        except Exception:  # noqa: BLE001 - caller-owned stores may include credentials in arbitrary errors.
            raise RuntimeError("Fitbit could not read a code verifier.") from None
        if not verifier:
            raise ValueError("Fitbit could not find the PKCE verifier for this code.")
        return await self.connect_with_verifier(user_id, code, verifier)

    async def connect_with_verifier(
        self, user_id: str, code: str, verifier: str
    ) -> UserConnection:
        return await self._connect(
            user_id, code, account_id_field="user_id", code_verifier=verifier
        )

    async def get_daily_activity(self, user_id: str, date: str) -> DailyActivity:
        return from_fitbit_activity(
            date,
            await self._read_data(
                user_id, f"user/-/activities/date/{quote(date, safe='')}.json"
            ),
        )

    async def get_daily_sleep(self, user_id: str, date: str) -> list[SleepSession]:
        return from_fitbit_sleep(
            date,
            await self._read_data(
                user_id, f"user/-/sleep/date/{quote(date, safe='')}.json"
            ),
        )

    async def get_daily_heart_rate(self, user_id: str, date: str) -> HeartRateSummary:
        return from_fitbit_heart_rate(
            date,
            await self._read_data(
                user_id, f"user/-/activities/heart/date/{quote(date, safe='')}/1d.json"
            ),
        )

    async def get_weight(
        self, user_id: str, date_range: WearableDateRange
    ) -> list[WeightEntry]:
        start, end = (
            quote(date_range["start"], safe=""),
            quote(date_range["end"], safe=""),
        )
        return from_fitbit_weight(
            await self._read_data(
                user_id, f"user/-/body/log/weight/date/{start}/{end}.json"
            )
        )
