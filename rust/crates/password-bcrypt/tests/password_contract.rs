use std::sync::Arc;

use molecule_api::bond::Registry;
use molecule_api::password::{PASSWORD, PasswordError};
use molecule_api_password_bcrypt::Bcrypt;

// Created with pinned bcryptjs and a synthetic password at cost four.
const BCRYPTJS_HASH: &str = "$2b$04$R9h/cIPz0gi.URNNX3kh2OgV2tbLzo7nSFLSpDw5hlcrEmgpau.we";

#[tokio::test]
async fn verifies_legacy_bcryptjs_hashes_and_bonds_through_the_password_contract() {
    let registry = Registry::default();
    assert!(registry.require(PASSWORD).is_err());
    registry.bond(PASSWORD, Arc::new(Bcrypt::new(4).unwrap()));
    let bond = registry.require(PASSWORD).unwrap();
    assert!(
        bond.compare("rust-bcryptjs-fixture", BCRYPTJS_HASH)
            .await
            .unwrap()
    );
    let legacy = BCRYPTJS_HASH.replacen("$2b$", "$2a$", 1);
    assert!(
        bond.compare("rust-bcryptjs-fixture", &legacy)
            .await
            .unwrap()
    );
    assert!(
        !bond
            .compare("rust-wrong-password", BCRYPTJS_HASH)
            .await
            .unwrap()
    );

    let hash = bond.hash("rust-provider-fixture", Some(5)).await.unwrap();
    assert!(hash.starts_with("$2b$05$"));
    assert!(bond.compare("rust-provider-fixture", &hash).await.unwrap());
    assert_ne!(
        hash,
        bond.hash("rust-provider-fixture", Some(5)).await.unwrap()
    );
    assert!(
        bond.hash("rust-provider-fixture", None)
            .await
            .unwrap()
            .starts_with("$2b$04$")
    );
}

#[tokio::test]
async fn password_limits_accept_exactly_72_utf8_bytes_and_refuse_truncation() {
    let registry = Registry::default();
    registry.bond(PASSWORD, Arc::new(Bcrypt::new(4).unwrap()));
    let bond = registry.require(PASSWORD).unwrap();
    let boundary = "é".repeat(36);
    assert_eq!(boundary.len(), 72);
    let hash = bond.hash(&boundary, None).await.unwrap();
    assert!(bond.compare(&boundary, &hash).await.unwrap());
    let too_long = format!("{boundary}x");
    assert_eq!(
        bond.hash(&too_long, None).await,
        Err(PasswordError::TooLong)
    );
    assert!(!bond.compare(&too_long, &hash).await.unwrap());
    assert_eq!(
        bond.hash("rust-fixture", Some(17)).await,
        Err(PasswordError::InvalidCost)
    );
    assert_eq!(
        bond.compare("rust-fixture", "").await,
        Err(PasswordError::InvalidHash)
    );
    let high_work_hash = BCRYPTJS_HASH.replacen("$04$", "$31$", 1);
    assert_eq!(
        bond.compare("rust-fixture", &high_work_hash).await,
        Err(PasswordError::InvalidCost)
    );
}
