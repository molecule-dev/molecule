"""Select capture or tee behavior for an application's outbound providers."""

import os
from dataclasses import dataclass, field
from typing import Literal

from molecule_api.activity import Activity, ActivityAware
from molecule_api.bond import BondRegistry
from molecule_api.bonds.capture_channel import ChannelCapture
from molecule_api.bonds.capture_sms import SMSCapture
from molecule_api.bonds.capture_webhook import WebhookCapture
from molecule_api.bonds.email_capture import EmailCapture
from molecule_api.bonds.http_activity import HttpActivity
from molecule_api.bonds.push_capture import PushCapture
from molecule_api.channel import ChannelProvider
from molecule_api.emails import EmailTransport
from molecule_api.push_notifications import PushNotificationProvider
from molecule_api.sms import SMSProvider
from molecule_api.webhook import WebhookProvider

type ActivityMode = Literal["capture", "tee"]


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

    if isinstance(email := bonds.get("email"), EmailTransport) and not isinstance(
        email, EmailCapture
    ):
        bonds.bond("email", EmailCapture(email if tee else None, activity=activity))
    if isinstance(sms := bonds.get("sms"), SMSProvider) and not isinstance(
        sms, SMSCapture
    ):
        bonds.bond("sms", SMSCapture(sms if tee else None, activity=activity))
    if isinstance(webhooks := bonds.get("webhook"), WebhookProvider) and not isinstance(
        webhooks, WebhookCapture
    ):
        bonds.bond(
            "webhook", WebhookCapture(webhooks if tee else None, activity=activity)
        )
    if isinstance(
        push := bonds.get("push-notifications"), PushNotificationProvider
    ) and not isinstance(push, PushCapture):
        bonds.bond(
            "push-notifications", PushCapture(push if tee else None, activity=activity)
        )

    providers: dict[str | None, object | None] = {None: bonds.get("channel")}
    providers.update(bonds.get_all("channel"))
    wrapped: dict[int, ChannelCapture] = {}
    for name, provider in providers.items():
        if not isinstance(provider, ChannelProvider) or isinstance(
            provider, ChannelCapture
        ):
            continue
        capture = wrapped.get(id(provider))
        if capture is None:
            capture = ChannelCapture(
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
