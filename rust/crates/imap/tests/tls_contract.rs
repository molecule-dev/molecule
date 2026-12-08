use std::{sync::Arc, time::Duration};

use molecule_api::secrets::SecretValue;
use molecule_api_imap::{ImapAuth, ImapConfig, TransportSecurity, connect_imap};
use openssl::{
    asn1::Asn1Time,
    bn::BigNum,
    hash::MessageDigest,
    pkey::{PKey, Private},
    rsa::Rsa,
    x509::{
        X509, X509NameBuilder,
        extension::{BasicConstraints, KeyUsage, SubjectAlternativeName},
    },
};
use rustls::{
    ServerConfig,
    pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
};
use tokio_rustls::TlsAcceptor;

#[tokio::test]
async fn imap_authenticates_only_inside_implicit_tls_and_starttls() {
    let root_key = PKey::from_rsa(Rsa::generate(2048).unwrap()).unwrap();
    let key = PKey::from_rsa(Rsa::generate(2048).unwrap()).unwrap();
    let root = cert("Rust Fixture IMAP Root", &root_key, None);
    let leaf = cert("localhost", &key, Some((&root, &root_key)));
    let root = CertificateDer::from(root.to_der().unwrap());
    let leaf = CertificateDer::from(leaf.to_der().unwrap());
    let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(
        key.private_key_to_pkcs8().unwrap(),
    ));
    let server_config = ServerConfig::builder_with_provider(Arc::new(
        rustls::crypto::aws_lc_rs::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .unwrap()
    .with_no_client_auth()
    .with_single_cert(vec![leaf], key)
    .unwrap();
    let acceptor = TlsAcceptor::from(Arc::new(server_config));

    for security in [TransportSecurity::ImplicitTls, TransportSecurity::StartTls] {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let acceptor = acceptor.clone();
        let server = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let socket = if security == TransportSecurity::StartTls {
                let mut peek = BufReader::new(socket);
                peek.write_all(b"* OK fixture cleartext\r\n").await.unwrap();
                let mut request = String::new();
                peek.read_line(&mut request).await.unwrap();
                let (tag, command) = request.trim_end().split_once(' ').unwrap();
                assert_eq!(command, "STARTTLS");
                peek.write_all(format!("{tag} OK start TLS\r\n").as_bytes())
                    .await
                    .unwrap();
                assert!(peek.buffer().is_empty());
                peek.into_inner()
            } else {
                socket
            };
            let mut peer = BufReader::new(acceptor.accept(socket).await.unwrap());
            if security == TransportSecurity::ImplicitTls {
                peer.write_all(b"* OK fixture secured\r\n").await.unwrap();
            }
            let mut request = String::new();
            peer.read_line(&mut request).await.unwrap();
            let (tag, command) = request.trim_end().split_once(' ').unwrap();
            assert!(command.starts_with("LOGIN "));
            peer.write_all(format!("{tag} OK authenticated\r\n").as_bytes())
                .await
                .unwrap();
            request.clear();
            peer.read_line(&mut request).await.unwrap();
            let (tag, command) = request.trim_end().split_once(' ').unwrap();
            assert_eq!(command, "LOGOUT");
            peer.write_all(format!("* BYE\r\n{tag} OK complete\r\n").as_bytes())
                .await
                .unwrap();
        });
        let mut config = ImapConfig::new(
            "127.0.0.1",
            port,
            ImapAuth::Password {
                user: "rust-fixture".into(),
                password: SecretValue::new("disposable-fixture"),
            },
        );
        config.security = security;
        config.timeout = Duration::from_secs(5);
        config.extra_trust_roots.push(root.clone());
        let client = connect_imap(config).await.unwrap();
        client.disconnect().await;
        server.await.unwrap();
    }
}

fn cert(name: &str, key: &PKey<Private>, issuer: Option<(&X509, &PKey<Private>)>) -> X509 {
    let mut dn = X509NameBuilder::new().unwrap();
    dn.append_entry_by_text("CN", name).unwrap();
    let dn = dn.build();
    let mut builder = X509::builder().unwrap();
    builder.set_version(2).unwrap();
    let serial = BigNum::from_u32(if issuer.is_none() { 1 } else { 2 })
        .unwrap()
        .to_asn1_integer()
        .unwrap();
    builder.set_serial_number(&serial).unwrap();
    builder.set_subject_name(&dn).unwrap();
    builder.set_pubkey(key).unwrap();
    builder
        .set_not_before(&Asn1Time::days_from_now(0).unwrap())
        .unwrap();
    builder
        .set_not_after(&Asn1Time::days_from_now(1).unwrap())
        .unwrap();
    let signing_key = if let Some((parent, parent_key)) = issuer {
        builder.set_issuer_name(parent.subject_name()).unwrap();
        let san = SubjectAlternativeName::new()
            .ip("127.0.0.1")
            .build(&builder.x509v3_context(Some(parent.as_ref()), None))
            .unwrap();
        builder.append_extension(san).unwrap();
        parent_key
    } else {
        builder.set_issuer_name(&dn).unwrap();
        builder
            .append_extension(BasicConstraints::new().critical().ca().build().unwrap())
            .unwrap();
        builder
            .append_extension(KeyUsage::new().key_cert_sign().crl_sign().build().unwrap())
            .unwrap();
        key
    };
    builder.sign(signing_key, MessageDigest::sha256()).unwrap();
    builder.build()
}
