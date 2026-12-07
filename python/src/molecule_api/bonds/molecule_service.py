"""Shared URL and error handling for Molecule hosted service bonds."""

import os
from collections.abc import Iterable, Mapping
from ipaddress import ip_address, ip_network
from urllib.parse import urlsplit

from molecule_api.bonds.json_http import JsonHttpClient, VendorError
from molecule_api.secrets import SecretDefinition

DEFAULT_SERVICES_URL = "https://api.molecule.dev/api/v1/services"
MOLECULE_API_KEY_DEFINITION = SecretDefinition(
    "MOLECULE_API_KEY",
    "molecule.dev project API key — Create one for your project with `mlcl apikey create --project <id> --name <name>` (keys start with mk_).",
    help_url="https://www.molecule.dev",
    example="mk_...",
)
SERVICE_ERROR_KEYS = frozenset(
    {
        "hostedServices.error.invalidInput",
        "hostedServices.error.inputTooLarge",
        "hostedServices.error.tokenInvalid",
        "broker.error.budgetExceeded",
        "broker.error.rateLimited",
        "broker.error.disabled",
        "broker.error.scopeInsufficient",
    }
)
_PRIVATE_NETWORKS = tuple(
    ip_network(value) for value in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")
)


class MoleculeServiceError(Exception):
    """Report a project service refusal without including credentials."""

    def __init__(
        self,
        message: str,
        status: int,
        error_key: str | None = None,
        *,
        retry_after_seconds: int | None = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.error_key = error_key
        self.retry_after_seconds = retry_after_seconds


def _private_http(host: str) -> bool:
    if host == "localhost" or host.endswith(".docker.internal"):
        return True
    try:
        address = ip_address(host)
    except ValueError:
        return False
    return address.is_loopback or any(
        address in network for network in _PRIVATE_NETWORKS
    )


def validate_services_url(url: str) -> str:
    try:
        parsed = urlsplit(url)
    except ValueError:
        raise ValueError(
            "MOLECULE_SERVICES_URL must be an absolute HTTPS URL."
        ) from None
    if parsed.hostname and (
        parsed.scheme == "https"
        or (parsed.scheme == "http" and _private_http(parsed.hostname))
    ):
        return url
    raise ValueError("MOLECULE_SERVICES_URL requires HTTPS or a private HTTP endpoint.")


class HostedMoleculeClient:
    """Send authenticated JSON to a configured Molecule service."""

    def __init__(
        self,
        service: str,
        *,
        api_key: str | None,
        services_url: str | None,
        timeout_ms: float,
        hints: Mapping[int, str],
        error_keys: Iterable[str] = (),
        max_bytes: int = 8_388_608,
    ) -> None:
        self._service = service
        self._api_key = (
            api_key if api_key is not None else os.getenv("MOLECULE_API_KEY")
        )
        endpoint = (
            services_url
            if services_url is not None
            else os.getenv("MOLECULE_SERVICES_URL", DEFAULT_SERVICES_URL)
        )
        self._hints = hints
        self._http = JsonHttpClient(
            validate_services_url(endpoint),
            timeout=timeout_ms / 1000,
            max_bytes=max_bytes,
            known_error_codes=SERVICE_ERROR_KEYS.union(error_keys),
            error_code_fields=("errorKey", "code"),
        )

    async def post(
        self, operation: str, payload: Mapping[str, object]
    ) -> Mapping[str, object]:
        if not self._api_key:
            raise MoleculeServiceError(
                f"Set MOLECULE_API_KEY to use hosted {self._service}.",
                401,
                "hostedServices.error.tokenInvalid",
            )
        try:
            _, response = await self._http.post(
                f"{self._service}/{operation}",
                payload,
                {"Authorization": f"Bearer {self._api_key}"},
            )
        except VendorError as error:
            status = error.status or 502
            message = self._hints.get(
                status, f"The hosted {self._service} service returned HTTP {status}."
            )
            raise MoleculeServiceError(
                message,
                status,
                error.vendor_code,
                retry_after_seconds=error.retry_after_seconds,
            ) from None
        except (TypeError, ValueError, RecursionError):
            raise MoleculeServiceError(
                f"The hosted {self._service} request could not be sent.",
                502,
                "hostedServices.error.upstreamFailed",
            ) from None
        if not isinstance(response, Mapping):
            raise MoleculeServiceError(
                f"The hosted {self._service} response must be an object.",
                502,
                "hostedServices.error.upstreamFailed",
            )
        return response
