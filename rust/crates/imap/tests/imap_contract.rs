use std::time::Duration;

use base64::{Engine, engine::general_purpose::STANDARD};
use molecule_api::secrets::SecretValue;
use molecule_api_imap::{
    HeaderValue, ImapAuth, ImapConfig, ImapError, ListMessagesOptions, TransportSecurity,
    connect_imap, parse_headers,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
};

const HEADERS: &[u8] = b"From: Fixture <rust-from@example.invalid>\r\nTo: rust-to@example.invalid\r\nSubject: Rust fixture\r\nDate: Mon, 07 Dec 2026 10:00:00 +0000\r\nReceived: one\r\n\tcontinued\r\nReceived: two\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=X\r\n\r\n";
const BODY: &[u8] = b"--X\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\nfixture content\r\n--X\r\nContent-Type: application/octet-stream; name=rust-test.bin\r\nContent-Disposition: attachment; filename=rust-test.bin\r\nContent-Transfer-Encoding: base64\r\n\r\nAQID\r\n--X--\r\n";

#[tokio::test]
async fn imap_uid_listing_decodes_mime_and_scopes_mailbox_changes() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        let mut peer = BufReader::new(socket);
        send(&mut peer, b"* OK fixture ready\r\n").await;
        let (tag, login) = command(&mut peer).await;
        assert!(login.starts_with("LOGIN "));
        reply(&mut peer, &tag).await;
        let (tag, _) = expect(&mut peer, "LSUB \"\" \"*\"").await;
        send(&mut peer, b"* LSUB () \"/\" \"INBOX\"\r\n").await;
        reply(&mut peer, &tag).await;
        let (tag, _) = expect(&mut peer, "LIST \"\" \"*\"").await;
        send(
            &mut peer,
            b"* LIST () \"/\" \"INBOX\"\r\n* LIST (\\Sent) \"/\" \"INBOX/Sent\"\r\n",
        )
        .await;
        reply(&mut peer, &tag).await;
        let (tag, _) = expect(&mut peer, "SELECT \"INBOX\"").await;
        send(&mut peer, b"* 3 EXISTS\r\n").await;
        reply(&mut peer, &tag).await;
        let (tag, _) = expect(&mut peer, "UID SEARCH TEXT \"invoice\"").await;
        send(&mut peer, b"* SEARCH 2 9 16\r\n").await;
        reply(&mut peer, &tag).await;
        let (tag, _) = expect(
            &mut peer,
            "UID FETCH 9 (UID FLAGS INTERNALDATE BODYSTRUCTURE BODY.PEEK[HEADER])",
        )
        .await;
        let prefix = format!(
            "* 2 FETCH (UID 9 FLAGS (\\Seen) INTERNALDATE \"07-Dec-2026 10:00:00 +0000\" BODY[HEADER] {{{}}}\r\n",
            HEADERS.len()
        );
        send(&mut peer, prefix.as_bytes()).await;
        send(&mut peer, HEADERS).await;
        send(&mut peer, b")\r\n").await;
        reply(&mut peer, &tag).await;
        let (tag, command) = command(&mut peer).await;
        assert!(command.starts_with("UID FETCH 9 (UID INTERNALDATE RFC822.SIZE BODY.PEEK[]<0."));
        let size = HEADERS.len() + BODY.len();
        let prefix = format!("* 2 FETCH (UID 9 RFC822.SIZE {size} BODY[]<0> {{{size}}}\r\n");
        send(&mut peer, prefix.as_bytes()).await;
        send(&mut peer, HEADERS).await;
        send(&mut peer, BODY).await;
        send(&mut peer, b")\r\n").await;
        reply(&mut peer, &tag).await;
        let (tag, _) = expect(&mut peer, "UID STORE 9 +FLAGS.SILENT (\\Seen)").await;
        reply(&mut peer, &tag).await;
        let (tag, _) = expect(&mut peer, "UID STORE 9 -FLAGS.SILENT (\\Seen)").await;
        reply(&mut peer, &tag).await;
        let (tag, _) = expect(&mut peer, "UID MOVE 9 \"INBOX/Sent\"").await;
        reply(&mut peer, &tag).await;
        let (tag, _) = expect(&mut peer, "CAPABILITY").await;
        send(&mut peer, b"* CAPABILITY IMAP4rev1 MOVE UIDPLUS\r\n").await;
        reply(&mut peer, &tag).await;
        let (tag, _) = expect(&mut peer, "UID STORE 9 +FLAGS.SILENT (\\Deleted)").await;
        reply(&mut peer, &tag).await;
        let (tag, _) = expect(&mut peer, "UID EXPUNGE 9").await;
        reply(&mut peer, &tag).await;
        let (tag, _) = expect(&mut peer, "LOGOUT").await;
        send(&mut peer, b"* BYE fixture complete\r\n").await;
        reply(&mut peer, &tag).await;
    });
    let mut config = ImapConfig::new(
        "127.0.0.1",
        port,
        ImapAuth::Password {
            user: "rust-user".into(),
            password: SecretValue::new("disposable-fixture"),
        },
    );
    config.security = TransportSecurity::LoopbackFixture;
    config.timeout = Duration::from_secs(3);
    let mail = connect_imap(config).await.unwrap();
    assert_eq!(
        mail.fetch_message(9).await,
        Err(ImapError::NoFolderSelected)
    );
    let folders = mail.list_folders().await.unwrap();
    assert_eq!(folders.len(), 2);
    assert!(folders[0].subscribed);
    assert_eq!(folders[1].name, "Sent");
    assert_eq!(folders[1].special_use.as_deref(), Some("\\Sent"));
    let mut list = ListMessagesOptions::new("INBOX");
    list.offset = 1;
    list.limit = 1;
    list.search = Some("invoice".into());
    let page = mail.list_messages(list).await.unwrap();
    assert_eq!(page[0].uid, 9);
    assert_eq!(page[0].flags, ["\\Seen"]);
    assert_eq!(page[0].date, "2026-12-07T10:00:00.000Z");
    let message = mail.fetch_message(9).await.unwrap();
    assert_eq!(message.subject, "Rust fixture");
    assert_eq!(message.from[0].address, "rust-from@example.invalid");
    assert_eq!(
        message.text.as_deref().map(str::trim),
        Some("fixture content")
    );
    assert_eq!(message.attachments[0].content, [1, 2, 3]);
    assert_eq!(
        message.attachments[0].filename.as_deref(),
        Some("rust-test.bin")
    );
    assert_eq!(
        message.headers["received"],
        HeaderValue::Multiple(vec!["one continued".into(), "two".into()])
    );
    mail.mark_read(9).await.unwrap();
    mail.mark_unread(9).await.unwrap();
    mail.move_message(9, "INBOX/Sent").await.unwrap();
    mail.delete_message(9).await.unwrap();
    mail.disconnect().await;
    mail.disconnect().await;
    assert_eq!(mail.list_folders().await, Err(ImapError::NotConnected));
    server.await.unwrap();
}

#[tokio::test]
async fn imap_xoauth2_refusal_is_opaque_and_starttls_refusal_prevents_auth() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        let mut peer = BufReader::new(socket);
        send(&mut peer, b"* OK fixture ready\r\n").await;
        let (tag, _) = expect(&mut peer, "AUTHENTICATE XOAUTH2").await;
        send(&mut peer, b"+\r\n").await;
        let mut line = String::new();
        peer.read_line(&mut line).await.unwrap();
        let expected = b"user=rust-user\x01auth=Bearer disposable-fixture\x01\x01";
        assert!(STANDARD.decode(line.trim_end()).unwrap() == expected);
        send(&mut peer, format!("{tag} NO denied\r\n").as_bytes()).await;

        let (socket, _) = listener.accept().await.unwrap();
        let mut peer = BufReader::new(socket);
        send(&mut peer, b"* OK fixture ready\r\n").await;
        let (tag, _) = expect(&mut peer, "STARTTLS").await;
        send(&mut peer, format!("{tag} NO unavailable\r\n").as_bytes()).await;
        line.clear();
        assert_eq!(peer.read_line(&mut line).await.unwrap(), 0);
    });
    let auth = || ImapAuth::OAuth2 {
        user: "rust-user".into(),
        access_token: SecretValue::new("disposable-fixture"),
    };
    let mut config = ImapConfig::new("127.0.0.1", port, auth());
    config.security = TransportSecurity::LoopbackFixture;
    assert!(matches!(
        connect_imap(config).await,
        Err(ImapError::AuthFailed)
    ));
    let config = ImapConfig::new("127.0.0.1", port, auth());
    assert!(matches!(
        connect_imap(config).await,
        Err(ImapError::ConnectionFailed)
    ));
    server.await.unwrap();
}

#[test]
fn imap_header_parser_unfolds_repeats_and_preserves_internal_spacing() {
    let headers =
        parse_headers(b"X-Rust: keep  spaces\r\n line two\r\nX-Rust: another\r\nWrong line\r\n");
    assert_eq!(
        headers["x-rust"],
        HeaderValue::Multiple(vec!["keep  spaces line two".into(), "another".into()]),
    );
}

async fn send(peer: &mut BufReader<TcpStream>, bytes: &[u8]) {
    peer.write_all(bytes).await.unwrap();
    peer.flush().await.unwrap();
}

async fn command(peer: &mut BufReader<TcpStream>) -> (String, String) {
    let mut line = String::new();
    assert!(peer.read_line(&mut line).await.unwrap() > 0);
    let (tag, command) = line.trim_end().split_once(' ').unwrap();
    (tag.into(), command.into())
}

async fn expect(peer: &mut BufReader<TcpStream>, wanted: &str) -> (String, String) {
    let (tag, got) = command(peer).await;
    assert_eq!(got, wanted);
    (tag, got)
}

async fn reply(peer: &mut BufReader<TcpStream>, tag: &str) {
    send(peer, format!("{tag} OK complete\r\n").as_bytes()).await;
}
