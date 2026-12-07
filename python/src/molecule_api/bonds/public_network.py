"""Resolve and dial only public unicast addresses while preserving the origin."""

import httpcore

from molecule_api.public_ip import resolve_public_addresses


class PublicAddressError(ValueError):
    """The destination has no verified public address."""


class PublicNetwork(httpcore.AnyIOBackend):
    address_error = "Destination did not resolve to a public address."

    async def connect_tcp(
        self, host, port, timeout=None, local_address=None, socket_options=None
    ):
        addresses = await resolve_public_addresses(host, port)
        if not addresses:
            raise PublicAddressError(self.address_error)
        for address in addresses:
            try:
                # Dial the checked address. The pool still uses the original origin for TLS and Host.
                return await super().connect_tcp(
                    address["address"], port, timeout, local_address, socket_options
                )
            except (httpcore.ConnectError, httpcore.ConnectTimeout):
                continue
        raise httpcore.ConnectError("No checked address accepted the connection.")
