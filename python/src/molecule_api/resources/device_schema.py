"""Device record and subscription schemas for Web Push, FCM, and APN."""

from typing import Annotated, Literal
from uuid import UUID

from pydantic import BaseModel, Field, StrictBool, StrictStr

from molecule_api.resource import BaseProps, Resource


class PushSubscriptionKeys(BaseModel):
    p256dh: StrictStr
    auth: StrictStr


class WebPushSubscription(BaseModel):
    endpoint: StrictStr | None = None
    keys: PushSubscriptionKeys | None = None


class FCMPushSubscription(BaseModel):
    registrationId: StrictStr
    registrationType: Literal["FCM"]


class APNPushSubscription(BaseModel):
    registrationId: StrictStr


type PushSubscription = Annotated[
    FCMPushSubscription | APNPushSubscription | WebPushSubscription,
    Field(union_mode="left_to_right"),
]


class DevicePushFields(BaseModel):
    pushPlatform: Literal["fcm", "apn"] | None = None
    pushSubscription: PushSubscription | None = None


class DeviceUpdate(DevicePushFields):
    name: StrictStr | None = Field(default=None, max_length=255)
    hasPushSubscription: StrictBool | None = None


class DeviceCreate(DeviceUpdate):
    userId: StrictStr


class DeviceProps(DeviceCreate, BaseProps):
    pass


class DevicePushProps(DevicePushFields):
    id: UUID


DEVICE_RESOURCE = Resource("Device", "devices", DeviceProps)
