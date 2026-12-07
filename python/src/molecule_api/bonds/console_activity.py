"""Console activity sink that keeps captured contents out of logs."""

import logging

from molecule_api.activity import ActivityEvent
from molecule_api.logger import Logs

logger = logging.getLogger(__name__)


class ConsoleActivity:
    def __init__(self, logs: Logs | None = None) -> None:
        self._logs = logs
        self._explicit_logger = logs is not None

    def set_default_logger(self, logger: Logs) -> None:
        if not self._explicit_logger:
            self._logs = logger

    async def record(self, event: ActivityEvent) -> None:
        """Report event type and outcome without contents or delivery addresses."""
        message = f"[activity] {event['type']} {event['status']}"
        if self._logs is not None:
            try:
                self._logs.info(
                    message,
                    {
                        "id": event["id"],
                        "type": event["type"],
                        "status": event["status"],
                        "timestamp": event["timestamp"],
                    },
                )
                return
            except Exception as error:  # noqa: BLE001 - activity logging is best effort
                logger.warning("Activity logger failed (%s).", type(error).__name__)
        logger.info("%s", message)
