"""Resolve and check each address before a remote database connection."""

import asyncio
import ipaddress
import socket

from molecule_api.database_remote import RemoteDbError


async def approved_address(host: str, port: int, allow_private_networks: bool) -> str:
    try:
        loop = asyncio.get_running_loop()
        records = await asyncio.wait_for(
            loop.getaddrinfo(host, port, type=socket.SOCK_STREAM), timeout=5
        )
        endpoints = [ipaddress.ip_address(record[4][0]) for record in records]
    except (OSError, TimeoutError, UnicodeError, ValueError):
        raise RemoteDbError(
            "connection-failed", "The database server name could not be resolved."
        ) from None
    addresses = [
        address.ipv4_mapped or address
        if isinstance(address, ipaddress.IPv6Address)
        else address
        for address in endpoints
    ]
    if not addresses or any(
        address.is_unspecified
        or address.is_multicast
        or (not allow_private_networks and not address.is_global)
        for address in addresses
    ):
        raise RemoteDbError(
            "refused-target",
            "The database server resolved to an address outside the allowed networks.",
        )
    return str(addresses[0])
