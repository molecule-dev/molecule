"""Verify consent lifecycle, collector export, and truthful erasure results."""

import pytest

from molecule_api.bond import BondRegistry
from molecule_api.bonds.gdpr_compliance import DataCollector, GDPRCompliance, GDPRConfig
from molecule_api.compliance import Compliance


async def test_compliance_dispatch_user_consent_export_and_selective_erasure():
    profile = {"user-a": "Alice", "user-b": "Bob"}
    preferences = {"user-a": True}
    calls = []

    async def collect_profile(user_id):
        return profile.get(user_id)

    async def collect_preferences(user_id):
        return preferences.get(user_id)

    async def delete_profile(user_id):
        calls.append(("profile", user_id))
        profile.pop(user_id, None)

    async def delete_profile_index(user_id):
        calls.append(("profile-index", user_id))

    config = GDPRConfig(
        categories=("profile", "preferences", "billing"),
        default_legal_basis="contract",
        data_collectors=(
            DataCollector("profile", collect_profile, delete_profile),
            DataCollector("profile", collect_profile, delete_profile_index),
            DataCollector("preferences", collect_preferences),
        ),
    )
    compliance = Compliance(BondRegistry())
    with pytest.raises(LookupError, match="Compliance provider is not configured"):
        await compliance.get_consent("user-a")
    provider = GDPRCompliance(config)
    compliance.set_provider(provider)
    assert compliance.has_provider() and compliance.get_provider() is provider
    await compliance.set_consent("user-a", {"purpose": "marketing", "granted": True})
    await compliance.set_consent("user-a", {"purpose": "marketing", "granted": False})
    await compliance.set_consent(
        "user-a",
        {
            "purpose": "billing",
            "granted": True,
            "legalBasis": "legal_obligation",
        },
    )
    assert (await compliance.get_consent("user-b"))["consents"] == []
    export = await compliance.export_user_data("user-a", "csv")
    assert export["format"] == "csv"
    assert export["data"]["profile"] == "Alice"
    assert export["data"]["preferences"] is True
    assert [
        (entry["purpose"], entry["granted"]) for entry in export["data"]["consents"]
    ] == [
        ("marketing", False),
        ("billing", True),
    ]
    erased = await compliance.delete_user_data("user-a")
    assert erased["status"] == "partial"
    assert erased["deletedCategories"] == ["profile"]
    assert erased["retainedCategories"] == ["billing"]
    assert erased["completedAt"] >= erased["requestedAt"]
    assert calls == [("profile", "user-a"), ("profile-index", "user-a")]
    assert preferences == {"user-a": True} and profile == {"user-b": "Bob"}
    retained = (await compliance.get_consent("user-a"))["consents"]
    assert [entry["purpose"] for entry in retained] == ["billing"]
    retained[0]["granted"] = False
    assert (await compliance.get_consent("user-a"))["consents"][0]["granted"]
    records = await compliance.get_data_processing_log("user-a")
    assert [entry["activity"] for entry in records] == [
        "consent_granted",
        "consent_revoked",
        "consent_granted",
        "data_export",
        "data_deletion",
    ]
    assert all(entry["legalBasis"] == "contract" for entry in records)
    completed = await compliance.delete_user_data(
        "user-b", {"categories": ["profile", "billing"]}
    )
    assert completed["status"] == "completed" and completed["deletedCategories"] == [
        "profile"
    ]
    assert completed["retainedCategories"] == ["billing"] and profile == {}


async def test_compliance_absent_and_failed_delete_hooks_never_claim_success():
    async def collect(user_id):
        return user_id

    async def reject(_user_id):
        raise RuntimeError("Collector failure")

    provider = GDPRCompliance(
        GDPRConfig(
            data_collectors=(
                DataCollector("preferences", collect),
                DataCollector("content", collect, reject),
            )
        )
    )
    await provider.set_consent("user", {"purpose": "analytics", "granted": True})
    skipped = await provider.delete_user_data("user", {"categories": ["preferences"]})
    assert skipped["status"] == "failed" and skipped["deletedCategories"] == []
    assert "completedAt" not in skipped
    assert (await provider.get_consent("user"))["consents"] == []
    retained = await provider.delete_user_data("user", {"categories": ["billing"]})
    assert retained["status"] == "partial" and retained["retainedCategories"] == [
        "billing"
    ]
    override = await provider.delete_user_data(
        "user",
        {
            "categories": ["billing"],
            "retainLegalObligations": False,
        },
    )
    assert override["status"] == "failed" and override["retainedCategories"] == []
    with pytest.raises(RuntimeError, match="Collector failure"):
        await provider.delete_user_data("user", {"categories": ["content"]})
    assert [
        record["activity"] for record in await provider.get_data_processing_log("user")
    ] == ["consent_granted"]
