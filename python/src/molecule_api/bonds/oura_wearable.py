"""Oura Ring connections and normalization of daily wearable readings."""

from collections.abc import Mapping
from datetime import timedelta
from itertools import groupby
from math import floor
from typing import Any, ClassVar, cast

from molecule_api.bonds.wearable_oauth import (
    AuthorizeStart,
    WearableEndpoints,
    WearableOAuth,
    base64_url_encode,
    is_metric,
    iso_utc,
    object_list,
    utc_timestamp,
)
from molecule_api.secrets import SecretDefinition
from molecule_api.wearable import (
    DailyActivity,
    HeartRateSummary,
    SleepSession,
    SleepStage,
    SleepStageSegment,
    SleepStageSummary,
    UserConnection,
    WearableDateRange,
    WeightEntry,
)

_SLEEP_STAGE: dict[str, SleepStage] = {
    "1": "deep",
    "2": "light",
    "3": "rem",
    "4": "awake",
}


def from_oura_activity(date: str, raw: Mapping[str, Any] | None) -> DailyActivity:
    data = raw or {}
    seconds = sum(
        data.get(key) or 0
        for key in ("low_activity_time", "medium_activity_time", "high_activity_time")
    )
    return {
        "date": data.get("day") or date,
        "steps": data.get("steps") or 0,
        "distanceMeters": data.get("equivalent_walking_distance") or 0,
        "caloriesOut": data.get("total_calories") or 0,
        "activeMinutes": floor(seconds / 60 + 0.5),
    }


def map_sleep_phase_digit(digit: str) -> SleepStage:
    return _SLEEP_STAGE.get(digit, "unknown")


def decode_oura_hypnogram(
    hypnogram: str | None, bedtime_start: str
) -> list[SleepStageSegment] | None:
    if not hypnogram:
        return None
    try:
        current = utc_timestamp(bedtime_start)
    except ValueError:
        return None
    segments: list[SleepStageSegment] = []
    for stage, items in groupby(hypnogram, key=map_sleep_phase_digit):
        seconds = sum(300 for _ in items)
        end = current + timedelta(seconds=seconds)
        segments.append(
            {
                "stage": stage,
                "start": iso_utc(current),
                "end": iso_utc(end),
                "durationSeconds": seconds,
            }
        )
        current = end
    return segments


def from_oura_sleep(date: str, raw: Mapping[str, Any]) -> list[SleepSession]:
    sessions = []
    for entry in object_list(raw.get("data")):
        asleep = entry.get("total_sleep_duration") or 0
        in_bed = entry.get("time_in_bed")
        result: SleepSession = {
            "id": str(entry["id"]),
            "date": entry.get("day") or date,
            "start": entry["bedtime_start"],
            "end": entry["bedtime_end"],
            "timeInBedMinutes": floor(
                (in_bed if in_bed is not None else asleep) / 60 + 0.5
            ),
            "timeAsleepMinutes": floor(asleep / 60 + 0.5),
            "isMainSleep": entry.get("type") == "long_sleep",
        }
        if entry.get("efficiency") is not None:
            result["efficiency"] = entry["efficiency"]
        stages = {
            field: floor(entry[key] / 60 + 0.5)
            for field, key in (
                ("awakeMinutes", "awake_time"),
                ("lightMinutes", "light_sleep_duration"),
                ("deepMinutes", "deep_sleep_duration"),
                ("remMinutes", "rem_sleep_duration"),
            )
            if type(entry.get(key)) in (int, float)
        }
        if stages:
            result["stageSummary"] = cast(SleepStageSummary, stages)
        if (
            segments := decode_oura_hypnogram(
                entry.get("sleep_phase_5_min"), result["start"]
            )
        ) is not None:
            result["segments"] = segments
        sessions.append(result)
    return sorted(sessions, key=lambda session: utc_timestamp(session["start"]))


def from_oura_heart_rate(date: str, raw: Mapping[str, Any]) -> HeartRateSummary:
    result: HeartRateSummary = {"date": date}
    samples = [
        bpm
        for item in object_list(raw.get("data"))
        if is_metric(bpm := item.get("bpm")) and bpm > 0
    ]
    if samples:
        result["restingHeartRate"] = min(samples)
    return result


class OuraWearable(WearableOAuth):
    provider_name = "oura"
    _display_name = "Oura"
    _default = WearableEndpoints(
        "https://api.ouraring.com/v2",
        "https://cloud.ouraring.com/oauth/authorize",
        "https://api.ouraring.com/oauth/token",
        "https://api.ouraring.com/oauth/revoke",
    )
    _scopes = ("daily", "heartrate", "personal", "session")
    _revoke_field = "access_token"
    _resource_headers: ClassVar[Mapping[str, str]] = {"Accept-Language": "*"}
    secret_definitions: ClassVar[tuple[SecretDefinition, ...]] = (
        SecretDefinition("OAUTH_OURA_CLIENT_ID", "Oura OAuth application ID."),
        SecretDefinition("OAUTH_OURA_CLIENT_SECRET", "Oura OAuth client secret."),
    )

    def start_authorize(self) -> AuthorizeStart:
        state = base64_url_encode(self._random(16))
        return {"url": self._authorize(state), "state": state}

    async def connect(self, user_id: str, code: str) -> UserConnection:
        return await self._connect(user_id, code)

    async def get_daily_activity(self, user_id: str, date: str) -> DailyActivity:
        payload = await self._read_data(
            user_id,
            "usercollection/daily_activity",
            {"start_date": date, "end_date": date},
        )
        records = object_list(payload.get("data"))
        return from_oura_activity(
            date,
            next(
                (record for record in records if record.get("day") == date),
                records[0] if records else None,
            ),
        )

    async def get_daily_sleep(self, user_id: str, date: str) -> list[SleepSession]:
        data = await self._read_data(
            user_id, "usercollection/sleep", {"start_date": date, "end_date": date}
        )
        return from_oura_sleep(date, data)

    async def get_daily_heart_rate(self, user_id: str, date: str) -> HeartRateSummary:
        data = await self._read_data(
            user_id,
            "usercollection/heartrate",
            {
                "start_datetime": f"{date}T00:00:00+00:00",
                "end_datetime": f"{date}T23:59:59+00:00",
            },
        )
        return from_oura_heart_rate(date, data)

    async def get_weight(
        self, user_id: str, date_range: WearableDateRange
    ) -> list[WeightEntry]:
        return []
