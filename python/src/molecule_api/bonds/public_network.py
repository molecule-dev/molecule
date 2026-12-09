"""Resolve and dial only public unicast addresses while preserving the origin."""

from collections.abc import Awaitable, Callable

import httpcore

from molecule_api.public_ip import PublicAddress, is_dialable, resolve_public_addresses

type PublicAddressResolver = Callable[[str], Awaitable[PublicAddress | None]]


class PublicAddressError(ValueError):
    """The destination has no verified public address."""


class PublicNetwork(httpcore.AnyIOBackend):
    address_error = "Destination did not resolve to a public address."

    def __init__(self, resolve: PublicAddressResolver | None = None) -> None:
        self._resolve = resolve

    async def connect_tcp(
        self, host, port, timeout=None, local_address=None, socket_options=None
    ):
        if self._resolve is None:
            addresses = await resolve_public_addresses(host, port)
        else:
            try:
                address = await self._resolve(host)
                addresses = (
                    [address]
                    if address and address["family"] in (4, 6) and is_dialable([address])
                    else []
                )
            except Exception:  # noqa: BLE001 - an unavailable resolver cannot authorize a dial.
                addresses = []
        if not addresses:
            raise PublicAddressError(self.address_error)
        last_error = None
        for address in addresses:
            try:
                # Dial the checked address. The pool still uses the original origin for TLS and Host.
                return await super().connect_tcp(
                    address["address"], port, timeout, local_address, socket_options
                )
            except (httpcore.ConnectError, httpcore.ConnectTimeout) as error:
                last_error = error
        raise httpcore.ConnectError(
            "No checked address accepted the connection."
        ) from last_error
