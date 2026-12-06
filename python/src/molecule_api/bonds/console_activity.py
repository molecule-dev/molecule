"""Console activity sink that keeps captured contents out of logs."""

import logging

from molecule_api.activity import ActivityEvent

logger = logging.getLogger(__name__)


class ConsoleActivity:
    async def record(self, event: ActivityEvent) -> None:
        """Report event type and outcome without contents or delivery addresses."""
        logger.info("[activity] %s %s", event["type"], event["status"])
