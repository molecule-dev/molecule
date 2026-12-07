"""Explicit project-to-database declarations for generated applications."""

import json
import os
from collections.abc import Awaitable, Callable, Sequence

type DatabaseEntries = Callable[[str], Sequence[str] | Awaitable[Sequence[str]]]


def database_entries_from_environment(kind: str) -> Callable[[str], list[str]]:
    name = f"MOLECULE_ARCHIVE_{kind.upper()}_DATABASES"

    def entries(project_id: str) -> list[str]:
        try:
            raw = json.loads(os.environ[name])
        except (KeyError, ValueError, RecursionError):
            raise ValueError(
                f"Set {name} to a JSON object mapping project IDs to database lists."
            ) from None
        values = raw.get(project_id) if isinstance(raw, dict) else None
        if not isinstance(values, list) or any(
            not isinstance(value, str) or not value for value in values
        ):
            raise ValueError(
                f"{name} requires an explicit database list for this project."
            )
        return values

    return entries
