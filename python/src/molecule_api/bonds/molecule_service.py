"""Shared URL and error handling for Molecule hosted service bonds."""

from ipaddress import ip_address, ip_network
from urllib.parse import urlsplit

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
