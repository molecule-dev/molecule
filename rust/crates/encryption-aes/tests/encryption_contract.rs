use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::Arc;

use molecule_api::bond::Registry;
use molecule_api::encryption::{
    ENCRYPTED_STREAM_FORMAT, ENCRYPTION, EncryptionError, EncryptionProvider, StreamError,
    StreamOptions,
};
use molecule_api::secrets::{Definitions, SecretValue};
use molecule_encryption_aes::{Aes, Config, HEADER_BYTES, MIN_CHUNK_BYTES, register_secrets};
use serde_json::{Value, json};

fn fixture_key(byte: u8) -> SecretValue {
    SecretValue::new(hex::encode([byte; 32]))
}

#[tokio::test]
async fn field_context_rotation_hashing_and_registry_contract() {
    let registry = Registry::default();
    assert!(registry.get(ENCRYPTION).is_none());
    let old = fixture_key(0x10);
    let next = fixture_key(0x20);
    let reserved = fixture_key(0x30);
    let aes = Arc::new(
        Aes::new(Config {
            prior_keys: vec![(3, reserved)],
            ..Config::new(old.clone())
        })
        .unwrap(),
    );
    registry.bond(ENCRYPTION, aes.clone());
    let provider = registry.require(ENCRYPTION).unwrap();
    let data = "rust-journal 🧩";
    let before = provider.encrypt(data, Some("rust-owner")).await.unwrap();
    assert!(before.starts_with("v1:"));
    let pieces = before.split(':').map(str::len).collect::<Vec<_>>();
    assert_eq!(&pieces[..3], &[2, 24, 32]);
    assert_ne!(
        before,
        provider.encrypt(data, Some("rust-owner")).await.unwrap()
    );
    assert_eq!(
        provider.decrypt(&before, Some("rust-other")).await,
        Err(EncryptionError::Authentication)
    );
    assert_eq!(
        provider.decrypt("v1:invalid:data:bad", None).await,
        Err(EncryptionError::InvalidCiphertext)
    );
    assert_eq!(
        provider.rotate_key(&next, &old).await,
        Err(EncryptionError::WrongOldKey)
    );
    provider.rotate_key(&old, &next).await.unwrap();
    let after = provider.encrypt(data, None).await.unwrap();
    assert!(after.starts_with("v4:"));
    assert_eq!(
        provider.decrypt(&before, Some("rust-owner")).await.unwrap(),
        data
    );
    assert_eq!(aes.prune_key_versions(&[3]).unwrap(), vec![1]);
    assert_eq!(
        provider.decrypt(&before, Some("rust-owner")).await,
        Err(EncryptionError::UnknownVersion(1))
    );
    assert_eq!(provider.decrypt(&after, None).await.unwrap(), data);
    assert_eq!(
        provider.hash("abc").await.unwrap(),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
    assert!(
        provider
            .verify("abc", &provider.hash("abc").await.unwrap())
            .await
            .unwrap()
    );
    assert!(!provider.verify("abc", &"é".repeat(64)).await.unwrap());
    assert!(provider.stream().is_some());
    let definitions = Definitions::default();
    register_secrets(&definitions);
    assert!(definitions.get("ENCRYPTION_KEY").unwrap().required);
    assert!(matches!(
        Aes::new(Config::new(SecretValue::new("invalid"))),
        Err(EncryptionError::InvalidKey)
    ));
    assert!(matches!(
        Aes::new(Config {
            prior_keys: vec![(1, old)],
            ..Config::new(next)
        }),
        Err(EncryptionError::DuplicateVersion)
    ));
}

async fn encoded(aes: &Aes, mut plaintext: &[u8], context: Option<&str>) -> Vec<u8> {
    let mut output = Vec::new();
    aes.stream()
        .unwrap()
        .encrypt_stream(
            &mut plaintext,
            &mut output,
            StreamOptions {
                context,
                chunk_bytes: Some(MIN_CHUNK_BYTES),
            },
        )
        .await
        .unwrap();
    output
}

async fn decoded(
    aes: &Aes,
    mut ciphertext: &[u8],
    context: Option<&str>,
) -> Result<Vec<u8>, StreamError> {
    let mut output = Vec::new();
    aes.stream()
        .unwrap()
        .decrypt_stream(&mut ciphertext, &mut output, context)
        .await?;
    Ok(output)
}

#[tokio::test]
async fn stream_authenticates_the_header_context_and_last_record() {
    assert_eq!(ENCRYPTED_STREAM_FORMAT, "mol-aead-chunked-v2");
    let aes = Aes::new(Config::new(fixture_key(1))).unwrap();
    let plaintext = vec![b'x'; MIN_CHUNK_BYTES * 2];
    let ciphertext = encoded(&aes, &plaintext, Some("rust-backup")).await;
    assert_eq!(&ciphertext[..8], b"MOLAEAD2");
    assert_eq!(ciphertext.len(), HEADER_BYTES + plaintext.len() + 16 * 3);
    assert_ne!(
        ciphertext,
        encoded(&aes, &plaintext, Some("rust-backup")).await
    );
    assert_eq!(
        decoded(&aes, &ciphertext, Some("rust-backup"))
            .await
            .unwrap(),
        plaintext
    );
    assert_eq!(
        decoded(&aes, &ciphertext, None).await,
        Err(StreamError::Auth)
    );
    assert_eq!(
        decoded(
            &aes,
            &ciphertext[..ciphertext.len() - 16],
            Some("rust-backup")
        )
        .await,
        Err(StreamError::Truncated)
    );
    assert_eq!(
        decoded(&aes, &ciphertext[..HEADER_BYTES - 1], None).await,
        Err(StreamError::BadHeader)
    );
    let mut tampered = ciphertext.clone();
    tampered[HEADER_BYTES] ^= 1;
    let mut input = tampered.as_slice();
    let mut observed = Vec::new();
    assert_eq!(
        aes.stream()
            .unwrap()
            .decrypt_stream(&mut input, &mut observed, Some("rust-backup"))
            .await,
        Err(StreamError::Auth)
    );
    assert!(observed.is_empty());
    let wrong = Aes::new(Config::new(fixture_key(2))).unwrap();
    assert_eq!(
        decoded(&wrong, &ciphertext, Some("rust-backup")).await,
        Err(StreamError::UnknownKey)
    );
    let wrong = Aes::new(Config {
        version: 2,
        ..Config::new(fixture_key(1))
    })
    .unwrap();
    assert_eq!(
        decoded(&wrong, &ciphertext, Some("rust-backup")).await,
        Err(StreamError::UnknownKeyVersion)
    );
    assert_eq!(
        decoded(&aes, &encoded(&aes, b"", None).await, None)
            .await
            .unwrap(),
        b""
    );
}

#[tokio::test]
async fn typescript_and_rust_read_each_others_field_and_stream_ciphertext() {
    let version = 3;
    let key = fixture_key(3);
    let aes = Aes::new(Config {
        version,
        ..Config::new(key.clone())
    })
    .unwrap();
    let context = "rust-interoperability 🧩";
    let text = "rust-node-🧩\n".repeat(470);
    let field = aes.encrypt(&text, Some(context)).await.unwrap();
    let stream = encoded(&aes, text.as_bytes(), Some(context)).await;
    let input = json!({"key":key.expose(),"version":version,"chunkBytes":MIN_CHUNK_BYTES,"field":field,"stream":hex::encode(stream),"text":text,"context":context});
    let result = node_fixture("node-fixture.mjs", &input);
    assert_eq!(result["openedField"], text);
    assert_eq!(result["openedStream"], text);
    assert_eq!(
        aes.decrypt(result["nodeField"].as_str().unwrap(), Some(context))
            .await
            .unwrap(),
        text
    );
    assert_eq!(
        decoded(
            &aes,
            &hex::decode(result["nodeStream"].as_str().unwrap()).unwrap(),
            Some(context)
        )
        .await
        .unwrap(),
        text.as_bytes()
    );
}

fn node_fixture(file: &str, input: &Value) -> Value {
    let file = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join(file);
    let mut child = Command::new("node")
        .arg(file)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(input.to_string().as_bytes())
        .unwrap();
    let result = child.wait_with_output().unwrap();
    assert!(result.status.success());
    serde_json::from_slice(&result.stdout).unwrap()
}

#[tokio::test]
async fn webcrypto_and_rust_exchange_context_bound_fields_and_rotated_keys() {
    let old = fixture_key(1);
    let new = fixture_key(2);
    let reserved = fixture_key(3);
    let provider = Aes::webcrypto(old.clone(), None, vec![(3, reserved.clone())]).unwrap();
    let text = "\u{feff}rust-Web Crypto 🧩";
    let expected = "rust-Web Crypto 🧩";
    let context = "rust-field-owner 雪";
    let ciphertext = provider.encrypt(text, Some(context)).await.unwrap();
    assert!(ciphertext.starts_with("v1:"));
    let result = node_fixture(
        "webcrypto-fixture.mjs",
        &json!({
            "key":old.expose(),"next":new.expose(),"reserved":reserved.expose(),
            "ciphertext":ciphertext,"text":text,"context":context
        }),
    );
    assert_eq!(result["opened"], expected);
    assert_eq!(result["digest"], provider.hash(text).await.unwrap());
    assert_eq!(result["verify"], true);
    assert_eq!(result["oldOpenedAfterRotation"], expected);
    let node_before = result["ciphertext"].as_str().unwrap();
    let node_after = result["rotated"].as_str().unwrap();
    assert!(node_after.starts_with("v4:"));
    assert_eq!(
        provider.decrypt(node_before, Some(context)).await.unwrap(),
        expected,
    );
    assert_eq!(
        provider.decrypt(node_after, Some(context)).await,
        Err(EncryptionError::UnknownVersion(4))
    );
    assert_eq!(
        provider.decrypt(node_before, None).await,
        Err(EncryptionError::Authentication)
    );
    provider.rotate_key(&old, &new).await.unwrap();
    assert_eq!(
        provider.decrypt(node_after, Some(context)).await.unwrap(),
        expected
    );
    assert_eq!(
        provider.decrypt(node_before, Some(context)).await.unwrap(),
        expected
    );
    assert!(provider.stream().is_none());
}

#[tokio::test]
async fn webcrypto_rejects_duplicate_versions_and_noncanonical_field_bytes() {
    let key = fixture_key(1);
    assert!(matches!(
        Aes::webcrypto(key.clone(), None, vec![(2, key.clone()), (2, key.clone())]),
        Err(EncryptionError::DuplicateVersion)
    ));
    let provider = Aes::webcrypto(key.clone(), Some(u16::MAX), vec![]).unwrap();
    assert_eq!(
        provider.rotate_key(&key, &fixture_key(2)).await,
        Err(EncryptionError::VersionExhausted)
    );
    let ciphertext = provider.encrypt("z", None).await.unwrap();
    let (prefix, body) = ciphertext.rsplit_once(':').unwrap();
    assert_eq!(body.len(), 2);
    assert_eq!(
        provider.decrypt(&format!("{prefix}:AB"), None).await,
        Err(EncryptionError::InvalidCiphertext)
    );
    assert_eq!(
        provider
            .decrypt(&ciphertext.replacen("v65535", "v065535", 1), None)
            .await,
        Err(EncryptionError::InvalidCiphertext)
    );
}

#[tokio::test]
#[ignore = "requires a configured ENCRYPTION_KEY"]
async fn configured_aes_key_authenticates_both_molecule_wire_formats() {
    let aes = Aes::from_environment().expect("configured AES provider must load");
    let text = "rust-configured-encryption-check";
    let context = "rust-configured-encryption";
    let ciphertext = aes
        .encrypt(text, Some(context))
        .await
        .expect("field encryption");
    assert!(matches!(aes.decrypt(&ciphertext, Some(context)).await, Ok(value) if value == text));
    assert!(matches!(
        aes.decrypt(&ciphertext, None).await,
        Err(EncryptionError::Authentication)
    ));
    let stream = encoded(&aes, text.as_bytes(), Some(context)).await;
    assert!(
        matches!(decoded(&aes, &stream, Some(context)).await, Ok(value) if value == text.as_bytes())
    );
}
