use std::{
    io::Write,
    path::Path,
    process::{Command, Stdio},
    sync::Arc,
};

use molecule_api::{
    bond::Registry,
    secrets::SecretValue,
    two_factor::{
        Enrollment, Rejection, TWO_FACTOR, TwoFactorError, TwoFactorProvider, Verification, Verify,
    },
};
use molecule_api_two_factor::Totp;
use serde_json::{Value, json};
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

fn legacy_fixture(epoch: u64) -> (SecretValue, String) {
    let bytes = vec![42; 10];
    let key = SecretValue::new(Secret::Raw(bytes.clone()).to_encoded().to_string());
    let fixture = TOTP::new_unchecked(Algorithm::SHA1, 6, 0, 30, bytes, None, String::new());
    (key, fixture.generate(epoch))
}

#[tokio::test]
async fn totp_legacy_verification_accepts_ten_bytes_with_replay_protection() {
    let epoch = 1_767_225_624;
    let (secret, token) = legacy_fixture(epoch);
    let verify = |secret, token, after_time_step| {
        Totp::verify_at(
            Verify {
                secret,
                token,
                after_time_step,
                epoch_tolerance: Some([0, 0]),
            },
            epoch,
        )
    };
    let step = epoch / 30;
    assert_eq!(
        verify(&secret, &token, None),
        Ok(Verification::Accepted(step))
    );
    assert_eq!(
        verify(&secret, &token, Some(step)),
        Ok(Verification::Rejected(Some(Rejection::Replay)))
    );
    let wrong = if token == "000000" {
        "111111"
    } else {
        "000000"
    };
    assert_eq!(
        verify(&secret, wrong, None),
        Ok(Verification::Rejected(None))
    );
    let short = SecretValue::new(Secret::Raw(vec![42; 9]).to_encoded().to_string());
    assert_eq!(
        verify(&short, &token, None),
        Err(TwoFactorError::CorruptSecret)
    );
    assert!(
        matches!(
            Totp.get_urls(Enrollment {
                username: "rust-fixture",
                service: "Rust fixture",
                secret: &secret,
            })
            .await,
            Err(TwoFactorError::CorruptSecret)
        ),
        "legacy verification must not permit enrolling shorter keys"
    );
    assert_eq!(Totp.generate_secret().unwrap().expose().len(), 32);
}

#[test]
#[ignore = "requires the checked-out TypeScript provider and pinned otplib"]
fn totp_legacy_verification_matches_the_upstream_provider() {
    let module = std::env::var("MOLECULE_TEST_LEGACY_TOTP_JS_MODULE")
        .expect("configure the exact TypeScript provider");
    let epoch = 1_767_225_624;
    let (secret, token) = legacy_fixture(epoch);
    let wrong = if token == "000000" {
        "111111"
    } else {
        "000000"
    };
    let short = SecretValue::new(Secret::Raw(vec![42; 9]).to_encoded().to_string());
    let reference = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/legacy-totp-reference.mjs");
    let mut process = Command::new("node")
        .arg(reference)
        .arg(module)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let input = json!({
        "epoch":epoch,"secret":secret.expose(),"short":short.expose(),
        "token":token,"wrong":wrong,
    });
    process
        .stdin
        .take()
        .unwrap()
        .write_all(input.to_string().as_bytes())
        .unwrap();
    let result = process.wait_with_output().unwrap();
    assert!(
        result.status.success(),
        "the upstream legacy TOTP fixture failed"
    );
    let verify = |secret, token, after_time_step| {
        Totp::verify_at(
            Verify {
                secret,
                token,
                after_time_step,
                epoch_tolerance: Some([0, 0]),
            },
            epoch,
        )
    };
    let expected = json!({
        "newSecretLength":Totp.generate_secret().unwrap().expose().len(),
        "accepted":verify(&secret, &token, None).unwrap(),
        "wrong":verify(&secret, wrong, None).unwrap(),
        "replay":verify(&secret, &token, Some(epoch / 30)).unwrap(),
        "format":verify(&secret, "12345", None).unwrap(),
        "truncatedRejected":verify(&short, &token, None)==Err(TwoFactorError::CorruptSecret),
    });
    assert_eq!(
        serde_json::from_slice::<Value>(&result.stdout).unwrap(),
        expected
    );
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
