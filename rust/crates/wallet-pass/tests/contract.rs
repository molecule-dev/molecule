use std::{
    io::{Cursor, Read},
    sync::Arc,
};

use async_trait::async_trait;
use axum::{
    Router,
    body::{Body, to_bytes},
    extract::OriginalUri,
    routing::get,
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use http::{Request, StatusCode, header};
use molecule_api::secrets::SecretValue;
use molecule_api_wallet_pass::{
    ApplePassAssets, ApplePassBarcode, ApplePassBarcodeFormat, ApplePassCertificates,
    ApplePassData, ApplePassHandler, ApplePassIssue, ApplePassResolver, ApplePassStyle,
    ApplePassStyleFields, GooglePassHandler, GooglePassIssue, GooglePassResolver,
    GoogleWalletClass, GoogleWalletObject, GoogleWalletPassType, GoogleWalletServiceAccount,
    WalletError, create_apple_pass, create_google_wallet_jwt,
};
use openssl::{
    asn1::Asn1Time,
    hash::MessageDigest,
    pkcs7::{Pkcs7, Pkcs7Flags},
    pkey::{PKey, Private},
    rsa::Rsa,
    sign::Verifier,
    stack::Stack,
    x509::{X509, X509NameBuilder, extension::BasicConstraints, store::X509StoreBuilder},
};
use serde_json::{Value, json};
use sha1::{Digest, Sha1};
use tower::ServiceExt;
use zip::ZipArchive;

#[test]
fn apple_pass_contains_passkit_layout_hashes_and_a_verifiable_detached_chain() {
    let (mut certificates, intermediate, key) = certificate_fixture();
    let mut data = pass_data();
    data.extra
        .insert("backgroundColor".into(), json!("rgb(1, 2, 3)"));
    let assets = ApplePassAssets::from([
        ("icon.png".into(), vec![11, 22, 33]),
        ("fr.lproj/été.strings".into(), b"fixture asset".to_vec()),
    ]);
    let package = create_apple_pass(&data, &certificates, &assets).unwrap();
    let mut zip = ZipArchive::new(Cursor::new(package)).unwrap();
    assert_eq!(zip.len(), 5);
    let pass_json = read_zip(&mut zip, "pass.json");
    let pass: Value = serde_json::from_slice(&pass_json).unwrap();
    assert_eq!(pass["formatVersion"], 1);
    assert_eq!(pass["teamIdentifier"], "ABCDE12345");
    assert_eq!(pass["barcodes"][0]["format"], "PKBarcodeFormatQR");
    assert_eq!(pass["backgroundColor"], "rgb(1, 2, 3)");
    assert!(pass["eventTicket"].is_object());

    let manifest = read_zip(&mut zip, "manifest.json");
    let hashes: Value = serde_json::from_slice(&manifest).unwrap();
    assert_eq!(hashes.as_object().unwrap().len(), 3);
    assert_eq!(hashes["pass.json"], hex::encode(Sha1::digest(pass_json)));
    assert_eq!(hashes["icon.png"], hex::encode(Sha1::digest([11, 22, 33])));
    assert_eq!(
        hashes["fr.lproj/été.strings"],
        hex::encode(Sha1::digest(b"fixture asset"))
    );
    assert_eq!(read_zip(&mut zip, "fr.lproj/été.strings"), b"fixture asset");

    let signature = Pkcs7::from_der(&read_zip(&mut zip, "signature")).unwrap();
    assert_eq!(signature.signed().unwrap().certificates().unwrap().len(), 2);
    let mut trust = X509StoreBuilder::new().unwrap();
    trust.add_cert(intermediate).unwrap();
    signature
        .verify(
            &Stack::new().unwrap(),
            &trust.build(),
            Some(&manifest),
            None,
            Pkcs7Flags::BINARY,
        )
        .unwrap();

    for name in ["../outside", "pass.json", "manifest.json", "signature"] {
        let invalid_assets = ApplePassAssets::from([(name.into(), vec![1])]);
        assert!(matches!(
            create_apple_pass(&data, &certificates, &invalid_assets),
            Err(WalletError::InvalidAsset)
        ));
    }

    let encryption_material = b"local disposable fixture";
    certificates.signer_key_pem = SecretValue::new(
        String::from_utf8(
            key.private_key_to_pem_pkcs8_passphrase(
                openssl::symm::Cipher::aes_256_cbc(),
                encryption_material,
            )
            .unwrap(),
        )
        .unwrap(),
    );
    assert!(matches!(
        create_apple_pass(&data, &certificates, &assets),
        Err(WalletError::InvalidSignerKey)
    ));
    certificates.password = Some(SecretValue::new(
        std::str::from_utf8(encryption_material).unwrap(),
    ));
    assert!(create_apple_pass(&data, &certificates, &assets).is_ok());
}

#[test]
fn google_wallet_jwt_uses_rs256_for_every_pass_type_and_keeps_vendor_fields() {
    let key = PKey::from_rsa(Rsa::generate(2048).unwrap()).unwrap();
    let data = google_issue(&key);
    for (style, stem) in [
        (GoogleWalletPassType::EventTicket, "eventTicket"),
        (GoogleWalletPassType::Offer, "offer"),
        (GoogleWalletPassType::Coupon, "offer"),
        (GoogleWalletPassType::Loyalty, "loyalty"),
        (GoogleWalletPassType::GiftCard, "giftCard"),
        (GoogleWalletPassType::Flight, "flight"),
        (GoogleWalletPassType::Transit, "transit"),
        (GoogleWalletPassType::Generic, "generic"),
    ] {
        let token = create_google_wallet_jwt(
            &data.class,
            &data.object,
            &data.service_account,
            None,
            style,
        )
        .unwrap();
        let payload = verify_google(&token, &key);
        assert_eq!(payload["iss"], "rust-fixture@example.invalid");
        assert_eq!(payload["aud"], "google");
        assert_eq!(payload["typ"], "savetowallet");
        assert!(payload["iat"].is_i64());
        assert_eq!(payload["origins"], json!(["https://wallet.google"]));
        assert_eq!(
            payload["payload"][format!("{stem}Classes")][0]["title"],
            "Fixture"
        );
        assert_eq!(
            payload["payload"][format!("{stem}Objects")][0]["classId"],
            "fixture.class"
        );
    }
}

#[tokio::test]
async fn wallet_axum_delivery_preserves_mime_attachment_error_and_redirect_contracts() {
    let certificates = certificate_fixture().0;
    let key = PKey::from_rsa(Rsa::generate(2048).unwrap()).unwrap();
    let resolver = Arc::new(FixtureResolver { certificates, key });
    let apple = Arc::new(ApplePassHandler::new(
        resolver.clone(),
        Some(Arc::new(|id| format!("receipt-{id}\"\\\t.pkpass"))),
    ));
    let google = Arc::new(GooglePassHandler::new(resolver.clone()));
    let app = Router::new()
        .route(
            "/wallet/apple/{id}",
            get(move |OriginalUri(uri): OriginalUri| {
                let apple = apple.clone();
                async move {
                    apple
                        .handle(uri.path().rsplit('/').next())
                        .await
                        .unwrap()
                        .map(Body::from)
                }
            }),
        )
        .route(
            "/wallet/google/{id}",
            get(move |OriginalUri(uri): OriginalUri| {
                let google = google.clone();
                async move {
                    google
                        .handle(uri.path().rsplit('/').next())
                        .await
                        .unwrap()
                        .map(Body::from)
                }
            }),
        );
    let receive = |path| {
        app.clone()
            .oneshot(Request::builder().uri(path).body(Body::empty()).unwrap())
    };
    let response = receive("/wallet/apple/rust%2Dissue").await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response.headers()[header::CONTENT_TYPE],
        "application/vnd.apple.pkpass"
    );
    assert_eq!(
        response.headers()[header::CONTENT_DISPOSITION],
        "attachment; filename=\"receipt-rust-issue___.pkpass\""
    );
    let length: usize = response.headers()[header::CONTENT_LENGTH]
        .to_str()
        .unwrap()
        .parse()
        .unwrap();
    let bytes = to_bytes(response.into_body(), 250_000).await.unwrap();
    assert_eq!(bytes.len(), length);
    assert!(bytes.starts_with(b"PK"));

    let response = receive("/wallet/google/rust-issue").await.unwrap();
    assert_eq!(response.status(), StatusCode::FOUND);
    let location = response.headers().get(header::LOCATION).unwrap();
    assert!(location.is_sensitive());
    let jwt = location
        .to_str()
        .unwrap()
        .strip_prefix("https://pay.google.com/gp/v/save/")
        .unwrap();
    assert_eq!(
        verify_google(jwt, &resolver.key)["origins"],
        json!(["https://fixture.example"])
    );
    let response = receive("/wallet/apple/missing").await.unwrap();
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    let bytes = to_bytes(response.into_body(), 10_000).await.unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&bytes).unwrap(),
        json!({"error": "Pass not found."})
    );
    let response = GooglePassHandler::new(resolver).handle(None).await.unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
}

struct FixtureResolver {
    certificates: ApplePassCertificates,
    key: PKey<Private>,
}

#[async_trait]
impl ApplePassResolver for FixtureResolver {
    async fn resolve(&self, id: &str) -> Result<Option<ApplePassIssue>, WalletError> {
        Ok((id == "rust-issue").then(|| ApplePassIssue {
            data: pass_data(),
            certificates: ApplePassCertificates {
                signer_cert_pem: self.certificates.signer_cert_pem.clone(),
                signer_key_pem: SecretValue::new(self.certificates.signer_key_pem.expose()),
                wwdr_cert_pem: self.certificates.wwdr_cert_pem.clone(),
                password: None,
            },
            assets: ApplePassAssets::new(),
        }))
    }
}

#[async_trait]
impl GooglePassResolver for FixtureResolver {
    async fn resolve(&self, id: &str) -> Result<Option<GooglePassIssue>, WalletError> {
        Ok((id == "rust-issue").then(|| google_issue(&self.key)))
    }
}

fn read_zip(zip: &mut ZipArchive<Cursor<Vec<u8>>>, name: &str) -> Vec<u8> {
    let mut bytes = Vec::new();
    zip.by_name(name).unwrap().read_to_end(&mut bytes).unwrap();
    bytes
}

fn pass_data() -> ApplePassData {
    ApplePassData {
        pass_type_identifier: "pass.example.rust".into(),
        team_identifier: "ABCDE12345".into(),
        serial_number: "rust-fixture".into(),
        organization_name: "Fixture".into(),
        description: "Fixture pass".into(),
        style: ApplePassStyle::EventTicket(ApplePassStyleFields::default()),
        barcodes: Some(vec![ApplePassBarcode {
            format: ApplePassBarcodeFormat::Qr,
            message: "rust-fixture".into(),
            message_encoding: "utf-8".into(),
            alt_text: None,
        }]),
        barcode: None,
        extra: Default::default(),
    }
}

fn google_issue(key: &PKey<Private>) -> GooglePassIssue {
    GooglePassIssue {
        class: GoogleWalletClass {
            id: "fixture.class".into(),
            extra: serde_json::from_value(json!({"title": "Fixture"})).unwrap(),
        },
        object: GoogleWalletObject {
            id: "fixture.object".into(),
            class_id: "fixture.class".into(),
            extra: Default::default(),
        },
        service_account: GoogleWalletServiceAccount {
            client_email: "rust-fixture@example.invalid".into(),
            private_key: SecretValue::new(
                String::from_utf8(key.private_key_to_pem_pkcs8().unwrap()).unwrap(),
            ),
        },
        origins: Some(vec!["https://fixture.example".into()]),
        pass_type: GoogleWalletPassType::Generic,
    }
}

fn verify_google(token: &str, key: &PKey<Private>) -> Value {
    let (message, signature) = token.rsplit_once('.').unwrap();
    let mut verifier = Verifier::new(MessageDigest::sha256(), key).unwrap();
    assert!(
        verifier
            .verify_oneshot(
                &URL_SAFE_NO_PAD.decode(signature).unwrap(),
                message.as_bytes()
            )
            .unwrap()
    );
    assert!(!token.contains('='));
    let (header, payload) = message.split_once('.').unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&URL_SAFE_NO_PAD.decode(header).unwrap()).unwrap(),
        json!({"alg": "RS256", "typ": "JWT"})
    );
    serde_json::from_slice(&URL_SAFE_NO_PAD.decode(payload).unwrap()).unwrap()
}

fn certificate_fixture() -> (ApplePassCertificates, X509, PKey<Private>) {
    let parent_key = PKey::from_rsa(Rsa::generate(2048).unwrap()).unwrap();
    let intermediate = certificate("Rust Test Intermediate", 1, &parent_key, None);
    let key = PKey::from_rsa(Rsa::generate(2048).unwrap()).unwrap();
    let cert = certificate(
        "Rust Wallet Leaf",
        2,
        &key,
        Some((&intermediate, &parent_key)),
    );
    let bundle = ApplePassCertificates {
        signer_cert_pem: String::from_utf8(cert.to_pem().unwrap()).unwrap(),
        signer_key_pem: SecretValue::new(
            String::from_utf8(key.private_key_to_pem_pkcs8().unwrap()).unwrap(),
        ),
        wwdr_cert_pem: String::from_utf8(intermediate.to_pem().unwrap()).unwrap(),
        password: None,
    };
    (bundle, intermediate, key)
}

fn certificate(
    name: &str,
    serial: u32,
    key: &PKey<Private>,
    parent: Option<(&X509, &PKey<Private>)>,
) -> X509 {
    let mut dn = X509NameBuilder::new().unwrap();
    dn.append_entry_by_text("CN", name).unwrap();
    let dn = dn.build();
    let mut cert = X509::builder().unwrap();
    cert.set_version(2).unwrap();
    cert.set_serial_number(
        &openssl::bn::BigNum::from_u32(serial)
            .unwrap()
            .to_asn1_integer()
            .unwrap(),
    )
    .unwrap();
    cert.set_subject_name(&dn).unwrap();
    match parent {
        Some((issuer, _)) => cert.set_issuer_name(issuer.subject_name()).unwrap(),
        None => {
            cert.set_issuer_name(&dn).unwrap();
            cert.append_extension(BasicConstraints::new().critical().ca().build().unwrap())
                .unwrap();
        }
    }
    cert.set_pubkey(key).unwrap();
    cert.set_not_before(&Asn1Time::days_from_now(0).unwrap())
        .unwrap();
    cert.set_not_after(&Asn1Time::days_from_now(1).unwrap())
        .unwrap();
    cert.sign(
        parent.map_or(key, |(_, issuer_key)| issuer_key),
        MessageDigest::sha256(),
    )
    .unwrap();
    cert.build()
}
