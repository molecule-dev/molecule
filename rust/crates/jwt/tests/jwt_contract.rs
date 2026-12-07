use std::{sync::Arc, time::Duration};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::Utc;
use hmac::{Hmac, Mac};
use molecule_api::{
    bond::Registry,
    jwt::{self, Algorithm, Claims, JWT, JwtError, JwtProvider, SignOptions, VerifyOptions},
};
use molecule_api_jwt_jsonwebtoken::JsonWebToken;
use rand::rngs::OsRng;
use rsa::{
    RsaPrivateKey,
    pkcs8::{EncodePrivateKey, EncodePublicKey, LineEnding},
};
use serde_json::{Value, json};
use sha2::Sha256;

const FIXTURE_SECRET: &[u8] = b"rust-jwt-loopback-fixture-key-never-for-production";

fn claims(value: Value) -> Claims {
    value.as_object().expect("claims object").clone()
}

fn now() -> u64 {
    u64::try_from(Utc::now().timestamp()).expect("Unix time")
}

fn hmac_token(header: Value, payload: Value) -> String {
    let header = URL_SAFE_NO_PAD.encode(header.to_string());
    let payload = URL_SAFE_NO_PAD.encode(payload.to_string());
    let input = format!("{header}.{payload}");
    let mut mac = Hmac::<Sha256>::new_from_slice(FIXTURE_SECRET).expect("fixture secret");
    mac.update(input.as_bytes());
    let signature = URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
    format!("{input}.{signature}")
}

#[test]
fn jwt_registry_signs_for_external_verifiers_and_preserves_claims() {
    let registry = Registry::default();
    assert_eq!(
        jwt::sign(&registry, Claims::new(), SignOptions::default()).err(),
        Some(JwtError::MissingProvider)
    );
    registry.bond(
        JWT,
        Arc::new(JsonWebToken::hmac(Algorithm::HS256, FIXTURE_SECRET).expect("HMAC signer")),
    );
    let issued = now();
    let token = jwt::sign(
        &registry,
        claims(json!({"iat": issued, "scopes": ["read:rust-fixture"]})),
        SignOptions {
            expires_in: Some(Duration::from_secs(600)),
            issuer: Some("rust-issuer".to_owned()),
            subject: Some("rust-user".to_owned()),
            audience: Some(vec!["rust-vite".to_owned(), "rust-api".to_owned()]),
            key_id: Some("rust-key".to_owned()),
            jwt_id: Some("rust-id".to_owned()),
            ..SignOptions::default()
        },
    )
    .expect("signed JWT");
    let (input, signature) = token.rsplit_once('.').expect("signed components");
    let mut mac = Hmac::<Sha256>::new_from_slice(FIXTURE_SECRET).expect("fixture secret");
    mac.update(input.as_bytes());
    mac.verify_slice(&URL_SAFE_NO_PAD.decode(signature).expect("signature bytes"))
        .expect("independent signature verification");
    let verified = jwt::verify(
        &registry,
        &token,
        VerifyOptions {
            issuer: Some(vec!["rust-issuer".to_owned()]),
            subject: Some("rust-user".to_owned()),
            audience: Some(vec!["rust-vite".to_owned()]),
            ..VerifyOptions::default()
        },
    )
    .expect("verified JWT");
    assert_eq!(verified.header.key_id.as_deref(), Some("rust-key"));
    assert_eq!(verified.claims["exp"], issued + 600);
    assert_eq!(verified.claims["jti"], "rust-id");
    assert_eq!(verified.claims["scopes"], json!(["read:rust-fixture"]));
    assert_eq!(
        jwt::decode_unverified(&registry, &token)
            .expect("decoded JWT")
            .claims,
        verified.claims
    );
    for restriction in [
        VerifyOptions {
            issuer: Some(vec!["rust-other".to_owned()]),
            ..VerifyOptions::default()
        },
        VerifyOptions {
            subject: Some("rust-other".to_owned()),
            ..VerifyOptions::default()
        },
        VerifyOptions {
            audience: Some(vec!["rust-other".to_owned()]),
            ..VerifyOptions::default()
        },
    ] {
        assert_eq!(
            jwt::verify(&registry, &token, restriction).err(),
            Some(JwtError::InvalidToken)
        );
    }
}

#[test]
fn external_jwt_signature_and_time_contract_rejects_unsafe_inputs() {
    let provider = JsonWebToken::hmac(Algorithm::HS256, FIXTURE_SECRET).expect("HMAC key");
    let timestamp = now();
    let header = json!({"alg":"HS256", "typ":"JWT"});
    let external = hmac_token(
        header.clone(),
        json!({"iat":timestamp-10, "exp":timestamp+60, "sub":"rust-externally-signed"}),
    );
    assert_eq!(
        provider
            .verify(&external, VerifyOptions::default())
            .expect("external JWT")
            .claims["sub"],
        "rust-externally-signed"
    );
    assert_eq!(
        provider
            .verify(
                &external,
                VerifyOptions {
                    max_age: Some(Duration::from_secs(5)),
                    ..VerifyOptions::default()
                }
            )
            .err(),
        Some(JwtError::Expired)
    );
    let cases = [
        (header.clone(), json!({"exp":timestamp}), JwtError::Expired),
        (
            header.clone(),
            json!({"nbf":timestamp+30, "exp":timestamp+60}),
            JwtError::TooEarly,
        ),
        (
            header.clone(),
            json!({"iat":"invalid", "exp":timestamp+60}),
            JwtError::InvalidClaims,
        ),
        (
            header.clone(),
            json!({"sub":"rust-user"}),
            JwtError::InvalidToken,
        ),
        (
            json!({"alg":"HS384"}),
            json!({"exp":timestamp+60}),
            JwtError::InvalidToken,
        ),
        (
            json!({"alg":"HS256", "crit":["rust-unrecognized"]}),
            json!({"exp":timestamp+60}),
            JwtError::InvalidToken,
        ),
    ];
    for (header, payload, error) in cases {
        assert_eq!(
            provider
                .verify(&hmac_token(header, payload), VerifyOptions::default())
                .err(),
            Some(error)
        );
    }
    let recently_expired = hmac_token(header, json!({"exp":timestamp-1}));
    assert!(
        provider
            .verify(
                &recently_expired,
                VerifyOptions {
                    clock_tolerance: Duration::from_secs(60),
                    ..VerifyOptions::default()
                }
            )
            .is_ok()
    );
    let (input, _) = external.rsplit_once('.').expect("signed components");
    let altered = format!("{input}.{}", URL_SAFE_NO_PAD.encode([0; 32]));
    assert!(provider.decode_unverified(&altered).is_ok());
    assert_eq!(
        provider.verify(&altered, VerifyOptions::default()).err(),
        Some(JwtError::InvalidToken)
    );
    assert_eq!(
        provider
            .verify(&"A".repeat(16 * 1024 + 1), VerifyOptions::default())
            .err(),
        Some(JwtError::InvalidToken)
    );
    assert_eq!(
        JsonWebToken::hmac(Algorithm::HS256, b"rust-short").err(),
        Some(JwtError::InvalidKey)
    );
    assert_eq!(
        JsonWebToken::hmac(Algorithm::HS256, b"-----BEGIN PUBLIC KEY-----rust-fixture").err(),
        Some(JwtError::InvalidKey)
    );
    assert_eq!(
        provider
            .sign(
                claims(json!({"exp":timestamp+60})),
                SignOptions {
                    expires_in: Some(Duration::from_secs(60)),
                    ..SignOptions::default()
                }
            )
            .err(),
        Some(JwtError::InvalidClaims)
    );
}

#[test]
fn rsa_signing_and_public_only_verification_pin_key_and_algorithm() {
    let private = RsaPrivateKey::new(&mut OsRng, 2048).expect("fixture private key");
    let private_pem = private.to_pkcs8_pem(LineEnding::LF).expect("PKCS#8 key");
    let public_pem = private
        .to_public_key()
        .to_public_key_pem(LineEnding::LF)
        .expect("public key");
    let signer = JsonWebToken::rsa(
        Algorithm::RS256,
        Some(private_pem.as_str()),
        Some(&public_pem),
    )
    .expect("matching key pair");
    let verifier =
        JsonWebToken::rsa(Algorithm::RS256, None, Some(&public_pem)).expect("verification key");
    let token = signer
        .sign(
            claims(json!({"sub":"rust-rsa-user"})),
            SignOptions::default(),
        )
        .expect("RSA token");
    assert_eq!(
        verifier
            .verify(&token, VerifyOptions::default())
            .expect("verified RSA token")
            .claims["sub"],
        "rust-rsa-user"
    );
    assert_eq!(
        verifier.sign(Claims::new(), SignOptions::default()).err(),
        Some(JwtError::InvalidKey)
    );
    let pss =
        JsonWebToken::rsa(Algorithm::PS256, Some(private_pem.as_str()), None).expect("RSA-PSS key");
    assert_eq!(
        pss.verify(&token, VerifyOptions::default()).err(),
        Some(JwtError::InvalidToken)
    );
    let pss_token = pss
        .sign(Claims::new(), SignOptions::default())
        .expect("RSA-PSS token");
    assert!(pss.verify(&pss_token, VerifyOptions::default()).is_ok());
    let other_key = RsaPrivateKey::new(&mut OsRng, 2048).expect("unrelated fixture key");
    let other_public = other_key
        .to_public_key()
        .to_public_key_pem(LineEnding::LF)
        .expect("unrelated public key");
    assert_eq!(
        JsonWebToken::rsa(
            Algorithm::RS256,
            Some(private_pem.as_str()),
            Some(&other_public)
        )
        .err(),
        Some(JwtError::InvalidKey)
    );
    let other =
        JsonWebToken::rsa(Algorithm::RS256, None, Some(&other_public)).expect("unrelated verifier");
    assert_eq!(
        other.verify(&token, VerifyOptions::default()).err(),
        Some(JwtError::InvalidToken)
    );
}
