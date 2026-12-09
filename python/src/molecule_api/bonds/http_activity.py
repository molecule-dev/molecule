"""Forward activity to an explicitly configured HTTP ingest endpoint."""

import logging
import os
from urllib.parse import parse_qsl, urlsplit

from molecule_api.activity import ActivityEvent
from molecule_api.bonds.json_http import JsonHttpClient, VendorError

logger = logging.getLogger(__name__)


class HttpActivity:
    def __init__(
        self,
        *,
        url: str | None = None,
        token: str | None = None,
        app_id: str | None = None,
        timeout: float = 10,
    ) -> None:
        self._url = url
        self._token = token
        self._app_id = app_id
        self._timeout = timeout

    async def record(self, event: ActivityEvent) -> None:
        """Send an event when configured and mask transport failure details."""
        url = os.getenv("MOLECULE_ACTIVITY_URL") if self._url is None else self._url
        if not url:
            return
        token = (
            os.getenv("MOLECULE_VAULT_TOKEN") if self._token is None else self._token
        )
        app_id = os.getenv("MOLECULE_APP_ID") if self._app_id is None else self._app_id
        headers = {}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        if app_id:
            headers["X-Molecule-App-Id"] = app_id
        try:
            target = urlsplit(url)
            client = JsonHttpClient(
                f"{target.scheme}://{target.netloc}", timeout=self._timeout
            )
            await client.post(
                target.path,
                event,
                headers,
                query=dict(parse_qsl(target.query, keep_blank_values=True)),
                read_response=False,
            )
        except VendorError as error:
            logger.warning(
                "Activity HTTP delivery failed (%s).", error.status or error.code
            )
        except (ValueError, TypeError):
            logger.warning("Activity HTTP delivery failed.")
