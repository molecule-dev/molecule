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
        "originalTransactionId":"rust-store-origin", "transactionId":"rust-store-renewal", "expiresDate":1796688000000_i64,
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
        NotificationEntitlement::Renew { product_id: Some(id), auto_renews: true, .. }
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
