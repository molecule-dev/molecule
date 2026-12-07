"""Rate-limit resource routes by their scoped actor or caller address."""

import logging
from math import ceil

from fastapi import Request

from molecule_api.http import ApiError
from molecule_api.rate_limit import RateLimitProvider

logger = logging.getLogger(__name__)


async def resource_rate_limit(
    provider: RateLimitProvider | None,
    scope: str,
    request: Request,
    actor: str | None,
    *,
    no_store: bool = False,
) -> dict[str, str]:
    """Consume a scoped budget and construct its normalized response headers."""
    headers = {"Cache-Control": "no-store"} if no_store else {}
    if provider is None:
        return headers
    address = request.client.host if request.client else "unknown"
    caller = f"actor:{actor}" if actor else f"ip:{address}"
    try:
        result = await provider.consume(f"resource:{scope}:{caller}")
    except Exception as error:  # noqa: BLE001 - a provider outage follows the upstream fail-open policy
        logger.warning(
            "Resource rate limit could not be checked (%s)", type(error).__name__
        )
        return headers
    headers.update(
        {
            "RateLimit-Limit": str(result.total),
            "RateLimit-Remaining": str(result.remaining),
            "RateLimit-Reset": str(ceil(result.reset_at.timestamp())),
        }
    )
    if not result.allowed:
        raise ApiError(
            429,
            "rateLimit.error.tooManyRequests",
            "Too many requests. Please try again later.",
            headers={**headers, "Retry-After": str(result.retry_after or 1)},
        )
    return headers
