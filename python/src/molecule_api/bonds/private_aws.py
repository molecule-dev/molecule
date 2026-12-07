"""Keep signed requests and responses out of AWS SDK diagnostics."""

import logging
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar

_private_request = ContextVar("molecule_private_aws_request", default=False)
_SDK_LOGGERS = (
    "boto3.resources.action",
    "botocore.auth",
    "botocore.client",
    "botocore.credentials",
    "botocore.endpoint",
    "botocore.hooks",
    "botocore.httpsession",
    "botocore.parsers",
    "botocore.regions",
    "botocore.retries.standard",
    "botocore.utils",
    "urllib3.connectionpool",
)


def _outside_private_request(record: logging.LogRecord) -> bool:
    return not _private_request.get()


@contextmanager
def private_aws_request() -> Iterator[None]:
    for name in _SDK_LOGGERS:
        logging.getLogger(name).addFilter(_outside_private_request)
    context = _private_request.set(True)
    try:
        yield
    finally:
        _private_request.reset(context)
