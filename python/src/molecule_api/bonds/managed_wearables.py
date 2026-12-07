"""Factories used by scaffolded applications to persist wearable connections."""

import os

from molecule_api.bonds.aes_encryption import AesEncryption
from molecule_api.bonds.fitbit_wearable import FitbitWearable
from molecule_api.bonds.oura_wearable import OuraWearable
from molecule_api.bonds.wearable_store import DatabaseWearableStore
from molecule_api.database import Database


class ManagedFitbitWearable(FitbitWearable):
    secret_definitions = (
        *FitbitWearable.secret_definitions,
        *AesEncryption.secret_definitions,
    )

    def __init__(self, database: Database) -> None:
        storage = DatabaseWearableStore(database)
        super().__init__(
            storage,
            lambda: os.getenv("OAUTH_FITBIT_REDIRECT_URI", ""),
            code_verifier_store=storage,
            api_base_url=os.getenv("FITBIT_API_BASE_URL"),
            token_url=os.getenv("FITBIT_TOKEN_URL"),
            revoke_url=os.getenv("FITBIT_REVOKE_URL"),
        )


class ManagedOuraWearable(OuraWearable):
    secret_definitions = (
        *OuraWearable.secret_definitions,
        *AesEncryption.secret_definitions,
    )

    def __init__(self, database: Database) -> None:
        super().__init__(
            DatabaseWearableStore(database),
            lambda: os.getenv("OAUTH_OURA_REDIRECT_URI", ""),
            api_base_url=os.getenv("OURA_API_BASE_URL"),
            token_url=os.getenv("OURA_TOKEN_URL"),
            revoke_url=os.getenv("OURA_REVOKE_URL"),
        )
