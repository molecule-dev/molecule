use std::time::Duration;

use base64::{Engine, engine::general_purpose::STANDARD};
use chrono::{TimeZone, Utc};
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

#[tokio::test]
async fn imap_handles_since_utf8_search_html_inline_cid_and_error_codes() {
    assert_eq!(ImapError::AuthFailed.code(), "auth-failed");
    assert_eq!(ImapError::ConnectionFailed.code(), "connection-failed");
    assert_eq!(ImapError::FolderNotFound.code(), "folder-not-found");
    assert_eq!(ImapError::MessageNotFound.code(), "message-not-found");
    assert_eq!(ImapError::NotConnected.code(), "not-connected");
    assert_eq!(ImapError::NoFolderSelected.code(), "no-folder-selected");
    assert_eq!(ImapError::ProtocolError.code(), "protocol-error");

    const RICH_HEADERS: &[u8] = b"From: Sender <s@example.invalid>\r\nTo: Recv <r@example.invalid>\r\nCc: Copy <c@example.invalid>\r\nSubject:   Trimmed Subject  \r\nDate: Mon, 07 Dec 2026 10:00:00 +0000\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=OUTER\r\n\r\n";
    const RICH_BODY: &[u8] = concat!(
        "--OUTER\r\n",
        "Content-Type: multipart/alternative; boundary=ALT\r\n\r\n",
        "--ALT\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\nPlain text\r\n",
        "--ALT\r\nContent-Type: text/html; charset=UTF-8\r\n\r\n<p>HTML</p>\r\n",
        "--ALT--\r\n",
        "--OUTER\r\n",
        "Content-Type: IMAGE/PNG\r\n",
        "Content-ID: <logo@example.invalid>\r\n",
        "Content-Transfer-Encoding: base64\r\n\r\n",
        "iVBORw==\r\n",
        "--OUTER\r\n",
        "Content-Type: APPLICATION/PDF; name=doc.pdf\r\n",
        "Content-Disposition: attachment; filename=doc.pdf\r\n",
        "Content-ID: <attach@example.invalid>\r\n",
        "Content-Transfer-Encoding: base64\r\n\r\n",
        "JVBERg==\r\n",
        "--OUTER--\r\n",
    )
    .as_bytes();

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        let mut peer = BufReader::new(socket);
        send(&mut peer, b"* OK fixture ready\r\n").await;
        let (tag, _) = command(&mut peer).await;
        reply(&mut peer, &tag).await;

        // Selecting missing folder returns NO -> FolderNotFound.
        let (tag, _) = expect(&mut peer, "SELECT \"Missing\"").await;
        send(
            &mut peer,
            format!("{tag} NO [NONEXISTENT] no such mailbox\r\n").as_bytes(),
        )
        .await;

        // list_messages selects INBOX and runs UTF-8 SINCE+TEXT search.
        let (tag, _) = expect(&mut peer, "SELECT \"INBOX\"").await;
        reply(&mut peer, &tag).await;
        let (tag, _) = expect(
            &mut peer,
            "UID SEARCH CHARSET UTF-8 SINCE 01-Dec-2026 TEXT \"café\"",
        )
        .await;
        send(&mut peer, b"* SEARCH 10 20\r\n").await;
        reply(&mut peer, &tag).await;
        let (tag, _) = expect(
            &mut peer,
            "UID FETCH 20,10 (UID FLAGS INTERNALDATE BODYSTRUCTURE BODY.PEEK[HEADER])",
        )
        .await;
        let hdr_len = RICH_HEADERS.len();
        let line1 = format!(
            "* 1 FETCH (UID 10 FLAGS () INTERNALDATE \"07-Dec-2026 10:00:00 +0000\" BODYSTRUCTURE ((\"text\" \"plain\" (\"charset\" \"utf-8\") NIL NIL \"7bit\" 10 1 NIL NIL NIL NIL)(\"image\" \"png\" (\"name\" \"inline.png\") \"<logo>\" NIL \"base64\" 10 NIL (\"inline\" (\"filename\" \"inline.png\")) NIL NIL) \"related\") BODY[HEADER] {{{hdr_len}}}\r\n"
        );
        send(&mut peer, line1.as_bytes()).await;
        send(&mut peer, RICH_HEADERS).await;
        send(&mut peer, b")\r\n").await;
        let line2 = format!(
            "* 2 FETCH (UID 20 FLAGS (\\Flagged) INTERNALDATE \"07-Dec-2026 10:00:00 +0000\" BODYSTRUCTURE ((\"text\" \"plain\" (\"charset\" \"utf-8\") NIL NIL \"7bit\" 10 1 NIL NIL NIL NIL)(\"application\" \"pdf\" (\"name\" \"doc.pdf\") NIL NIL \"base64\" 10 NIL (\"attachment\" (\"filename\" \"doc.pdf\")) NIL NIL) \"mixed\") BODY[HEADER] {{{hdr_len}}}\r\n"
        );
        send(&mut peer, line2.as_bytes()).await;
        send(&mut peer, RICH_HEADERS).await;
        send(&mut peer, b")\r\n").await;
        reply(&mut peer, &tag).await;

        // Fetch full rich message UID 20.
        let (tag, cmd) = command(&mut peer).await;
        assert!(cmd.starts_with("UID FETCH 20 "));
        let total = RICH_HEADERS.len() + RICH_BODY.len();
        let head = format!("* 2 FETCH (UID 20 RFC822.SIZE {total} BODY[]<0> {{{total}}}\r\n");
        send(&mut peer, head.as_bytes()).await;
        send(&mut peer, RICH_HEADERS).await;
        send(&mut peer, RICH_BODY).await;
        send(&mut peer, b")\r\n").await;
        reply(&mut peer, &tag).await;

        // Fetch missing UID 99 -> server returns no matching FETCH -> MessageNotFound.
        let (tag, cmd) = command(&mut peer).await;
        assert!(cmd.starts_with("UID FETCH 99 "));
        reply(&mut peer, &tag).await;

        // Move to missing folder -> NO -> FolderNotFound.
        let (tag, _) = expect(&mut peer, "UID MOVE 20 \"NoSuch\"").await;
        send(
            &mut peer,
            format!("{tag} NO [NONEXISTENT] missing\r\n").as_bytes(),
        )
        .await;

        // Delete without UIDPLUS -> ProtocolError (does not expunge).
        let (tag, _) = expect(&mut peer, "CAPABILITY").await;
        send(&mut peer, b"* CAPABILITY IMAP4rev1\r\n").await;
        reply(&mut peer, &tag).await;
    });

    let mut config = ImapConfig::new(
        "127.0.0.1",
        port,
        ImapAuth::Password {
            user: "rust-user".into(),
            password: SecretValue::new("fixture"),
        },
    );
    config.security = TransportSecurity::LoopbackFixture;
    config.timeout = Duration::from_secs(3);
    let client = connect_imap(config).await.unwrap();

    assert_eq!(
        client.select_folder("Missing").await,
        Err(ImapError::FolderNotFound)
    );

    let mut opts = ListMessagesOptions::new("INBOX");
    opts.since = Some(Utc.with_ymd_and_hms(2026, 12, 1, 0, 0, 0).unwrap());
    opts.search = Some("café".into());
    let summaries = client.list_messages(opts).await.unwrap();
    assert_eq!(summaries.len(), 2);
    // Newest-first ordering (UID 20 before UID 10).
    assert_eq!(summaries[0].uid, 20);
    assert_eq!(summaries[0].subject, "Trimmed Subject");
    assert!(summaries[0].has_attachments);
    assert_eq!(summaries[0].flags, ["\\Flagged"]);
    assert_eq!(summaries[1].uid, 10);
    // Inline image does NOT trigger has_attachments.
    assert!(!summaries[1].has_attachments);

    let full = client.fetch_message(20).await.unwrap();
    assert_eq!(full.subject, "Trimmed Subject");
    assert_eq!(full.cc.len(), 1);
    assert_eq!(full.cc[0].address, "c@example.invalid");
    assert_eq!(full.text.as_deref().map(str::trim), Some("Plain text"));
    assert_eq!(full.html.as_deref().map(str::trim), Some("<p>HTML</p>"));
    assert_eq!(full.attachments.len(), 2);
    // Inline part with Content-ID and no Content-Disposition has inline=true, angle brackets stripped, lowercase MIME.
    assert_eq!(full.attachments[0].content_type, "image/png");
    assert_eq!(
        full.attachments[0].content_id.as_deref(),
        Some("logo@example.invalid")
    );
    assert!(full.attachments[0].inline);
    // Attachment part with explicit Content-Disposition: attachment AND Content-ID has inline=false!
    assert_eq!(full.attachments[1].content_type, "application/pdf");
    assert_eq!(full.attachments[1].filename.as_deref(), Some("doc.pdf"));
    assert_eq!(
        full.attachments[1].content_id.as_deref(),
        Some("attach@example.invalid")
    );
    assert!(!full.attachments[1].inline);

    assert_eq!(
        client.fetch_message(99).await,
        Err(ImapError::MessageNotFound)
    );
    assert_eq!(
        client.fetch_message(0).await,
        Err(ImapError::MessageNotFound)
    );
    assert_eq!(
        client.move_message(20, "NoSuch").await,
        Err(ImapError::FolderNotFound)
    );
    assert_eq!(
        client.delete_message(20).await,
        Err(ImapError::ProtocolError)
    );
    // After ProtocolError, connection is dropped so subsequent calls return NotConnected.
    assert_eq!(client.list_folders().await, Err(ImapError::NotConnected));
    server.await.unwrap();
}
