"""Per-event notification channel preferences for an authenticated user."""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Request, Response
from pydantic import RootModel, StrictBool, StringConstraints

from molecule_api.database import DataStore, json_object
from molecule_api.http import json_response, parse_resource_input, resource_operation
from molecule_api.notification_center import DeliveryChannel
from molecule_api.session import Sessions

_TABLE = "notifications_preferences"
_CHANNELS = ("email", "push", "sms", "inApp")
type EventPreferences = dict[str, dict[DeliveryChannel, bool]]
type EventPatch = dict[
    Annotated[str, StringConstraints(min_length=1)], dict[DeliveryChannel, StrictBool]
]


class PreferencesPatch(RootModel[EventPatch]):
    pass


class NotificationPreferences:
    def __init__(self, store: DataStore) -> None:
        self.store = store

    async def get_preferences(self, user_id: str) -> EventPreferences:
        row = await self.store.find_one(_TABLE, userId=user_id)
        return json_object(row["preferences"]) if row else {}

    async def update_preferences(
        self, user_id: str, patch: EventPatch
    ) -> EventPreferences:
        async with self.store.transaction():
            await self.store.lock_key(f"{_TABLE}:{user_id}")
            row = await self.store.find_one(_TABLE, userId=user_id)
            merged = json_object(row["preferences"]).copy() if row else {}
            for event, channels in patch.items():
                existing = merged.get(event)
                base = (
                    dict.fromkeys(_CHANNELS, True)
                    if existing is None
                    else json_object(existing)
                )
                merged[event] = {**base, **channels}
            if row:
                await self.store.update(_TABLE, {"preferences": merged}, userId=user_id)
            else:
                await self.store.create(
                    _TABLE, {"userId": user_id, "preferences": merged}
                )
            return merged

    async def is_enabled(
        self, user_id: str, event: str, channel: DeliveryChannel
    ) -> bool:
        return (
            json_object((await self.get_preferences(user_id)).get(event)).get(channel)
            is not False
        )


class NotificationPreferenceRoutes:
    def __init__(
        self, preferences: NotificationPreferences, sessions: Sessions
    ) -> None:
        self.preferences = preferences
        self.sessions = sessions

    def router(self) -> APIRouter:
        router = APIRouter()
        router.add_api_route("/me/notification-preferences", self.get, methods=["GET"])
        router.add_api_route(
            "/me/notification-preferences", self.update, methods=["PUT"]
        )
        return router

    async def get(self, request: Request) -> Response:
        user = (await self.sessions.authenticate(request)).user_id
        with resource_operation(
            "notificationsPreferences.error.loadFailed",
            "Failed to load notification preferences",
        ):
            preferences = await self.preferences.get_preferences(user)
        return json_response({"preferences": preferences})

    async def update(self, request: Request) -> Response:
        user = (await self.sessions.authenticate(request)).user_id
        body = await parse_resource_input(
            request,
            PreferencesPatch,
            validation_key="notificationsPreferences.error.validationFailed",
            message="Invalid notification preferences payload",
        )
        with resource_operation(
            "notificationsPreferences.error.updateFailed",
            "Failed to update notification preferences",
        ):
            preferences = await self.preferences.update_preferences(user, body.root)
        return json_response({"preferences": preferences})
