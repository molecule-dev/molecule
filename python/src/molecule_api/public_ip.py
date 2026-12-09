"""Public address checks shared by outbound site probes and delivery bonds."""

import asyncio
import ipaddress
import socket
from collections.abc import Sequence
from typing import Literal, TypedDict

_GLOBAL_UNICAST = ipaddress.IPv6Network("2000::/3")
_PROTOCOL_ASSIGNMENTS = ipaddress.IPv6Network("2001::/30")
_IPV4_PROTOCOL_ASSIGNMENTS = ipaddress.IPv4Network("192.0.0.0/24")


class PublicAddress(TypedDict):
    address: str
    family: Literal[4, 6]


def is_public_ipv4(value: str) -> bool:
    try:
        address = ipaddress.IPv4Address(value)
    except ValueError:
        return False
    return (
        address.is_global
        and not address.is_multicast
        and not address.is_reserved
        and address not in _IPV4_PROTOCOL_ASSIGNMENTS
    )


def is_public_ipv6(value: str) -> bool:
    try:
        address = ipaddress.IPv6Address(value)
    except ValueError:
        return False
    if address.scope_id:
        return False
    if address.ipv4_mapped is not None:
        return is_public_ipv4(str(address.ipv4_mapped))
    return (
        address in _GLOBAL_UNICAST
        and address not in _PROTOCOL_ASSIGNMENTS
        and not address.sixtofour
        and address.is_global
        and not address.is_reserved
    )


def ipv6_to_bytes(value: str) -> bytes | None:
    if "%" in value:
        return None
    try:
        return ipaddress.IPv6Address(value).packed
    except ValueError:
        return None


def is_dialable(addresses: Sequence[PublicAddress]) -> bool:
    return all(
        is_public_ipv6(record["address"])
        if record["family"] == 6
        else is_public_ipv4(record["address"])
        for record in addresses
    )


async def resolve_public_addresses(hostname: str, port: int = 0) -> list[PublicAddress]:
    try:
        records = await asyncio.get_running_loop().getaddrinfo(
            hostname, port, type=socket.SOCK_STREAM
        )
    except OSError:
        return []
    unique = dict.fromkeys((family, info[0]) for family, _, _, _, info in records)
    addresses: list[PublicAddress] = []
    for family, address in unique:
        if family not in (socket.AF_INET, socket.AF_INET6) or not isinstance(
            address, str
        ):
            return []
        addresses.append(
            {"address": address, "family": 6 if family == socket.AF_INET6 else 4}
        )
    return addresses if is_dialable(addresses) else []


async def resolve_public_address(hostname: str) -> PublicAddress | None:
    addresses = await resolve_public_addresses(hostname)
    return addresses[0] if addresses else None
