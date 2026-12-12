use std::{
    fs,
    io::Write,
    path::Path,
    process::{Command, Stdio},
    sync::Arc,
    time::Duration,
};

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::Utc;
use hmac::{Hmac, Mac};
use molecule_api::{
    bond::Registry,
    config::{ConfigProvider, Values},
    jwt::{
        self, Algorithm, AsyncJwtProvider, Claims, JWT, JwtError, JwtProvider, SignOptions,
        UnverifiedToken, VerifiedToken, VerifyOptions,
    },
    secrets::SecretValue,
};
use molecule_api_jwt_jsonwebtoken::{JsonWebToken, RsaKeyPair, WebCryptoJwt};
use p521::SecretKey as P521SecretKey;
use rand::{RngCore, rngs::OsRng};
use rsa::{
    RsaPrivateKey,
    pkcs8::{EncodePrivateKey, EncodePublicKey, LineEnding},
};
use serde_json::{Value, json};
use sha2::Sha256;
use zeroize::Zeroizing;

const FIXTURE_SECRET: &[u8] = b"rust-jwt-loopback-fixture-key-never-for-production";

struct AsyncSessionSigner(JsonWebToken);

#[async_trait]
impl AsyncJwtProvider for AsyncSessionSigner {
    async fn sign_async(&self, payload: Claims, options: SignOptions) -> Result<String, JwtError> {
        self.0.sign(payload, options)
    }

    async fn verify_async(
        &self,
        token: &str,
        options: VerifyOptions,
    ) -> Result<VerifiedToken, JwtError> {
        self.0.verify(token, options)
    }

    fn decode_unverified(&self, token: &str) -> Result<UnverifiedToken, JwtError> {
        self.0.decode_unverified(token)
    }
}

#[tokio::test]
#[ignore = "requires the published core JWT session and jsonwebtoken packages"]
async fn jwt_session_matches_published_sync_and_async_bond_dispatch() {
    let registry = Registry::default();
    let isolated = Registry::default();
    assert!(matches!(
        jwt::decode_session(&isolated, "rust-malformed").await,
        Err(JwtError::MissingProvider)
    ));
    let mut actual = Vec::new();
    for asynchronous in [false, true] {
        let signer = JsonWebToken::hmac(Algorithm::HS256, FIXTURE_SECRET)
            .unwrap()
            .with_expiry(Duration::from_secs(60))
            .unwrap();
        if asynchronous {
            jwt::set_async_provider(&registry, Arc::new(AsyncSessionSigner(signer))).unwrap();
        } else {
            jwt::set_provider(&registry, Arc::new(signer)).unwrap();
        }
        let payload = json!({
            "sub":"rust-session",
            "userId":"rust-session-user",
            "settings":{"notifications":false},
        });
        let payload = payload.as_object().unwrap().clone();
        let synchronous = jwt::sign(&registry, payload.clone(), SignOptions::default());
        assert_eq!(synchronous.is_ok(), !asynchronous);
        let token = jwt::sign_session(&registry, payload, SignOptions::default())
            .await
            .unwrap();
        let verified = jwt::verify_session(&registry, &token, VerifyOptions::default())
            .await
            .unwrap();
        let decoded = jwt::decode_session(&registry, &token).await.unwrap();
        assert_eq!(verified.claims, decoded.claims);
        assert_eq!(verified.header, decoded.header);
        assert_eq!(
            decoded.claims["exp"].as_i64().unwrap() - decoded.claims["iat"].as_i64().unwrap(),
            60
        );
        let mut claims = decoded.claims;
        claims.remove("iat");
        claims.remove("exp");
        let invalid = jwt::decode_session(&registry, "rust-malformed")
            .await
            .is_err();
        assert!(invalid);
        assert!(!jwt::has_provider(&isolated));
        actual.push(
            json!({"synchronous": synchronous.is_ok(), "claims": claims, "invalid": invalid}),
        );
    }
    let output = Command::new("node")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/jwt-session-reference.mjs"))
        .arg(std::env::var_os("MOLECULE_TEST_CORE_JWT_JS_SESSION").unwrap())
        .arg(std::env::var_os("MOLECULE_TEST_JWT_JS_MODULE").unwrap())
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "published JWT session fixture failed"
    );
    assert_eq!(
        json!(actual),
        serde_json::from_slice::<Value>(&output.stdout).unwrap()
    );
}

struct SigningConfig(Values);

impl ConfigProvider for SigningConfig {
    fn get(&self, key: &str) -> Option<SecretValue> {
        self.0.get(key).cloned()
    }

    fn get_all(&self) -> Values {
        self.0.clone()
    }
}

#[test]
fn jwt_lifetime_and_refresh_window_resolve_independently_in_whole_seconds() {
    let mut config = SigningConfig(Values::new());
    assert_eq!(jwt::configured_expiry(&config), Ok(jwt::DEFAULT_EXPIRES_IN));
    assert_eq!(
        jwt::configured_refresh_window(&config),
        Ok(jwt::DEFAULT_REFRESH_WINDOW)
    );
    config
        .0
        .insert("JWT_EXPIRES_TIME".into(), SecretValue::new("900"));
    config
        .0
        .insert("JWT_REFRESH_TIME".into(), SecretValue::new(" 120 "));
    assert_eq!(
        jwt::configured_expiry(&config),
        Ok(Duration::from_secs(900))
    );
    assert_eq!(
        jwt::configured_refresh_window(&config),
        Ok(Duration::from_secs(120))
    );
    for value in ["0", ""] {
        config
            .0
            .insert("JWT_REFRESH_TIME".into(), SecretValue::new(value));
        assert_eq!(
            jwt::configured_refresh_window(&config),
            Ok(jwt::DEFAULT_REFRESH_WINDOW)
        );
    }
    for value in ["-1", "0.5", "invalid"] {
        config
            .0
            .insert("JWT_REFRESH_TIME".into(), SecretValue::new(value));
        assert_eq!(
            jwt::configured_refresh_window(&config),
            Err(JwtError::InvalidClaims)
        );
    }
}

#[test]
fn rsa_pair_persists_restricted_pem_and_loads_escaped_configuration() {
    let pair = RsaKeyPair::generate().unwrap();
    let scratch = tempfile::Builder::new()
        .prefix("rust-jwt-")
        .tempdir()
        .unwrap();
    let keys = scratch.path().join("rust-keys");
    pair.write_to(&keys).unwrap();
    let private = keys.join("jwt_private_key.pem");
    let public = keys.join("jwt_public_key.pem");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(&keys).unwrap().permissions().mode() & 0o777,
            0o700
        );
        assert_eq!(
            fs::metadata(&private).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    assert_eq!(
        pair.write_to(&keys).unwrap_err().kind(),
        std::io::ErrorKind::AlreadyExists
    );
    let private = Zeroizing::new(fs::read_to_string(private).unwrap());
    let public = fs::read_to_string(public).unwrap();
    assert!(private.as_str() == pair.private_pem());
    assert!(public == pair.public_pem());
    let escaped_private = Zeroizing::new(private.replace('\n', "\\n"));
    let escaped_public = public.replace('\n', "\\n");
    let signer = JsonWebToken::rsa(Algorithm::RS256, Some(&escaped_private), None).unwrap();
    let verifier = JsonWebToken::rsa(Algorithm::RS256, None, Some(&escaped_public)).unwrap();
    let token = signer
        .sign(
            claims(json!({"scope": "rust-key-storage"})),
            SignOptions::default(),
        )
        .unwrap();
    assert_eq!(
        verifier
            .verify(&token, VerifyOptions::default())
            .unwrap()
            .claims["scope"],
        "rust-key-storage"
    );
}

#[test]
fn configured_rsa_restores_mounted_keys_and_rejects_incomplete_configuration() {
    let scratch = tempfile::Builder::new()
        .prefix("rust-jwt-mount-")
        .tempdir()
        .unwrap();
    let mut config = SigningConfig(Values::from([
        (
            "JWT_KEYS_DIR".to_owned(),
            SecretValue::new(scratch.path().to_str().unwrap()),
        ),
        ("NODE_ENV".to_owned(), SecretValue::new("production")),
        ("JWT_ALGORITHM".to_owned(), SecretValue::new("RS512")),
    ]));
    assert!(matches!(
        JsonWebToken::configured_rsa(&config),
        Err(JwtError::InvalidKey)
    ));
    let pair = RsaKeyPair::generate().unwrap();
    let mounted = scratch.path().join("production");
    pair.write_to(&mounted).unwrap();
    let signer = JsonWebToken::configured_rsa(&config).unwrap().unwrap();
    let token = signer
        .sign(
            claims(json!({"sub":"rust-key-mount"})),
            SignOptions::default(),
        )
        .unwrap();
    fs::remove_file(mounted.join("jwt_public_key.pem")).unwrap();
    let reopened = JsonWebToken::configured_rsa(&config).unwrap().unwrap();
    let restored = reopened.verify(&token, VerifyOptions::default()).unwrap();
    assert_eq!(restored.header.algorithm, Algorithm::RS512);
    assert_eq!(restored.claims["sub"], "rust-key-mount");

    config
        .0
        .insert("NODE_ENV".to_owned(), SecretValue::new("../production"));
    assert!(matches!(
        JsonWebToken::configured_rsa(&config),
        Err(JwtError::InvalidKey)
    ));
    config.0.insert(
        "JWT_PRIVATE_KEY".to_owned(),
        SecretValue::new(pair.private_pem()),
    );
    let inline = JsonWebToken::configured_rsa(&config).unwrap().unwrap();
    assert!(inline.verify(&token, VerifyOptions::default()).is_ok());
}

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

fn node_fixture(name: &str, request: Value) -> Value {
    let file = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join(name);
    let mut child = Command::new("node")
        .arg(file)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let encoded = Zeroizing::new(request.to_string());
    child
        .stdin
        .take()
        .unwrap()
        .write_all(encoded.as_bytes())
        .unwrap();
    let result = child.wait_with_output().unwrap();
    assert!(
        result.status.success(),
        "{name} reported a cryptographic fixture failure"
    );
    serde_json::from_slice(&result.stdout).unwrap()
}

#[test]
#[ignore = "requires the published jsonwebtoken bond"]
fn jwt_verification_algorithm_restrictions_match_the_published_provider() {
    let module =
        std::env::var("MOLECULE_TEST_JWT_JS_MODULE").expect("configure the published JWT entry");
    let signer = JsonWebToken::hmac(Algorithm::HS384, FIXTURE_SECRET).unwrap();
    let token = signer
        .sign(
            Claims::new(),
            SignOptions {
                subject: Some("rust-fixture-subject".to_owned()),
                ..SignOptions::default()
            },
        )
        .unwrap();
    let options = [
        None,
        Some(vec![Algorithm::HS384]),
        Some(vec![Algorithm::HS256, Algorithm::HS384]),
        Some(vec![Algorithm::HS256]),
        Some(Vec::new()),
    ];
    let published = node_fixture(
        "jwt-algorithms-reference.mjs",
        json!({
            "module": module,
            "key": std::str::from_utf8(FIXTURE_SECRET).unwrap(),
            "token": token,
            "choices": options,
        }),
    );
    let results = options.map(|algorithms| {
        let verify = VerifyOptions {
            algorithms,
            ..VerifyOptions::default()
        };
        match signer.verify(&token, verify) {
            Ok(claims) => {
                assert_eq!(claims.claims["sub"], "rust-fixture-subject");
                "allowed"
            }
            Err(JwtError::InvalidToken) => "restricted",
            Err(JwtError::InvalidClaims) => "invalid-options",
            Err(error) => panic!("unexpected JWT response: {error}"),
        }
    });
    assert_eq!(
        results,
        [
            "allowed",
            "allowed",
            "allowed",
            "restricted",
            "invalid-options"
        ]
    );
    assert_eq!(json!(results), published);
}

fn assert_published_jwt_round_trip(
    module: &str,
    algorithm: Algorithm,
    signer: &JsonWebToken,
    verifier: &JsonWebToken,
    private: &str,
    public: &str,
) {
    let payload = json!({"profile":{"enabled":true,"groups":["rust-team"]}});
    let lifetime = Duration::from_secs(120);
    let rust_token = Zeroizing::new(
        signer
            .sign(
                claims(payload.clone()),
                SignOptions {
                    expires_in: Some(lifetime),
                    not_before: Some(Duration::ZERO),
                    audience: Some(vec!["rust-reader".to_owned(), "rust-editor".to_owned()]),
                    issuer: Some("rust-fixture".to_owned()),
                    subject: Some("rust-user".to_owned()),
                    jwt_id: Some("rust-round-trip".to_owned()),
                    key_id: Some("rust-ephemeral".to_owned()),
                    token_type: Some("rust-session+jwt".to_owned()),
                    ..SignOptions::default()
                },
            )
            .unwrap_or_else(|error| panic!("{algorithm:?} Rust signing failed: {error}")),
    );
    let published = node_fixture(
        "jwt-round-trip-reference.mjs",
        json!({
            "module": module,
            "algorithm": algorithm,
            "privateKey": private,
            "publicKey": public,
            "rustToken": rust_token.as_str(),
        }),
    );
    let header = json!({"alg":algorithm,"kid":"rust-ephemeral","typ":"rust-session+jwt"});
    let verify = VerifyOptions {
        algorithms: Some(vec![algorithm]),
        audience: Some(vec!["rust-editor".to_owned()]),
        issuer: Some(vec!["rust-fixture".to_owned()]),
        subject: Some("rust-user".to_owned()),
        max_age: Some(lifetime),
        clock_tolerance: Duration::from_secs(2),
        ..VerifyOptions::default()
    };
    let verified = verifier
        .verify(published["nodeToken"].as_str().unwrap(), verify)
        .unwrap_or_else(|error| panic!("{algorithm:?} Rust verification failed: {error}"));
    assert_eq!(json!(verified.header), header);
    assert_eq!(published["rustHeader"], header);
    for claims in [json!(verified.claims), published["rustClaims"].clone()] {
        assert_eq!(claims["profile"], payload["profile"]);
        assert_eq!(claims["aud"], json!(["rust-reader", "rust-editor"]));
        assert_eq!(claims["iss"], "rust-fixture");
        assert_eq!(claims["sub"], "rust-user");
        assert_eq!(claims["jti"], "rust-round-trip");
        let issued = claims["iat"].as_u64().unwrap();
        assert!(issued.abs_diff(now()) <= lifetime.as_secs());
        assert_eq!(claims["nbf"], issued);
        assert_eq!(claims["exp"], issued + lifetime.as_secs());
    }
}

#[test]
#[ignore = "requires the published jsonwebtoken bond"]
fn jwt_signatures_round_trip_with_all_published_algorithms() {
    let module =
        std::env::var("MOLECULE_TEST_JWT_JS_MODULE").expect("configure the published JWT entry");
    let mut random = Zeroizing::new([0; 64]);
    OsRng.fill_bytes(random.as_mut());
    let shared = Zeroizing::new(URL_SAFE_NO_PAD.encode(random.as_slice()));
    for algorithm in [Algorithm::HS256, Algorithm::HS384, Algorithm::HS512] {
        let provider = JsonWebToken::hmac(algorithm, shared.as_bytes()).unwrap();
        assert_published_jwt_round_trip(&module, algorithm, &provider, &provider, &shared, &shared);
    }

    let rsa = RsaKeyPair::generate().unwrap();
    for algorithm in [
        Algorithm::RS256,
        Algorithm::RS384,
        Algorithm::RS512,
        Algorithm::PS256,
        Algorithm::PS384,
        Algorithm::PS512,
    ] {
        let private = rsa.private_pem();
        let public = rsa.public_pem();
        let signer = JsonWebToken::rsa(algorithm, Some(private), Some(public)).unwrap();
        let verifier = JsonWebToken::rsa(algorithm, None, Some(public)).unwrap();
        assert_published_jwt_round_trip(&module, algorithm, &signer, &verifier, private, public);
    }

    let (p256, p384, p521) = (
        p256::SecretKey::random(&mut OsRng),
        p384::SecretKey::random(&mut OsRng),
        P521SecretKey::random(&mut OsRng),
    );
    for (algorithm, private, public) in [
        (
            Algorithm::ES256,
            p256.to_pkcs8_pem(LineEnding::LF).unwrap(),
            p256.public_key().to_public_key_pem(LineEnding::LF).unwrap(),
        ),
        (
            Algorithm::ES384,
            p384.to_pkcs8_pem(LineEnding::LF).unwrap(),
            p384.public_key().to_public_key_pem(LineEnding::LF).unwrap(),
        ),
        (
            Algorithm::ES512,
            p521.to_pkcs8_pem(LineEnding::LF).unwrap(),
            p521.public_key().to_public_key_pem(LineEnding::LF).unwrap(),
        ),
    ] {
        let signer = JsonWebToken::ec(algorithm, Some(&private), &public).unwrap();
        let verifier = JsonWebToken::ec(algorithm, None, &public).unwrap();
        assert_published_jwt_round_trip(&module, algorithm, &signer, &verifier, &private, &public);
    }
}

#[test]
fn es512_matches_webcrypto_and_pins_the_curve_header_and_registered_claims() {
    let secret = P521SecretKey::random(&mut OsRng);
    let private = secret.to_pkcs8_pem(LineEnding::LF).unwrap();
    let public = secret
        .public_key()
        .to_public_key_pem(LineEnding::LF)
        .unwrap();
    let unrelated = P521SecretKey::random(&mut OsRng)
        .public_key()
        .to_public_key_pem(LineEnding::LF)
        .unwrap();
    assert!(matches!(
        JsonWebToken::ec(Algorithm::ES512, Some(private.as_str()), &unrelated),
        Err(JwtError::InvalidKey)
    ));
    let signer = JsonWebToken::ec(Algorithm::ES512, Some(private.as_str()), &public).unwrap();
    let verifier = JsonWebToken::ec(Algorithm::ES512, None, &public).unwrap();
    assert_eq!(
        verifier.sign(Claims::new(), SignOptions::default()).err(),
        Some(JwtError::InvalidKey)
    );
    let token = signer
        .sign(
            claims(json!({"profile":{"active":true}})),
            SignOptions {
                audience: Some(vec!["rust-viewer".to_owned(), "rust-reader".to_owned()]),
                issuer: Some("rust-fixture".to_owned()),
                subject: Some("rust-user".to_owned()),
                key_id: Some("rust-p521".to_owned()),
                ..SignOptions::default()
            },
        )
        .unwrap();
    let cross = node_fixture(
        "es512-fixture.mjs",
        json!({"privateKey":private.as_str(), "publicKey":public, "token":token}),
    );
    assert_eq!(cross["valid"], true);
    assert_eq!(cross["signatureLength"], 132);
    let external = cross["token"].as_str().unwrap();
    let verified = verifier
        .verify(
            external,
            VerifyOptions {
                algorithms: Some(vec![Algorithm::ES512]),
                audience: Some(vec!["rust-reader".to_owned()]),
                issuer: Some(vec!["rust-fixture".to_owned()]),
                subject: Some("rust-user".to_owned()),
                ..VerifyOptions::default()
            },
        )
        .unwrap();
    assert_eq!(verified.header.algorithm, Algorithm::ES512);
    assert_eq!(
        verifier
            .verify(
                external,
                VerifyOptions {
                    algorithms: Some(vec![Algorithm::ES384]),
                    ..VerifyOptions::default()
                }
            )
            .err(),
        Some(JwtError::InvalidToken)
    );
    assert_eq!(verified.header.key_id.as_deref(), Some("rust-p521"));
    assert_eq!(verified.claims["fromWebCrypto"], true);
    assert_eq!(
        verifier.decode_unverified(external).unwrap().claims,
        verified.claims
    );
    assert_eq!(
        verifier
            .verify(
                external,
                VerifyOptions {
                    audience: Some(vec!["rust-other".to_owned()]),
                    ..VerifyOptions::default()
                }
            )
            .err(),
        Some(JwtError::InvalidToken)
    );
    let hmac = JsonWebToken::hmac(Algorithm::HS256, FIXTURE_SECRET).unwrap();
    assert_eq!(
        hmac.verify(external, VerifyOptions::default()).err(),
        Some(JwtError::InvalidToken)
    );
    let expired = signer
        .sign(
            claims(json!({"iat":now()-60,"exp":now()-1})),
            SignOptions::default(),
        )
        .unwrap();
    assert_eq!(
        verifier.verify(&expired, VerifyOptions::default()).err(),
        Some(JwtError::Expired)
    );
}

#[test]
fn configured_ec_signer_loads_matching_pem_keys_from_the_profile_directory() {
    let key = P521SecretKey::random(&mut OsRng);
    let private = key.to_pkcs8_pem(LineEnding::LF).unwrap();
    let public = key.public_key().to_public_key_pem(LineEnding::LF).unwrap();
    let scratch = tempfile::Builder::new()
        .prefix("rust-ec-keys-")
        .tempdir()
        .unwrap();
    let profile = scratch.path().join("testing");
    fs::create_dir(&profile).unwrap();
    fs::write(profile.join("jwt_private_key.pem"), private.as_bytes()).unwrap();
    fs::write(profile.join("jwt_public_key.pem"), public.as_bytes()).unwrap();

    let config = SigningConfig(Values::from([
        (
            "JWT_KEYS_DIR".to_owned(),
            SecretValue::new(scratch.path().to_str().unwrap()),
        ),
        ("NODE_ENV".to_owned(), SecretValue::new("testing")),
        ("JWT_ALGORITHM".to_owned(), SecretValue::new("ES512")),
        ("JWT_EXPIRES_TIME".to_owned(), SecretValue::new("720")),
    ]));
    let signer = JsonWebToken::configured_asymmetric(&config)
        .unwrap()
        .unwrap();
    let token = signer.sign(Claims::new(), SignOptions::default()).unwrap();
    let verified = signer.verify(&token, VerifyOptions::default()).unwrap();
    assert_eq!(verified.header.algorithm, Algorithm::ES512);
    assert_eq!(
        verified.claims["exp"].as_u64().unwrap() - verified.claims["iat"].as_u64().unwrap(),
        720
    );
    assert!(matches!(
        JsonWebToken::configured_rsa(&config),
        Err(JwtError::InvalidKey)
    ));
    fs::remove_file(profile.join("jwt_public_key.pem")).unwrap();
    assert!(matches!(
        JsonWebToken::configured_asymmetric(&config),
        Err(JwtError::InvalidKey)
    ));
}

#[test]
fn webcrypto_hs256_and_rust_verify_each_others_tokens() {
    let secret = std::str::from_utf8(FIXTURE_SECRET).unwrap();
    let registry = Registry::default();
    let provider = Arc::new(WebCryptoJwt::new(&SecretValue::new(secret), Some(600)).unwrap());
    registry.bond(JWT, provider.clone());
    let outbound = jwt::sign(
        &registry,
        claims(json!({"sub":"rust-雪", "iat":0, "exp":1, "profile":{"active":true}})),
        SignOptions::default(),
    )
    .unwrap();
    let result = node_fixture(
        "webcrypto-fixture.mjs",
        json!({"secret":secret,"token":outbound}),
    );
    assert_eq!(result["valid"], true);
    assert_eq!(result["header"], json!({"typ":"JWT", "alg":"HS256"}));
    let verified = jwt::verify(
        &registry,
        result["token"].as_str().unwrap(),
        VerifyOptions::default(),
    )
    .unwrap();
    assert_eq!(verified.claims["sub"], "rust-雪");
    assert_eq!(verified.claims["profile"], json!({"active":true}));
    let iat = verified.claims["iat"].as_u64().unwrap();
    assert!(iat > 0);
    assert_eq!(verified.claims["exp"], iat + 600);
    let mut decoded = provider.decode_claims(&outbound).unwrap();
    assert!(!decoded.contains_key("fromWebCrypto"));
    decoded.insert("fromWebCrypto".to_owned(), json!(true));
    assert_eq!(decoded, verified.claims);
}

#[test]
fn webcrypto_requires_the_hs256_type_issued_at_and_expiry() {
    let secret = SecretValue::new(std::str::from_utf8(FIXTURE_SECRET).unwrap());
    let provider = WebCryptoJwt::new(&secret, None).unwrap();
    let now = now();
    let payload = json!({"iat":now, "exp":now+60});
    for header in [
        json!({"alg":"HS256"}),
        json!({"alg":"HS256","typ":"JWS"}),
        json!({"alg":"HS384","typ":"JWT"}),
    ] {
        let token = hmac_token(header, payload.clone());
        assert_eq!(
            provider.verify(&token, VerifyOptions::default()).err(),
            Some(JwtError::InvalidToken)
        );
    }
    for payload in [
        json!({"iat":now}),
        json!({"exp":now+60}),
        json!({"iat":"now","exp":now+60}),
        json!({"iat":now-60,"exp":now-1}),
    ] {
        let token = hmac_token(json!({"alg":"HS256", "typ":"JWT"}), payload);
        assert!(provider.verify(&token, VerifyOptions::default()).is_err());
    }
    let token = hmac_token(json!({"alg":"HS256", "typ":"application/JWT"}), payload);
    assert!(provider.verify(&token, VerifyOptions::default()).is_ok());
    assert!(matches!(
        WebCryptoJwt::new(&SecretValue::new("rust-short"), None),
        Err(JwtError::InvalidKey)
    ));
    for lifetime in [0, 1 << 53] {
        assert!(matches!(
            WebCryptoJwt::new(&secret, Some(lifetime)),
            Err(JwtError::InvalidClaims)
        ));
    }
}

#[test]
fn webcrypto_defaults_to_seven_days_and_measures_signing_keys_as_utf8_bytes() {
    assert!(matches!(
        WebCryptoJwt::new(&SecretValue::new("雪".repeat(10)), None),
        Err(JwtError::InvalidKey)
    ));
    let provider = WebCryptoJwt::new(&SecretValue::new("雪".repeat(11)), None).unwrap();
    let token = provider
        .sign(
            claims(json!({"sub":"rust-default-webcrypto"})),
            SignOptions::default(),
        )
        .unwrap();
    let inspected = provider.decode_claims(&token).unwrap();
    let iat = inspected["iat"].as_u64().unwrap();
    assert_eq!(inspected["exp"].as_u64().unwrap() - iat, 604_800);
    assert_eq!(
        provider
            .verify(&token, VerifyOptions::default())
            .unwrap()
            .claims,
        inspected
    );
}

#[test]
fn webcrypto_preserves_fractional_numeric_dates_and_checks_time_restrictions() {
    let secret = SecretValue::new(std::str::from_utf8(FIXTURE_SECRET).unwrap());
    let provider = WebCryptoJwt::new(&secret, None).unwrap();
    let now = now() as f64;
    let header = json!({"alg":"HS256", "typ":"JWT"});
    let payload = json!({"iat":now - 0.25, "nbf":now - 2.75, "exp":now + 300.5});
    let token = hmac_token(header.clone(), payload.clone());
    assert_eq!(
        provider
            .verify(&token, VerifyOptions::default())
            .unwrap()
            .claims,
        claims(payload)
    );

    for (payload, expected_error) in [
        (
            json!({"iat":now, "nbf":now + 120.25, "exp":now + 300.5}),
            JwtError::TooEarly,
        ),
        (
            json!({"iat":now - 60.75, "exp":now - 1.25}),
            JwtError::Expired,
        ),
        (
            json!({"iat":now, "nbf":null, "exp":now + 300.5}),
            JwtError::InvalidClaims,
        ),
    ] {
        let token = hmac_token(header.clone(), payload);
        assert_eq!(
            provider.verify(&token, VerifyOptions::default()).err(),
            Some(expected_error)
        );
    }

    let signed = provider
        .sign(claims(json!({"nbf":now - 3.5})), SignOptions::default())
        .unwrap();
    assert_eq!(
        provider
            .verify(&signed, VerifyOptions::default())
            .unwrap()
            .claims["nbf"],
        now - 3.5
    );
    assert!(
        provider
            .verify(
                &signed,
                VerifyOptions {
                    subject: Some("rust-missing-subject".to_owned()),
                    ..VerifyOptions::default()
                }
            )
            .is_err()
    );
}

#[test]
fn webcrypto_payload_inspection_never_authenticates_an_unsigned_token() {
    let secret = SecretValue::new(std::str::from_utf8(FIXTURE_SECRET).unwrap());
    let provider = WebCryptoJwt::new(&secret, None).unwrap();
    let header = URL_SAFE_NO_PAD.encode(r#"{"alg":"none"}"#);
    let payload = URL_SAFE_NO_PAD.encode(r#"{"sub":"rust-unsigned"}"#);
    let token = format!("{header}.{payload}.");
    assert_eq!(
        provider.decode_claims(&token).unwrap()["sub"],
        "rust-unsigned"
    );
    assert!(provider.verify(&token, VerifyOptions::default()).is_err());
    assert!(provider.decode_claims("x.broken-json.y").is_none());
    assert!(provider.decode_claims("x.e30.y.extra").is_none());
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

#[test]
fn jwt_all_twelve_algorithms_round_trip_and_block_algorithm_confusion() {
    use p256::pkcs8::{EncodePrivateKey as _, EncodePublicKey as _};

    let secret64 = b"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    for alg in [Algorithm::HS256, Algorithm::HS384, Algorithm::HS512] {
        let provider = JsonWebToken::hmac(alg, secret64).unwrap();
        let token = provider
            .sign(claims(json!({"role": "member"})), SignOptions::default())
            .unwrap();
        let verified = provider.verify(&token, VerifyOptions::default()).unwrap();
        assert_eq!(verified.header.algorithm, alg);
        assert_eq!(verified.claims["role"], "member");
    }

    let rsa_pair = RsaKeyPair::generate().unwrap();
    for alg in [
        Algorithm::RS256,
        Algorithm::RS384,
        Algorithm::RS512,
        Algorithm::PS256,
        Algorithm::PS384,
        Algorithm::PS512,
    ] {
        let signer = JsonWebToken::rsa(alg, Some(rsa_pair.private_pem()), None).unwrap();
        let verifier = JsonWebToken::rsa(alg, None, Some(rsa_pair.public_pem())).unwrap();
        let token = signer
            .sign(
                claims(json!({"alg": format!("{alg:?}")})),
                SignOptions::default(),
            )
            .unwrap();
        let verified = verifier.verify(&token, VerifyOptions::default()).unwrap();
        assert_eq!(verified.header.algorithm, alg);
    }

    // Algorithm confusion: HS256 token signed using RSA public PEM bytes is rejected by RS256 verifier
    let rsa_verifier =
        JsonWebToken::rsa(Algorithm::RS256, None, Some(rsa_pair.public_pem())).unwrap();
    let header_b64 = URL_SAFE_NO_PAD.encode(r#"{"alg":"HS256","typ":"JWT"}"#);
    let payload_b64 =
        URL_SAFE_NO_PAD.encode(format!(r#"{{"iat":{},"exp":{}}}"#, now(), now() + 60));
    let mut mac = Hmac::<Sha256>::new_from_slice(rsa_pair.public_pem().as_bytes()).unwrap();
    mac.update(format!("{header_b64}.{payload_b64}").as_bytes());
    let confused = format!(
        "{header_b64}.{payload_b64}.{}",
        URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
    );
    assert_eq!(
        rsa_verifier
            .verify(&confused, VerifyOptions::default())
            .err(),
        Some(JwtError::InvalidToken)
    );

    // EC: P-256 (ES256), P-384 (ES384), P-521 (ES512) incl. escaped \n PEM, SEC1 PEM, & curve mismatch
    let p256_secret = p256::SecretKey::random(&mut OsRng);
    let p256_priv_pkcs8 = p256_secret.to_pkcs8_pem(LineEnding::LF).unwrap();
    let p256_priv_sec1 = p256_secret.to_sec1_pem(LineEnding::LF).unwrap();
    let p256_pub = p256_secret
        .public_key()
        .to_public_key_pem(LineEnding::LF)
        .unwrap();

    let p384_secret = p384::SecretKey::random(&mut OsRng);
    let p384_priv_pkcs8 = p384_secret.to_pkcs8_pem(LineEnding::LF).unwrap();
    let p384_priv_sec1 = p384_secret.to_sec1_pem(LineEnding::LF).unwrap();
    let p384_pub = p384_secret
        .public_key()
        .to_public_key_pem(LineEnding::LF)
        .unwrap();

    let p521_secret = p521::SecretKey::random(&mut OsRng);
    let p521_priv = p521_secret.to_pkcs8_pem(LineEnding::LF).unwrap();
    let p521_pub = p521_secret
        .public_key()
        .to_public_key_pem(LineEnding::LF)
        .unwrap();

    // Verify-only curve mismatch MUST fail at construction time
    assert_eq!(
        JsonWebToken::ec(Algorithm::ES256, None, &p384_pub).err(),
        Some(JwtError::InvalidKey)
    );
    assert_eq!(
        JsonWebToken::ec(Algorithm::ES384, None, &p256_pub).err(),
        Some(JwtError::InvalidKey)
    );

    // Escaped \n PEMs AND SEC1 EC private keys work for ES256 and ES384
    for (alg, pkcs8, sec1, pub_pem) in [
        (
            Algorithm::ES256,
            p256_priv_pkcs8.as_str(),
            p256_priv_sec1.as_str(),
            p256_pub.as_str(),
        ),
        (
            Algorithm::ES384,
            p384_priv_pkcs8.as_str(),
            p384_priv_sec1.as_str(),
            p384_pub.as_str(),
        ),
    ] {
        let escaped_priv = pkcs8.replace('\n', "\\n");
        let escaped_pub = pub_pem.replace('\n', "\\n");
        let signer_escaped = JsonWebToken::ec(alg, Some(&escaped_priv), &escaped_pub).unwrap();
        let signer_sec1 = JsonWebToken::ec(alg, Some(sec1), pub_pem).unwrap();
        let verifier = JsonWebToken::ec(alg, None, &escaped_pub).unwrap();
        let t1 = signer_escaped
            .sign(claims(json!({"src": "escaped"})), SignOptions::default())
            .unwrap();
        let t2 = signer_sec1
            .sign(claims(json!({"src": "sec1"})), SignOptions::default())
            .unwrap();
        assert_eq!(
            verifier
                .verify(&t1, VerifyOptions::default())
                .unwrap()
                .claims["src"],
            "escaped"
        );
        assert_eq!(
            verifier
                .verify(&t2, VerifyOptions::default())
                .unwrap()
                .claims["src"],
            "sec1"
        );
    }

    // ES512 derives public key when omitted
    let es512_derived =
        JsonWebToken::ec_with_optional_public(Algorithm::ES512, Some(p521_priv.as_str()), None)
            .unwrap();
    let es512_verifier = JsonWebToken::ec(Algorithm::ES512, None, &p521_pub).unwrap();
    let es512_tok = es512_derived
        .sign(claims(json!({"curve": "p521"})), SignOptions::default())
        .unwrap();
    assert_eq!(
        es512_verifier
            .verify(&es512_tok, VerifyOptions::default())
            .unwrap()
            .claims["curve"],
        "p521"
    );
}

#[test]
fn jwt_handles_custom_headers_negative_expiry_tolerance_over_300s_and_option_order() {
    use molecule_api::secrets::Definitions;
    use molecule_api_jwt_jsonwebtoken::{decode_unverified_parts, register_secrets};
    use serde_json::Map;

    // Secrets registration matches @molecule/api-jwt-jsonwebtoken
    let defs = Definitions::default();
    register_secrets(&defs);
    assert!(defs.get("JWT_PRIVATE_KEY").unwrap().required);
    assert!(defs.get("JWT_PUBLIC_KEY").unwrap().required);

    let hmac = JsonWebToken::hmac(Algorithm::HS256, FIXTURE_SECRET).unwrap();

    // Non-string custom JOSE headers round-trip cleanly on native algorithms
    let mut extra = Map::new();
    extra.insert("ver".to_owned(), json!(2));
    extra.insert("internal".to_owned(), json!(true));
    let token = hmac
        .sign(
            claims(json!({"nonce": "n-123"})),
            SignOptions {
                jwt_id: Some("jti-1".to_owned()),
                extra_headers: extra,
                ..SignOptions::default()
            },
        )
        .unwrap();
    let verified = hmac
        .verify(
            &token,
            VerifyOptions {
                jwt_id: Some("jti-1".to_owned()),
                nonce: Some("n-123".to_owned()),
                ..VerifyOptions::default()
            },
        )
        .unwrap();
    assert_eq!(verified.header.extra["ver"], json!(2));
    assert_eq!(verified.header.extra["internal"], json!(true));
    assert_eq!(
        hmac.verify(
            &token,
            VerifyOptions {
                jwt_id: Some("wrong".to_owned()),
                ..VerifyOptions::default()
            },
        )
        .err(),
        Some(JwtError::InvalidToken)
    );

    // Duration::ZERO writes exp == iat instead of failing with InvalidClaims
    let zero_tok = hmac
        .sign(
            Claims::new(),
            SignOptions {
                expires_in: Some(Duration::ZERO),
                ..SignOptions::default()
            },
        )
        .unwrap();
    let decoded_zero = hmac.decode_unverified(&zero_tok).unwrap();
    assert_eq!(decoded_zero.claims["exp"], decoded_zero.claims["iat"]);

    // Negative expires_in_seconds (-400s) is accepted when clock_tolerance > 300s (no silent 300s cap!)
    let expired_tok = hmac
        .sign(
            Claims::new(),
            SignOptions {
                expires_in_seconds: Some(-400),
                ..SignOptions::default()
            },
        )
        .unwrap();
    assert_eq!(
        hmac.verify(&expired_tok, VerifyOptions::default()).err(),
        Some(JwtError::Expired)
    );
    assert!(
        hmac.verify(
            &expired_tok,
            VerifyOptions {
                clock_tolerance: Duration::from_secs(500),
                ..VerifyOptions::default()
            },
        )
        .is_ok()
    );

    // Same negative-expiry check on ES512 must return Expired (not InvalidClaims)
    let p521_secret = p521::SecretKey::random(&mut OsRng);
    let es512 = JsonWebToken::ec_with_optional_public(
        Algorithm::ES512,
        Some(p521_secret.to_pkcs8_pem(LineEnding::LF).unwrap().as_str()),
        None,
    )
    .unwrap();
    let expired_es512 = es512
        .sign(
            Claims::new(),
            SignOptions {
                expires_in_seconds: Some(-5),
                ..SignOptions::default()
            },
        )
        .unwrap();
    assert_eq!(
        es512.verify(&expired_es512, VerifyOptions::default()).err(),
        Some(JwtError::Expired)
    );
    assert!(
        es512
            .verify(
                &expired_es512,
                VerifyOptions {
                    clock_tolerance: Duration::from_secs(60),
                    ..VerifyOptions::default()
                },
            )
            .is_ok()
    );

    // Malformed VerifyOptions MUST fail with InvalidClaims BEFORE token/signature/expiry checks
    for bad_opts in [
        VerifyOptions {
            algorithms: Some(vec![]),
            ..VerifyOptions::default()
        },
        VerifyOptions {
            audience: Some(vec!["".to_owned()]),
            ..VerifyOptions::default()
        },
        VerifyOptions {
            issuer: Some(vec![]),
            ..VerifyOptions::default()
        },
        VerifyOptions {
            subject: Some("   ".to_owned()),
            ..VerifyOptions::default()
        },
    ] {
        assert_eq!(
            hmac.verify("not-even-a-jwt", bad_opts.clone()).err(),
            Some(JwtError::InvalidClaims)
        );
        assert_eq!(
            es512.verify(&expired_es512, bad_opts).err(),
            Some(JwtError::InvalidClaims)
        );
    }

    // decode_unverified_parts inspects alg:"none" / unsigned tokens cleanly
    let unsigned = format!(
        "{}.{}.",
        URL_SAFE_NO_PAD.encode(r#"{"alg":"none","ver":1}"#),
        URL_SAFE_NO_PAD.encode(r#"{"sub":"anon"}"#)
    );
    let (hdr, body, sig) = decode_unverified_parts(&unsigned).unwrap();
    assert_eq!(hdr["alg"], "none");
    assert_eq!(hdr["ver"], 1);
    assert_eq!(body["sub"], "anon");
    assert!(sig.is_empty());

    // write_to_overwriting replaces existing PEM files cleanly; configured_verifier loads verify-only public key
    let dir = tempfile::tempdir().unwrap();
    let pair1 = RsaKeyPair::generate().unwrap();
    let pair2 = RsaKeyPair::generate().unwrap();
    pair1.write_to_overwriting(dir.path()).unwrap();
    pair2.write_to_overwriting(dir.path()).unwrap();
    assert_eq!(
        std::fs::read_to_string(dir.path().join("jwt_public_key.pem")).unwrap(),
        pair2.public_pem()
    );
    let verify_cfg = SigningConfig(Values::from([(
        "JWT_PUBLIC_KEY".to_owned(),
        SecretValue::new(pair2.public_pem()),
    )]));
    let verifier = JsonWebToken::configured_verifier(&verify_cfg)
        .unwrap()
        .unwrap();
    let signer = JsonWebToken::rsa(Algorithm::RS256, Some(pair2.private_pem()), None).unwrap();
    let signed = signer
        .sign(claims(json!({"ok": true})), SignOptions::default())
        .unwrap();
    assert_eq!(
        verifier
            .verify(&signed, VerifyOptions::default())
            .unwrap()
            .claims["ok"],
        json!(true)
    );
}
