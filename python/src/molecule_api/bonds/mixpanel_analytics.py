"""Send Mixpanel events, people profiles, and group profiles over HTTP."""

import base64
import logging
import os
from collections.abc import Mapping
from datetime import UTC, datetime
from functools import lru_cache
from math import floor
from typing import TYPE_CHECKING, Literal, cast
from urllib.parse import urlencode

import httpx

from molecule_api.analytics import AnalyticsEvent, AnalyticsPage, AnalyticsUser
from molecule_api.bond import BondRegistry
from molecule_api.bonds.private_endpoint import PrivateEndpoint, encode_payload
from molecule_api.bonds.structured_logging import safe_value
from molecule_api.secrets import SecretDefinition, Secrets

if TYPE_CHECKING:
    from mixpanel import Mixpanel

_logger = logging.getLogger(__name__)


@lru_cache(maxsize=1)
def get_client() -> "Mixpanel":
    """Lazily open the raw Mixpanel SDK for advanced operations."""
    token = os.getenv("MIXPANEL_TOKEN")
    if not token:
        secrets = Secrets(BondRegistry())
        secrets.register_secrets(MixpanelAnalytics.secret_definitions)
        raise secrets.config_not_configured_error("MIXPANEL_TOKEN", "analytics")
    from mixpanel import Mixpanel

    return Mixpanel(token)


def _identity(event: AnalyticsEvent | AnalyticsPage) -> str | None:
    user_id = event.get("userId")
    return user_id if user_id is not None else event.get("anonymousId")


class MixpanelAnalytics:
    secret_definitions = (
        SecretDefinition(
            "MIXPANEL_TOKEN",
            "Mixpanel project token — Copy the Project Token from Mixpanel → Project Settings → Access Keys.",
            help_url="https://mixpanel.com/settings/project",
        ),
        SecretDefinition(
            "MIXPANEL_GROUP_TYPE",
            "Mixpanel group key.",
            required=False,
            default="company",
        ),
    )

    def __init__(
        self,
        token: str | None = None,
        *,
        host: str = "api.mixpanel.com",
        protocol: Literal["http", "https"] = "https",
        group_type: str | None = None,
        debug: bool = False,
        timeout: float = 10,
    ) -> None:
        self._token = os.environ.get("MIXPANEL_TOKEN", "") if token is None else token
        self._origin = f"{protocol}://{host.rstrip('/')}"
        self._group_type = (
            os.environ.get("MIXPANEL_GROUP_TYPE", "company")
            if group_type is None
            else group_type
        )
        self._debug = debug
        self._http = PrivateEndpoint(timeout)
        if not self._token:
            _logger.warning("Mixpanel analytics is disabled. Configure MIXPANEL_TOKEN.")

    async def _send(self, path: str, data: Mapping[str, object]) -> None:
        if not self._token:
            return
        try:
            encoded = base64.b64encode(encode_payload(data)).decode("ascii")
            query = urlencode({"ip": 0, "verbose": 0, "data": encoded})
            reply = await self._http.get(f"{self._origin}{path}?{query}")
        except (
            httpx.HTTPError,
            httpx.InvalidURL,
            ValueError,
            TypeError,
            TimeoutError,
        ) as error:
            raise RuntimeError(
                f"Mixpanel request failed ({type(error).__name__})."
            ) from None
        if not reply.is_success or reply.text.strip() != "1":
            raise RuntimeError(f"Mixpanel Server Error (HTTP {reply.status_code}).")
        if self._debug:
            _logger.debug("Mixpanel acknowledged a %s request.", path)

    async def _track(self, name: str, properties: Mapping[str, object]) -> None:
        if not self._token:
            return
        when = properties.get("time")
        if isinstance(when, datetime):
            instant = when if when.tzinfo else when.replace(tzinfo=UTC)
            properties = {**properties, "time": floor(instant.timestamp() * 1000)}
        elif when and type(when) not in (int, float):
            raise ValueError(
                "`time` property must be a Date or Unix timestamp and is only required for `import` endpoint"
            )
        content = cast(dict[str, object], safe_value(properties))
        content["token"] = self._token
        await self._send("/track", {"event": name, "properties": content})

    async def _set_profile(
        self, path: str, identifier: Mapping[str, str], traits: Mapping[str, object]
    ) -> None:
        properties = cast(dict[str, object], safe_value(traits))
        data: dict[str, object] = {
            "$token": self._token,
            **identifier,
            "$set": properties,
        }
        if "ip" in properties:
            data["$ip"] = properties.pop("ip")
        if properties.get("$ignore_time"):
            data["$ignore_time"] = properties.pop("$ignore_time")
        await self._send(path, data)

    async def identify(self, user: AnalyticsUser) -> None:
        fields = {
            key: value
            for key, value in (
                ("$email", user.get("email")),
                ("$name", user.get("name")),
            )
            if value is not None
        }
        await self._set_profile(
            "/engage",
            {"$distinct_id": user["userId"]},
            {**fields, **user.get("traits", {})},
        )

    async def track(self, event: AnalyticsEvent) -> None:
        identity = _identity(event)
        properties: dict[str, object] = (
            {"distinct_id": identity} if identity is not None else {}
        )
        if at := event.get("timestamp"):
            properties["time"] = floor(
                (at if at.tzinfo else at.replace(tzinfo=UTC)).timestamp()
            )
        await self._track(event["name"], {**properties, **event.get("properties", {})})

    async def page(self, page: AnalyticsPage) -> None:
        identity = _identity(page)
        properties: dict[str, object] = (
            {"distinct_id": identity} if identity is not None else {}
        )
        standard = {
            "page_name": page.get("name"),
            "page_category": page.get("category"),
            "page_url": page.get("url"),
            "page_path": page.get("path"),
            "page_referrer": page.get("referrer"),
        }
        properties.update(
            {key: value for key, value in standard.items() if value is not None}
        )
        await self._track("Page View", {**properties, **page.get("properties", {})})

    async def group(
        self, group_id: str, traits: Mapping[str, object] | None = None
    ) -> None:
        await self._set_profile(
            "/groups",
            {"$group_key": self._group_type, "$group_id": group_id},
            traits or {},
        )

    async def flush(self) -> None:
        """Mixpanel receives each operation before its caller resumes."""

    async def close(self) -> None:
        await self._http.close()
