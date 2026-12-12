use openssl::{
    asn1::{Asn1Object, Asn1OctetString, Asn1Time},
    ec::{EcGroup, EcKey},
    pkey::{PKey, Private},
    sign::Signer,
    x509::{
        X509Builder, X509Extension, X509NameBuilder,
        extension::{AuthorityKeyIdentifier, BasicConstraints, KeyUsage, SubjectKeyIdentifier},
    },
};
use serde_json::json;

use super::*;

struct Issuer {
    certificate: X509,
    key: PKey<Private>,
}

impl Issuer {
    fn issue(
        name: &str,
        serial: u32,
        authority: Option<&Self>,
        ca: bool,
        role: Option<ObjectIdentifier>,
    ) -> Self {
        let group = EcGroup::from_curve_name(Nid::X9_62_PRIME256V1).expect("public fixture curve");
        let key = PKey::from_ec_key(EcKey::generate(&group).expect("random fixture EC key"))
            .expect("EC PKey");
        let mut named = X509NameBuilder::new().expect("fixture subject");
        named.append_entry_by_text("CN", name).expect("fixture CN");
        let named = named.build();
        let mut builder = X509Builder::new().expect("fixture certificate");
        builder.set_version(2).expect("X.509v3");
        let serial = BigNum::from_u32(serial)
            .and_then(|value| value.to_asn1_integer())
            .expect("fixture serial");
        builder
            .set_serial_number(&serial)
            .expect("certificate serial");
        builder
            .set_subject_name(&named)
            .expect("certificate subject");
        builder
            .set_issuer_name(
                authority.map_or(named.as_ref(), |parent| parent.certificate.subject_name()),
            )
            .expect("issuer name");
        builder.set_pubkey(&key).expect("certificate public key");
        let start = Asn1Time::days_from_now(0).expect("valid immediately");
        let end = Asn1Time::days_from_now(1).expect("short-lived fixture");
        builder.set_not_before(&start).expect("valid from");
        builder.set_not_after(&end).expect("valid through");
        let mut constraints = BasicConstraints::new();
        constraints.critical();
        if ca {
            constraints.ca();
        }
        builder
            .append_extension(constraints.build().expect("basic constraints"))
            .expect("add basic constraints");
        let mut usage = KeyUsage::new();
        usage.critical();
        if ca {
            usage.key_cert_sign().crl_sign();
        } else {
            usage.digital_signature();
        }
        builder
            .append_extension(usage.build().expect("key usage"))
            .expect("add key usage");
        let identifier = SubjectKeyIdentifier::new()
            .build(&builder.x509v3_context(None, None))
            .expect("subject key identifier");
        builder.append_extension(identifier).expect("add SKI");
        if let Some(parent) = authority {
            let identifier = AuthorityKeyIdentifier::new()
                .keyid(true)
                .build(&builder.x509v3_context(Some(&parent.certificate), None))
                .expect("authority identifier");
            builder.append_extension(identifier).expect("add AKI");
        }
        if let Some(role) = role {
            let oid = Asn1Object::from_str(&role.to_string()).expect("fixture role OID");
            let value = Asn1OctetString::new_from_bytes(&[5, 0]).expect("DER null payload");
            let extension =
                X509Extension::new_from_der(&oid, false, &value).expect("fixture role extension");
            builder
                .append_extension(extension)
                .expect("add certificate role");
        }
        builder
            .sign(
                authority.map_or(&key, |parent| &parent.key),
                MessageDigest::sha256(),
            )
            .expect("certificate issuer signature");
        Self {
            certificate: builder.build(),
            key,
        }
    }

    fn der(&self) -> Vec<u8> {
        self.certificate.to_der().expect("certificate DER")
    }
}

struct Apples {
    root: Issuer,
    intermediate: Issuer,
    signer: Issuer,
}

impl Apples {
    fn new(include_signer_role: bool) -> Self {
        let root = Issuer::issue("rust-root", 1, None, true, None);
        let intermediate = Issuer::issue(
            "rust-ca",
            2,
            Some(&root),
            true,
            Some(APP_STORE_INTERMEDIATE),
        );
        let role = include_signer_role.then_some(APP_STORE_SIGNER);
        let signer = Issuer::issue("rust-app-store", 3, Some(&intermediate), false, role);
        Self {
            root,
            intermediate,
            signer,
        }
    }

    fn verifier(&self) -> NotificationVerifier {
        NotificationVerifier::with_root(config(), &self.root.der())
            .expect("private fixture trust store")
    }

    fn jws(&self, value: &Value) -> String {
        let chain = [self.signer.der(), self.intermediate.der(), self.root.der()]
            .map(|certificate| STANDARD.encode(certificate));
        let header = URL_SAFE_NO_PAD.encode(json!({"alg":"ES256","x5c":chain}).to_string());
        let payload = URL_SAFE_NO_PAD.encode(value.to_string());
        let message = format!("{header}.{payload}");
        let mut signer =
            Signer::new(MessageDigest::sha256(), &self.signer.key).expect("fixture signer");
        let signature = signer
            .sign_oneshot_to_vec(message.as_bytes())
            .expect("fixture signature");
        let signature = EcdsaSig::from_der(&signature).expect("DER ECDSA signature");
        let mut raw = signature.r().to_vec_padded(32).expect("R component");
        raw.extend(signature.s().to_vec_padded(32).expect("S component"));
        format!("{message}.{}", URL_SAFE_NO_PAD.encode(raw))
    }

    fn envelope(&self, transaction: &str, renewal: Option<&str>) -> String {
        let mut data = json!({
            "bundleId":"com.rust.fixture","environment":"Sandbox","appAppleId":48866,
            "signedTransactionInfo":transaction,
        });
        if let Some(renewal) = renewal {
            data["signedRenewalInfo"] = json!(renewal);
        }
        self.jws(&json!({"notificationType":"DID_RENEW","data":data}))
    }
}

fn config() -> NotificationConfig {
    NotificationConfig {
        bundle_id: "com.rust.fixture".to_owned(),
        app_apple_id: Some(48866),
        environment: Environment::Sandbox,
    }
}

fn product(bundle_id: &str) -> Value {
    json!({
        "bundleId":bundle_id,"environment":"Sandbox","productId":"rust-catalog-subscription",
        "originalTransactionId":"rust-store-origin", "transactionId":"rust-store-renewal", "expiresDate":Utc::now().timestamp_millis() + 86_400_000,
    })
}

#[test]
fn apple_v2_verifies_outer_nested_and_renewal_signatures() {
    let keys = Apples::new(true);
    let verifier = keys.verifier();
    let transaction = keys.jws(&product("com.rust.fixture"));
    let renewal =
        keys.jws(&json!({"originalTransactionId":"rust-store-origin", "autoRenewStatus":0}));
    let envelope = keys.envelope(&transaction, Some(&renewal));
    let notification = verifier
        .parse(&envelope)
        .expect("verified envelope")
        .expect("renewal event");
    assert_eq!(notification.transaction_id, "rust-store-origin");
    assert_eq!(notification.product_id, "rust-catalog-subscription");
    assert_eq!(notification.event_type, "renewed");
    assert_eq!(notification.auto_renews, Some(false));
    assert!(notification.expires_at.is_some());
    let supplemental = keys.envelope(&transaction, Some("rust-invalid-renewal"));
    assert_eq!(
        verifier
            .parse(&supplemental)
            .expect("verified transaction")
            .expect("event")
            .auto_renews,
        None
    );
    let test = keys.jws(&json!({"notificationType":"TEST"}));
    assert_eq!(verifier.parse(&test), Ok(None));
    assert_eq!(
        NotificationVerifier::new(config())
            .expect("pinned root")
            .parse(&envelope),
        Err(PaymentError::InvalidSignature)
    );
}

#[tokio::test]
async fn apple_bond_projects_only_verified_current_subscription_updates() {
    use http::HeaderMap;
    use molecule_api::payments::PaymentProvider;

    use crate::{AppleStore, Config};

    let keys = Apples::new(true);
    let mut store = AppleStore::new(Config::new("rust-receipt-fixture".to_owned())).unwrap();
    store.notifications = Some(keys.verifier());
    let now = Utc::now().timestamp_millis();
    let mut transaction = product("com.rust.fixture");
    transaction["expiresDate"] = json!(now + 60_000);
    let body = |event, transaction: &Value, id, created| {
        let envelope = keys.jws(&json!({
            "notificationType": event,
            "notificationUUID": id,
            "signedDate": created,
            "data": {
                "bundleId": "com.rust.fixture",
                "environment": "Sandbox",
                "appAppleId": 48866,
                "signedTransactionInfo": keys.jws(transaction),
            }
        }));
        json!({"signedPayload": envelope}).to_string().into_bytes()
    };
    let headers = HeaderMap::new();
    let renewal = body("DID_RENEW", &transaction, "rust-apple-renewed", now);
    let update = store
        .verify_notification(&headers, &renewal)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(update.id, "rust-apple-renewed");
    assert_eq!(update.created_at, now);
    assert_eq!(update.event_type, "renewed");
    assert_eq!(update.transaction_id, "rust-store-origin");
    assert_eq!(update.customer_id, None);
    assert!(matches!(
        update.entitlement,
        NotificationEntitlement::Renew { product_id: Some(id), auto_renews: None, .. }
            if id == "rust-catalog-subscription"
    ));
    for event in ["CONSUMPTION_REQUEST", "DID_FAIL_TO_RENEW", "rust-unknown"] {
        let notice = body(event, &transaction, "rust-apple-ignored", now);
        assert!(
            store
                .verify_notification(&headers, &notice)
                .await
                .unwrap()
                .is_none()
        );
    }
    let refund = body("REFUND", &transaction, "rust-apple-refund", now);
    let update = store
        .verify_notification(&headers, &refund)
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(
        update.entitlement,
        NotificationEntitlement::Revoke
    ));
    let future = body("DID_RENEW", &transaction, "rust-future", now + 360_000);
    assert!(matches!(
        store.verify_notification(&headers, &future).await,
        Err(PaymentError::InvalidEvent)
    ));
    transaction["revocationDate"] = json!(now);
    let revoked = body("DID_RENEW", &transaction, "rust-revoked", now);
    assert!(
        store
            .verify_notification(&headers, &revoked)
            .await
            .unwrap()
            .is_none()
    );
    transaction["environment"] = json!("Production");
    let cross_environment = body("REFUND", &transaction, "rust-wrong-environment", now);
    assert!(matches!(
        store
            .verify_notification(&headers, &cross_environment)
            .await,
        Err(PaymentError::InvalidEvent)
    ));
}

#[test]
fn apple_v2_rejects_untrusted_keys_modified_payloads_and_cross_app_replay() {
    let keys = Apples::new(true);
    let verifier = keys.verifier();
    let untrusted = Apples::new(true);
    let jointly_untrusted = keys.envelope(&untrusted.jws(&product("com.rust.fixture")), None);
    assert_eq!(
        verifier.parse(&jointly_untrusted),
        Err(PaymentError::InvalidSignature)
    );
    let unrelated = keys.envelope(&keys.jws(&product("com.rust.other")), None);
    assert_eq!(verifier.parse(&unrelated), Err(PaymentError::InvalidEvent));
    let signature = keys.jws(&product("com.rust.fixture"));
    let (header, _) = signature.split_once('.').expect("header");
    let (_, raw_signature) = signature.rsplit_once('.').expect("signature");
    let other = URL_SAFE_NO_PAD.encode(product("com.rust.other").to_string());
    let modified = keys.envelope(&format!("{header}.{other}.{raw_signature}"), None);
    assert_eq!(
        verifier.parse(&modified),
        Err(PaymentError::InvalidSignature)
    );
    let uncertified_role = Apples::new(false);
    let fake_test = uncertified_role.jws(&json!({"notificationType":"TEST"}));
    assert_eq!(
        uncertified_role.verifier().parse(&fake_test),
        Err(PaymentError::InvalidSignature)
    );
}

#[test]
fn apple_v2_enforces_leaf_constraints_renewal_environment_and_parse_consistency() {
    let keys = Apples::new(true);
    let verifier = keys.verifier();
    let now = Utc::now().timestamp_millis();

    // 2-certificate x5c chain (root omitted, intermediate chains to pinned root) succeeds.
    let txn_val = product("com.rust.fixture");
    let sign_two_cert = |value: &Value| {
        let chain = [keys.signer.der(), keys.intermediate.der()]
            .map(|certificate| STANDARD.encode(certificate));
        let header = URL_SAFE_NO_PAD.encode(json!({"alg":"ES256","x5c":chain}).to_string());
        let payload = URL_SAFE_NO_PAD.encode(value.to_string());
        let message = format!("{header}.{payload}");
        let mut signer = Signer::new(MessageDigest::sha256(), &keys.signer.key).unwrap();
        let sig =
            EcdsaSig::from_der(&signer.sign_oneshot_to_vec(message.as_bytes()).unwrap()).unwrap();
        let mut raw = sig.r().to_vec_padded(32).unwrap();
        raw.extend(sig.s().to_vec_padded(32).unwrap());
        format!("{message}.{}", URL_SAFE_NO_PAD.encode(raw))
    };
    let two_cert_txn = sign_two_cert(&txn_val);
    let two_cert_env = sign_two_cert(&json!({
        "notificationType": "DID_RENEW",
        "data": {
            "bundleId": "com.rust.fixture",
            "environment": "Sandbox",
            "appAppleId": 48866,
            "signedTransactionInfo": two_cert_txn,
        }
    }));
    let parsed = verifier.parse(&two_cert_env).unwrap().unwrap();
    assert_eq!(parsed.event_type, "renewed");

    // signedRenewalInfo with omitted originalTransactionId is accepted, while cross-environment renewal is ignored.
    let omitted_orig = keys.jws(&json!({"autoRenewStatus": 1, "environment": "Sandbox"}));
    let env_ok = keys.envelope(&keys.jws(&txn_val), Some(&omitted_orig));
    assert_eq!(
        verifier.parse(&env_ok).unwrap().unwrap().auto_renews,
        Some(true)
    );

    let wrong_env = keys.jws(&json!({
        "originalTransactionId": "rust-store-origin",
        "autoRenewStatus": 1,
        "environment": "Production"
    }));
    let env_mismatch = keys.envelope(&keys.jws(&txn_val), Some(&wrong_env));
    assert_eq!(
        verifier.parse(&env_mismatch).unwrap().unwrap().auto_renews,
        None
    );

    // parse() rejects expired DID_RENEW, revoked DID_RENEW, and unexpired EXPIRED.
    let mut expired_txn = product("com.rust.fixture");
    expired_txn["expiresDate"] = json!(now - 60_000);
    assert_eq!(
        verifier
            .parse(&keys.envelope(&keys.jws(&expired_txn), None))
            .unwrap(),
        None
    );

    let mut revoked_txn = product("com.rust.fixture");
    revoked_txn["revocationDate"] = json!(now);
    assert_eq!(
        verifier
            .parse(&keys.envelope(&keys.jws(&revoked_txn), None))
            .unwrap(),
        None
    );

    let unexpired_expired_evt = keys.jws(&json!({
        "notificationType": "EXPIRED",
        "data": {
            "bundleId": "com.rust.fixture",
            "environment": "Sandbox",
            "appAppleId": 48866,
            "signedTransactionInfo": keys.jws(&txn_val),
        }
    }));
    assert_eq!(verifier.parse(&unexpired_expired_evt).unwrap(), None);

    let real_expired_evt = keys.jws(&json!({
        "notificationType": "EXPIRED",
        "data": {
            "bundleId": "com.rust.fixture",
            "environment": "Sandbox",
            "appAppleId": 48866,
            "signedTransactionInfo": keys.jws(&expired_txn),
        }
    }));
    assert_eq!(
        verifier
            .parse(&real_expired_evt)
            .unwrap()
            .unwrap()
            .event_type,
        "expired"
    );

    // Leaf with CA:TRUE (even with APP_STORE_SIGNER OID) is rejected.
    let ca_leaf = Issuer::issue(
        "rust-ca-leaf",
        9,
        Some(&keys.intermediate),
        true,
        Some(APP_STORE_SIGNER),
    );
    let bad_chain =
        [ca_leaf.der(), keys.intermediate.der(), keys.root.der()].map(|cert| STANDARD.encode(cert));
    let header = URL_SAFE_NO_PAD.encode(json!({"alg":"ES256","x5c":bad_chain}).to_string());
    let payload = URL_SAFE_NO_PAD.encode(json!({"notificationType":"TEST"}).to_string());
    let msg = format!("{header}.{payload}");
    let mut signer = Signer::new(MessageDigest::sha256(), &ca_leaf.key).unwrap();
    let sig = EcdsaSig::from_der(&signer.sign_oneshot_to_vec(msg.as_bytes()).unwrap()).unwrap();
    let mut raw = sig.r().to_vec_padded(32).unwrap();
    raw.extend(sig.s().to_vec_padded(32).unwrap());
    let forged = format!("{msg}.{}", URL_SAFE_NO_PAD.encode(raw));
    assert_eq!(verifier.parse(&forged), Err(PaymentError::InvalidSignature));

    // 4-part JWS is rejected upfront.
    assert_eq!(
        verifier.verify_jws("a.b.c.d"),
        Err(PaymentError::InvalidSignature)
    );
}

#[tokio::test]
async fn apple_v2_notification_preserves_optional_auto_renews_when_renewal_info_absent_or_present()
{
    use http::HeaderMap;
    use molecule_api::payments::PaymentProvider;

    use crate::{AppleStore, Config};

    let keys = Apples::new(true);
    let mut store = AppleStore::new(Config::new("rust-receipt-fixture".to_owned())).unwrap();
    store.notifications = Some(keys.verifier());
    let now = Utc::now().timestamp_millis();
    let mut transaction = product("com.rust.fixture");
    transaction["expiresDate"] = json!(now + 60_000);
    let headers = HeaderMap::new();

    let build_body = |id: &str, renewal: Option<&str>| {
        let mut data = json!({
            "bundleId": "com.rust.fixture",
            "environment": "Sandbox",
            "appAppleId": 48866,
            "signedTransactionInfo": keys.jws(&transaction),
        });
        if let Some(renewal) = renewal {
            data["signedRenewalInfo"] = json!(renewal);
        }
        let envelope = keys.jws(&json!({
            "notificationType": "DID_RENEW",
            "notificationUUID": id,
            "signedDate": now,
            "data": data,
        }));
        json!({"signedPayload": envelope}).to_string().into_bytes()
    };

    // Absent signedRenewalInfo preserves auto_renews: None in both parse_notification and verify_notification.
    let absent_body = build_body("rust-v2-no-renewal", None);
    let parsed_absent = store
        .parse_notification(&absent_body)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(parsed_absent.event_type, "renewed");
    assert_eq!(parsed_absent.auto_renews, None);
    let verified_absent = store
        .verify_notification(&headers, &absent_body)
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(
        verified_absent.entitlement,
        NotificationEntitlement::Renew {
            auto_renews: None,
            ..
        }
    ));

    // Unverifiable signedRenewalInfo degrades cleanly to auto_renews: None.
    let invalid_renewal_body = build_body("rust-v2-bad-renewal", Some("rust-forged-renewal"));
    assert_eq!(
        store
            .parse_notification(&invalid_renewal_body)
            .await
            .unwrap()
            .unwrap()
            .auto_renews,
        None
    );
    assert!(matches!(
        store
            .verify_notification(&headers, &invalid_renewal_body)
            .await
            .unwrap()
            .unwrap()
            .entitlement,
        NotificationEntitlement::Renew {
            auto_renews: None,
            ..
        }
    ));

    // Present signedRenewalInfo propagates explicit Some(false) and Some(true).
    let off = keys.jws(&json!({
        "originalTransactionId": "rust-store-origin",
        "environment": "Sandbox",
        "autoRenewStatus": 0
    }));
    let off_body = build_body("rust-v2-autorenew-off", Some(&off));
    assert_eq!(
        store
            .parse_notification(&off_body)
            .await
            .unwrap()
            .unwrap()
            .auto_renews,
        Some(false)
    );
    assert!(matches!(
        store
            .verify_notification(&headers, &off_body)
            .await
            .unwrap()
            .unwrap()
            .entitlement,
        NotificationEntitlement::Renew {
            auto_renews: Some(false),
            ..
        }
    ));

    let on = keys.jws(&json!({
        "originalTransactionId": "rust-store-origin",
        "environment": "Sandbox",
        "autoRenewStatus": 1
    }));
    let on_body = build_body("rust-v2-autorenew-on", Some(&on));
    assert_eq!(
        store
            .parse_notification(&on_body)
            .await
            .unwrap()
            .unwrap()
            .auto_renews,
        Some(true)
    );
    assert!(matches!(
        store
            .verify_notification(&headers, &on_body)
            .await
            .unwrap()
            .unwrap()
            .entitlement,
        NotificationEntitlement::Renew {
            auto_renews: Some(true),
            ..
        }
    ));
}
