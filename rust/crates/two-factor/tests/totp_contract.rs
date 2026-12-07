use std::sync::Arc;

use molecule_api::{
    bond::Registry,
    secrets::SecretValue,
    two_factor::{Enrollment, Rejection, TWO_FACTOR, TwoFactorError, Verification, Verify},
};
use molecule_api_two_factor::Totp;
use serde_json::json;
use totp_rs::{Algorithm, Secret, TOTP};
use url::Url;

const RFC_SECRET: &str = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

fn generator() -> TOTP {
    let key = Secret::Encoded(RFC_SECRET.to_owned()).to_bytes().unwrap();
    TOTP::new(
        Algorithm::SHA1,
        6,
        0,
        30,
        key,
        None,
        "Rust fixture".to_owned(),
    )
    .unwrap()
}

#[tokio::test]
async fn totp_enrollment_encodes_reference_uri_and_redacts_enrollment_material() {
    let registry = Registry::default();
    assert!(registry.get(TWO_FACTOR).is_none());
    registry.bond(TWO_FACTOR, Arc::new(Totp));
    let provider = registry.require(TWO_FACTOR).unwrap();
    let generated = provider.generate_secret().unwrap();
    let another = provider.generate_secret().unwrap();
    assert_ne!(generated.expose(), another.expose());
    let bytes = Secret::Encoded(generated.expose().to_owned())
        .to_bytes()
        .unwrap();
    assert_eq!(bytes.len(), 20);
    assert!(!format!("{generated:?}").contains(generated.expose()));
    let secret = SecretValue::new(RFC_SECRET);
    let urls = provider
        .get_urls(Enrollment {
            username: "rust:user@fixture.example",
            service: "Rust & App!",
            secret: &secret,
        })
        .await
        .unwrap();
    let key_url = format!(
        "otpauth://totp/Rust%20%26%20App!:rust:user%40fixture.example?secret={RFC_SECRET}&issuer=Rust%20%26%20App!"
    );
    assert_eq!(urls.key_url.expose(), key_url);
    assert!(!format!("{urls:?}").contains(RFC_SECRET));
    let value = serde_json::to_value(&urls).unwrap();
    assert_eq!(value["keyUrl"], key_url);
    assert!(
        value["QRImageUrl"]
            .as_str()
            .unwrap()
            .starts_with("data:image/png;base64,iVBOR")
    );
    let uri = Url::parse(value["keyUrl"].as_str().unwrap()).unwrap();
    assert_eq!(
        uri.query_pairs()
            .find(|(key, _)| key == "secret")
            .unwrap()
            .1,
        RFC_SECRET
    );
}

#[test]
fn totp_verifies_rfc_values_bounded_windows_and_replay_cursors() {
    let secret = SecretValue::new(RFC_SECRET);
    let totp = generator();
    let now = 1_767_225_624;
    let counter = now / 30;
    assert_eq!(totp.generate(59), "287082");
    let check = |token, after_time_step, epoch_tolerance| {
        Totp::verify_at(
            Verify {
                secret: &secret,
                token,
                after_time_step,
                epoch_tolerance,
            },
            now,
        )
    };
    let code = totp.generate((counter - 2) * 30);
    let grouped = format!(" \u{feff}{} {} ", &code[..3], &code[3..]);
    assert_eq!(
        check(&grouped, None, None).unwrap(),
        Verification::Accepted(counter - 2)
    );
    assert_eq!(
        serde_json::to_value(check(&grouped, None, None).unwrap()).unwrap(),
        json!({"valid":true,"timeStep":counter-2})
    );
    assert_eq!(
        check(&code, Some(counter - 2), None).unwrap(),
        Verification::Rejected(Some(Rejection::Replay))
    );
    assert_eq!(
        check(&code, Some(counter + 999), None).unwrap(),
        Verification::Rejected(Some(Rejection::Replay))
    );
    assert_eq!(
        check(&code, None, Some([30, 0])).unwrap(),
        Verification::Rejected(None)
    );
    let next = totp.generate((counter + 1) * 30);
    assert_eq!(
        check(&next, Some(counter), Some([0, 6])).unwrap(),
        Verification::Accepted(counter + 1)
    );
    assert_eq!(
        check(&next, Some(counter), Some([0, 5])).unwrap(),
        Verification::Rejected(None)
    );
    assert_eq!(
        check(&next, None, Some([750, 721])),
        Err(TwoFactorError::InvalidTolerance)
    );
    assert_eq!(
        check("１２３４５６", None, None).unwrap(),
        Verification::Rejected(Some(Rejection::Format))
    );
    let corrupt = SecretValue::new("rust invalid secret");
    assert_eq!(
        Totp::verify_at(
            Verify {
                secret: &corrupt,
                token: &next,
                after_time_step: None,
                epoch_tolerance: None,
            },
            now
        ),
        Err(TwoFactorError::CorruptSecret)
    );
}
