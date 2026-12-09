"""Select capture or tee behavior for an application's outbound providers."""

import logging
import os
from dataclasses import dataclass, field
from importlib import import_module
from typing import Literal

from molecule_api.activity import Activity, ActivityAware
from molecule_api.bond import BondRegistry
from molecule_api.bonds.http_activity import HttpActivity
from molecule_api.channel import ChannelProvider
from molecule_api.emails import EmailTransport
from molecule_api.push_notifications import PushNotificationProvider
from molecule_api.sms import SMSProvider
from molecule_api.webhook import WebhookProvider

type ActivityMode = Literal["capture", "tee"]
_LOG = logging.getLogger(__name__)
_CAPTURE_BONDS = (
    ("email", EmailTransport, "email_capture", "EmailCapture"),
    ("sms", SMSProvider, "capture_sms", "SMSCapture"),
    ("push-notifications", PushNotificationProvider, "push_capture", "PushCapture"),
    ("webhook", WebhookProvider, "capture_webhook", "WebhookCapture"),
)


@dataclass(frozen=True)
class ActivityCapture:
    mode: ActivityMode | None = None
    url: str | None = field(default=None, repr=False)

    def setup(self, bonds: BondRegistry) -> None:
        setup_activity_capture(bonds, url=self.url, mode=self.mode)


def setup_activity_capture(
    bonds: BondRegistry,
    *,
    url: str | None = None,
    mode: ActivityMode | None = None,
) -> None:
    """Configure the ingest sink and wrap only providers the application selected."""
    endpoint = os.getenv("MOLECULE_ACTIVITY_URL") if url is None else url
    if not endpoint:
        return
    tee = (os.getenv("MOLECULE_ACTIVITY_MODE") if mode is None else mode) == "tee"
    activity = Activity(bonds)
    activity.set_sink(HttpActivity(url=url))

    for role, protocol, module, name in _CAPTURE_BONDS:
        provider = bonds.get(role)
        if isinstance(provider, protocol):
            capture_type = _capture_type(role, module, name)
            if capture_type is not None and not isinstance(provider, capture_type):
                bonds.bond(
                    role, capture_type(provider if tee else None, activity=activity)
                )

    providers: dict[str | None, object | None] = {None: bonds.get("channel")}
    providers.update(bonds.get_all("channel"))
    wrapped: dict[int, ChannelProvider] = {}
    channel_capture = None
    for name, provider in providers.items():
        if not isinstance(provider, ChannelProvider):
            continue
        if channel_capture is None:
            channel_capture = _capture_type(
                "channel", "capture_channel", "ChannelCapture"
            )
            if channel_capture is None:
                break
        if isinstance(provider, channel_capture):
            continue
        capture = wrapped.get(id(provider))
        if capture is None:
            capture = channel_capture(
                provider if tee else None, activity=activity, name=provider.name
            )
            wrapped[id(provider)] = capture
        if name is None:
            bonds.bond("channel", capture)
        else:
            bonds.bond("channel", name, capture)

    # Manually selected capture instances use the new sink even when setup is called directly.
    for role in ("email", "sms", "webhook", "push-notifications", "channel"):
        provider = bonds.get(role)
        if isinstance(provider, ActivityAware):
            provider.set_default_activity(activity)
    for provider in bonds.get_all("channel").values():
        if isinstance(provider, ActivityAware):
            provider.set_default_activity(activity)


def _capture_type(role: str, module: str, name: str) -> type | None:
    try:
        capture = getattr(import_module(f"molecule_api.bonds.{module}"), name)
        if isinstance(capture, type):
            return capture
    except (ImportError, AttributeError):
        pass
    _LOG.warning(
        "Activity capture provider unavailable for %s. Delivery remains enabled.", role
    )
    return None
