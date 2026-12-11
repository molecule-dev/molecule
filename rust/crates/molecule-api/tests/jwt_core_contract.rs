use std::{collections::BTreeMap, sync::Arc, time::Duration};

use async_trait::async_trait;
use molecule_api::{
    bond::{Configure, Registry},
    config::ConfigProvider,
    jwt::{
        Algorithm, AsyncJwtProvider, Claims, DEFAULT_EXPIRES_IN, DEFAULT_REFRESH_WINDOW, Header,
        JwtError, JwtProvider, SignOptions, UnverifiedToken, VerifiedToken, VerifyOptions,
        configured_algorithm, configured_expiry, configured_refresh_window, decode_session,
        decode_unverified, expect_jwt_bond, get_provider, has_provider, parse_timespan,
        resolve_algorithm, set_async_provider, set_provider, sign, sign_session, sign_sync, verify,
        verify_session,
    },
    secrets::SecretValue,
};
use serde_json::{Map, json};

struct MapConfig(BTreeMap<String, String>);

impl ConfigProvider for MapConfig {
    fn get(&self, key: &str) -> Option<SecretValue> {
        self.0.get(key).cloned().map(SecretValue::new)
    }

    fn has(&self, key: &str) -> bool {
        self.0.contains_key(key)
    }

    fn get_all(&self) -> BTreeMap<String, SecretValue> {
        self.0
            .iter()
            .map(|(k, v)| (k.clone(), SecretValue::new(v.clone())))
            .collect()
    }
}

struct SyncStub(&'static str);

impl JwtProvider for SyncStub {
    fn sign(&self, payload: Claims, _options: SignOptions) -> Result<String, JwtError> {
        Ok(format!("{}:{}", self.0, payload.len()))
    }

    fn verify(&self, token: &str, _options: VerifyOptions) -> Result<VerifiedToken, JwtError> {
        let mut claims = Claims::new();
        claims.insert("tok".to_owned(), json!(token));
        Ok(VerifiedToken {
            header: Header {
                algorithm: Algorithm::RS256,
                key_id: None,
                token_type: Some("JWT".to_owned()),
                extra: Map::new(),
            },
            claims,
        })
    }

    fn decode_unverified(&self, token: &str) -> Result<UnverifiedToken, JwtError> {
        let mut claims = Claims::new();
        claims.insert("raw".to_owned(), json!(token));
        Ok(UnverifiedToken {
            header: Header {
                algorithm: Algorithm::RS256,
                key_id: None,
                token_type: Some("JWT".to_owned()),
                extra: Map::new(),
            },
            claims,
        })
    }
}

struct AsyncStub;

#[async_trait]
impl AsyncJwtProvider for AsyncStub {
    async fn sign_async(&self, payload: Claims, _options: SignOptions) -> Result<String, JwtError> {
        Ok(format!("async:{}", payload.len()))
    }

    async fn verify_async(
        &self,
        token: &str,
        _options: VerifyOptions,
    ) -> Result<VerifiedToken, JwtError> {
        let mut claims = Claims::new();
        claims.insert("async".to_owned(), json!(token));
        Ok(VerifiedToken {
            header: Header {
                algorithm: Algorithm::HS256,
                key_id: Some("k1".to_owned()),
                token_type: Some("JWT".to_owned()),
                extra: Map::new(),
            },
            claims,
        })
    }

    fn decode_unverified(&self, token: &str) -> Result<UnverifiedToken, JwtError> {
        let mut claims = Claims::new();
        claims.insert("decoded".to_owned(), json!(token));
        Ok(UnverifiedToken {
            header: Header {
                algorithm: Algorithm::HS256,
                key_id: None,
                token_type: Some("JWT".to_owned()),
                extra: Map::new(),
            },
            claims,
        })
    }
}

#[tokio::test]
async fn jwt_core_registry_sync_and_async_session_dispatch_match_contract() {
    let registry = Registry::default();
    expect_jwt_bond(&registry);
    assert!(!has_provider(&registry));
    assert_eq!(
        get_provider(&registry).err(),
        Some(JwtError::MissingProvider)
    );
    assert_eq!(
        sign(&registry, Claims::new(), SignOptions::default()),
        Err(JwtError::MissingProvider)
    );
    assert_eq!(registry.validate_bonds().unwrap_err().missing, ["jwt"]);

    set_provider(&registry, Arc::new(SyncStub("first"))).unwrap();
    assert!(has_provider(&registry));
    assert!(registry.validate_bonds().is_ok());
    assert_eq!(
        sign_sync(&registry, Claims::new(), SignOptions::default()).unwrap(),
        "first:0"
    );
    // Replacement in non-strict mode
    set_provider(&registry, Arc::new(SyncStub("second"))).unwrap();
    assert_eq!(
        sign_session(&registry, Claims::new(), SignOptions::default())
            .await
            .unwrap(),
        "second:0"
    );
    assert_eq!(
        verify(&registry, "abc", VerifyOptions::default())
            .unwrap()
            .claims["tok"],
        "abc"
    );
    assert_eq!(
        decode_unverified(&registry, "abc").unwrap().claims["raw"],
        "abc"
    );

    // Async provider blocks sync sign/verify with AsyncRequired while allowing session & decode
    set_async_provider(&registry, Arc::new(AsyncStub)).unwrap();
    assert_eq!(
        sign(&registry, Claims::new(), SignOptions::default()),
        Err(JwtError::AsyncRequired)
    );
    assert_eq!(
        sign_sync(&registry, Claims::new(), SignOptions::default()),
        Err(JwtError::AsyncRequired)
    );
    assert_eq!(
        verify(&registry, "tok", VerifyOptions::default()),
        Err(JwtError::AsyncRequired)
    );
    assert_eq!(
        sign_session(&registry, Claims::new(), SignOptions::default())
            .await
            .unwrap(),
        "async:0"
    );
    assert_eq!(
        verify_session(&registry, "tok", VerifyOptions::default())
            .await
            .unwrap()
            .claims["async"],
        "tok"
    );
    assert_eq!(
        decode_session(&registry, "tok").await.unwrap().claims["decoded"],
        "tok"
    );

    registry.configure(Configure {
        strict: Some(true),
        ..Configure::default()
    });
    assert!(set_provider(&registry, Arc::new(SyncStub("blocked"))).is_err());
    assert!(set_async_provider(&registry, Arc::new(AsyncStub)).is_err());
}

#[test]
fn jwt_core_algorithms_config_lifetimes_and_timespans_match_contract() {
    let all = [
        ("HS256", Algorithm::HS256),
        ("HS384", Algorithm::HS384),
        ("HS512", Algorithm::HS512),
        ("RS256", Algorithm::RS256),
        ("RS384", Algorithm::RS384),
        ("RS512", Algorithm::RS512),
        ("ES256", Algorithm::ES256),
        ("ES384", Algorithm::ES384),
        ("ES512", Algorithm::ES512),
        ("PS256", Algorithm::PS256),
        ("PS384", Algorithm::PS384),
        ("PS512", Algorithm::PS512),
    ];
    for (name, alg) in all {
        assert_eq!(name.parse::<Algorithm>().unwrap(), alg);
        assert_eq!(resolve_algorithm(Some(name)), alg);
    }
    for bad in ["rs256", "RS-256", "none", "EdDSA", ""] {
        assert_eq!(
            bad.parse::<Algorithm>(),
            Err(JwtError::UnsupportedAlgorithm)
        );
        assert_eq!(resolve_algorithm(Some(bad)), Algorithm::RS256);
    }
    assert_eq!(resolve_algorithm(None), Algorithm::RS256);

    let cfg = MapConfig(BTreeMap::from([
        ("JWT_ALGORITHM".to_owned(), "ES384".to_owned()),
        ("JWT_EXPIRES_TIME".to_owned(), u32::MAX.to_string()),
        ("JWT_REFRESH_TIME".to_owned(), "   ".to_owned()),
    ]));
    assert_eq!(configured_algorithm(&cfg).unwrap(), Algorithm::ES384);
    assert_eq!(
        configured_expiry(&cfg).unwrap(),
        Duration::from_secs(u64::from(u32::MAX))
    );
    assert_eq!(
        configured_refresh_window(&cfg).unwrap(),
        DEFAULT_REFRESH_WINDOW
    );

    let default_cfg = MapConfig(BTreeMap::from([(
        "JWT_EXPIRES_TIME".to_owned(),
        "0".to_owned(),
    )]));
    assert_eq!(
        configured_algorithm(&default_cfg).unwrap(),
        Algorithm::RS256
    );
    assert_eq!(configured_expiry(&default_cfg).unwrap(), DEFAULT_EXPIRES_IN);

    let overflow_cfg = MapConfig(BTreeMap::from([(
        "JWT_EXPIRES_TIME".to_owned(),
        (u64::from(u32::MAX) + 1).to_string(),
    )]));
    assert_eq!(
        configured_expiry(&overflow_cfg),
        Err(JwtError::InvalidClaims)
    );

    assert_eq!(parse_timespan("60").unwrap(), 60);
    assert_eq!(parse_timespan("-5").unwrap(), -5);
    assert_eq!(parse_timespan("15m").unwrap(), 900);
    assert_eq!(parse_timespan("1h").unwrap(), 3600);
    assert_eq!(parse_timespan("7d").unwrap(), 604_800);
    assert_eq!(parse_timespan("2 weeks").unwrap(), 1_209_600);
    assert_eq!(parse_timespan("500ms").unwrap(), 0);
    assert_eq!(parse_timespan("invalid"), Err(JwtError::InvalidClaims));

    let sign_opts = SignOptions::default()
        .with_expires_in_str("15m")
        .unwrap()
        .with_not_before_str("30s")
        .unwrap();
    assert_eq!(sign_opts.expires_in_seconds, Some(900));
    assert_eq!(sign_opts.not_before_seconds, Some(30));

    let verify_opts = VerifyOptions::default().with_max_age_str("1h").unwrap();
    assert_eq!(verify_opts.max_age, Some(Duration::from_secs(3600)));
    assert!(VerifyOptions::default().with_max_age_str("-1s").is_err());
}
