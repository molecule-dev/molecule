"""MotherDuck's hosted database using the same native DuckDB connection contract."""

import os
from collections.abc import Mapping

from molecule_api.bond import BondRegistry
from molecule_api.bonds.duckdb import DuckDbPool
from molecule_api.bonds.sql_pool import FailureSink
from molecule_api.secrets import SecretDefinition, Secrets


class MotherDuckPool(DuckDbPool):
    provider = "motherduck"
    secret_definitions = (
        SecretDefinition(
            "MOTHERDUCK_TOKEN",
            "Create a MotherDuck token in Settings → + Create token.",
            help_url="https://motherduck.com/docs/key-tasks/authenticating-and-connecting-to-motherduck/authenticating-to-motherduck",
        ),
        SecretDefinition(
            "MOTHERDUCK_DATABASE", "MotherDuck connection string for the default or a named database.",
            required=False, default="md:",
        ),
    )

    def __init__(
        self,
        connection_string: str | None = None,
        *,
        token: str | None = None,
        token_env: str = "MOTHERDUCK_TOKEN",
        config: Mapping[str, str] | None = None,
        acquire_timeout_ms: float = 30_000,
        on_failure: FailureSink | None = None,
    ) -> None:
        super().__init__(
            config=config,
            acquire_timeout_ms=acquire_timeout_ms,
            on_failure=on_failure,
        )
        self._connection_string = connection_string
        self._token = token
        self._token_env = token_env

    def _configuration(self) -> tuple[str, dict[str, str]]:
        connection = (
            self._connection_string or os.getenv("MOTHERDUCK_DATABASE") or "md:"
        )
        if not connection.startswith(("md:", "motherduck:")):
            raise ValueError("MotherDuck requires an md: connection string")
        if "motherduck_token=" in connection.lower():
            raise ValueError(
                "Configure the MotherDuck token separately from the connection string"
            )
        token = (
            self._token or os.getenv(self._token_env) or os.getenv("motherduck_token")
        )
        options = (
            {"motherduck_token": token, **self._config}
            if token
            else self._config.copy()
        )
        if not options.get("motherduck_token"):
            secrets = Secrets(BondRegistry())
            secrets.register_secrets(self.secret_definitions)
            raise secrets.config_not_configured_error("MOTHERDUCK_TOKEN", "the MotherDuck database")
        return connection, options
