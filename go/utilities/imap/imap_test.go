package imap

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"io"
	"log"
	"math/big"
	"net"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	wire "github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapserver"
	"github.com/emersion/go-imap/v2/imapserver/imapmemserver"
)

func TestIMAPPublicMessageNormalization(t *testing.T) {
	headers := ParseHeaders([]byte("Subject: Go folded\r\n\t continuation\r\nX-Go-Trace: first\nX-Go-Trace: second\r\n\r\nX-Go-Body: hidden"))
	if headers["subject"] != "Go folded continuation" || !reflect.DeepEqual(headers["x-go-trace"], []string{"first", "second"}) || headers["x-go-body"] != nil {
		t.Fatal("header parser did not unfold lines, retain duplicates, or stop at the body")
	}
	folder := NormalizeFolder(wire.ListData{Mailbox: "go-parent/go-archive", Attrs: []wire.MailboxAttr{wire.MailboxAttrArchive, wire.MailboxAttrSubscribed}})
	if folder.Delimiter != "/" || folder.Name != "go-archive" || folder.SpecialUse != `\Archive` || !folder.Subscribed {
		t.Fatal("folder normalization lost a default delimiter or mailbox attributes")
	}
	date := time.Date(2026, 12, 7, 22, 0, 0, 0, time.FixedZone("go-imap-zone", 3600))
	envelope := NormalizeEnvelope(&wire.Envelope{Subject: "  Go subject  ", From: []wire.Address{{Mailbox: "go-from", Host: "example.test"}}}, date)
	if envelope.Subject != "Go subject" || len(envelope.From) != 1 || envelope.From[0].Address != "go-from@example.test" ||
		envelope.Date.Format(time.RFC3339) != "2026-12-07T21:00:00Z" || NormalizeDate(time.Time{}).Unix() != 0 ||
		NormalizeFlags(nil) == nil || !slices.Equal(NormalizeFlags([]wire.Flag{wire.FlagSeen}), []string{`\Seen`}) {
		t.Fatal("envelope did not normalize optional fields, dates, or flags")
	}
	inline := &wire.BodyStructureSinglePart{Type: "image", Subtype: "PNG", ID: "<go-inline>", Size: 10}
	file := &wire.BodyStructureSinglePart{Type: "text", Subtype: "plain", Params: map[string]string{"name": "go-file.txt"}, Size: 20}
	plain := &wire.BodyStructureSinglePart{Type: "text", Subtype: "plain", Size: 30}
	root := &wire.BodyStructureMultiPart{Children: []wire.BodyStructure{plain, &wire.BodyStructureMultiPart{Children: []wire.BodyStructure{inline, file}}}}
	parts := FlattenBodyStructure(root)
	if len(parts) != 3 || parts[0].Part != "1" || parts[1].Part != "2.1" || parts[2].Part != "2.2" ||
		ClassifyTextPart(parts[0]) != "text" || IsAttachmentPart(parts[0]) || parts[1].ContentID != "go-inline" ||
		!parts[1].Inline || !IsAttachmentPart(parts[1]) || ClassifyTextPart(parts[2]) != "" || !IsAttachmentPart(parts[2]) ||
		!DetectHasAttachments(root) || DetectHasAttachments(inline) {
		t.Fatal("IMAP part paths, text selection, or attachment metadata changed")
	}
	mime := []byte("Subject: Go test\r\nMIME-Version: 1.0\r\nContent-Type: multipart/related; boundary=go-fixture\r\n\r\n" +
		"--go-fixture\r\nContent-Type: text/plain; name=go-notes.txt\r\nContent-Disposition: inline\r\n\r\nGo attachment\r\n" +
		"--go-fixture\r\nContent-Type: text/plain\r\n\r\nGo message body\r\n" +
		"--go-fixture\r\nContent-Type: image/png\r\nContent-ID: <go-pic>\r\n\r\nGo image\r\n--go-fixture--\r\n")
	var message FullMessage
	if err := decodeMessage(mime, &message); err != nil || message.Text == nil || *message.Text != "Go message body" ||
		len(message.Attachments) != 2 || message.Attachments[0].Filename != "go-notes.txt" || !message.Attachments[0].Inline ||
		message.Attachments[1].ContentID != "go-pic" || !message.Attachments[1].Inline {
		t.Fatal("MIME parser confused a named text attachment or a CID image with message text")
	}
}

func TestIMAPTLSProtocolContract(t *testing.T) {
	for _, startTLS := range []bool{false, true} {
		name := "implicit-TLS"
		if startTLS {
			name = "STARTTLS"
		}
		t.Run(name, func(t *testing.T) {
			config, first := imapFixture(t, startTLS)
			untrusted := config
			untrusted.TLS = nil
			if _, err := Connect(t.Context(), untrusted); !errors.Is(err, &Error{ConnectionFailed}) {
				t.Fatalf("an untrusted server certificate returned %v", err)
			}
			invalid := config
			invalid.Auth.Password = rand.Text()
			if _, err := Connect(t.Context(), invalid); !errors.Is(err, &Error{AuthFailed}) {
				t.Fatalf("invalid credentials returned %v", err)
			}
			client, err := Connect(t.Context(), config)
			if err != nil {
				t.Fatalf("could not connect to the TLS protocol fixture: %v", err)
			}
			t.Cleanup(func() { client.Disconnect(context.Background()) })
			if _, err := client.FetchMessage(t.Context(), first); !errors.Is(err, &Error{NoFolderSelected}) {
				t.Fatalf("an unselected mailbox returned %v", err)
			}
			folders, err := client.ListFolders(t.Context())
			if err != nil || !slices.ContainsFunc(folders, func(folder Folder) bool { return folder.Path == "INBOX" && folder.Subscribed }) {
				t.Fatalf("subscribed folders could not be listed: %v", err)
			}
			if err := client.SelectFolder(t.Context(), "go-missing"); !errors.Is(err, &Error{FolderNotFound}) {
				t.Fatalf("selecting a missing mailbox returned %v", err)
			}
			messages, err := client.ListMessages(t.Context(), ListOptions{Folder: "INBOX", Offset: 1, Limit: 1, Search: "go-"})
			if err != nil || len(messages) != 1 || messages[0].UID != first || !messages[0].HasAttachments {
				t.Fatalf("search and UID pagination did not return the requested attachment-bearing message: %v", err)
			}
			message, err := client.FetchMessage(t.Context(), first)
			trace, _ := message.Headers["x-go-trace"].([]string)
			if err != nil || message.Subject != "go-fixture first" || message.Text == nil || *message.Text != "go-café" ||
				len(message.Attachments) != 1 || message.Attachments[0].Filename != "go-file.bin" ||
				!slices.Equal(message.Attachments[0].Content, []byte{1, 2, 3}) ||
				!slices.Equal(trace, []string{"first", "second"}) {
				t.Fatalf("MIME decoding or repeated headers failed: %v", err)
			}
			assertSeen(t, client, first, false)
			if err := client.MarkRead(t.Context(), first); err != nil {
				t.Fatalf("could not mark the UID read: %v", err)
			}
			assertSeen(t, client, first, true)
			if err := client.MarkUnread(t.Context(), first); err != nil {
				t.Fatalf("could not mark the UID unread: %v", err)
			}
			assertSeen(t, client, first, false)
			if err := client.MoveMessage(t.Context(), first, "go-archive"); err != nil {
				t.Fatalf("could not move the UID: %v", err)
			}
			if _, err := client.FetchMessage(t.Context(), first); !errors.Is(err, &Error{MessageNotFound}) {
				t.Fatalf("moved message persisted in the source folder: %v", err)
			}
			messages, err = client.ListMessages(t.Context(), ListOptions{Folder: "go-archive"})
			if err != nil || len(messages) != 1 || messages[0].Subject != message.Subject {
				t.Fatalf("moved message was absent in the target folder: %v", err)
			}
			if err := client.DeleteMessage(t.Context(), messages[0].UID); err != nil {
				t.Fatalf("could not delete the individual UID: %v", err)
			}
			if messages, err := client.ListMessages(t.Context(), ListOptions{Folder: "go-archive"}); err != nil || len(messages) != 0 {
				t.Fatalf("UID deletion did not remove the archived message: %v", err)
			}
			if err := client.Disconnect(t.Context()); err != nil {
				t.Fatalf("disconnect failed: %v", err)
			}
			if err := client.Disconnect(t.Context()); err != nil {
				t.Fatalf("disconnect is not idempotent: %v", err)
			}
			if _, err := client.ListFolders(t.Context()); !errors.Is(err, &Error{NotConnected}) {
				t.Fatalf("closed connection returned %v", err)
			}
		})
	}
}

func TestIMAPScopedUIDPagination(t *testing.T) {
	ranges := wire.UIDSet{{Start: 1, Stop: 2000000000}, {Start: 2999999998, Stop: 3000000000}}
	got := uidPage(ranges, 2, 3)
	if !slices.Equal(got, []wire.UID{2999999998, 2000000000, 1999999999}) {
		t.Fatalf("unexpected page across UID ranges: %v", got)
	}
	fixture := oauth2{user: "go-user", token: rand.Text()}
	mechanism, data, err := fixture.Start()
	if err != nil || mechanism != "XOAUTH2" || string(data) != "user=go-user\x01auth=Bearer "+fixture.token+"\x01\x01" {
		t.Fatal("XOAUTH2 generated an invalid initial response")
	}
}

func assertSeen(t *testing.T, client Client, uid uint32, seen bool) {
	t.Helper()
	messages, err := client.ListMessages(t.Context(), ListOptions{Folder: "INBOX", Offset: 1, Limit: 1})
	if err != nil || len(messages) != 1 || messages[0].UID != uid || slices.Contains(messages[0].Flags, `\Seen`) != seen {
		t.Fatalf("unexpected Seen flag state: %v", err)
	}
}

func imapFixture(t *testing.T, startTLS bool) (Config, uint32) {
	t.Helper()
	config := Config{Host: "127.0.0.1", STARTTLS: startTLS, Auth: Auth{User: "go-fixture", Password: rand.Text()}}
	public, secret, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal("could not generate a fixture certificate")
	}
	now := time.Now()
	certificate := &x509.Certificate{SerialNumber: big.NewInt(1), NotBefore: now.Add(-time.Hour), NotAfter: now.Add(time.Hour),
		IPAddresses: []net.IP{net.ParseIP(config.Host)}, KeyUsage: x509.KeyUsageDigitalSignature}
	der, err := x509.CreateCertificate(nil, certificate, certificate, public, secret)
	if err != nil {
		t.Fatal("could not sign a fixture certificate")
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal("invalid fixture certificate")
	}
	roots := x509.NewCertPool()
	roots.AddCert(cert)
	config.TLS = &tls.Config{RootCAs: roots}
	tlsServer := &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: secret}}}
	memory := imapmemserver.New()
	user := imapmemserver.NewUser(config.Auth.User, config.Auth.Password)
	memory.AddUser(user)
	for _, name := range []string{"INBOX", "go-archive"} {
		if err := user.Create(name, nil); err != nil {
			t.Fatal("could not create the fixture mailbox")
		}
	}
	if err := user.Subscribe("INBOX"); err != nil {
		t.Fatal("could not subscribe to the fixture mailbox")
	}
	first, err := user.Append("INBOX", strings.NewReader(multipartFixture), &wire.AppendOptions{Time: now.Add(-time.Minute)})
	if err != nil {
		t.Fatal("could not append the fixture message")
	}
	if _, err := user.Append("INBOX", strings.NewReader("Subject: go-second\r\n\r\ngo-next"), &wire.AppendOptions{Time: now}); err != nil {
		t.Fatal("could not append the newer fixture message")
	}
	serverOptions := &imapserver.Options{Caps: wire.CapSet{wire.CapIMAP4rev2: {}}, Logger: log.New(io.Discard, "", 0),
		NewSession: func(*imapserver.Conn) (imapserver.Session, *imapserver.GreetingData, error) {
			return memory.NewSession(), nil, nil
		}}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal("could not listen for IMAP fixtures")
	}
	config.Port = uint16(listener.Addr().(*net.TCPAddr).Port)
	if startTLS {
		serverOptions.TLSConfig = tlsServer
	} else {
		listener = tls.NewListener(listener, tlsServer)
	}
	server := imapserver.New(serverOptions)
	finished := make(chan struct{})
	go func() {
		server.Serve(listener)
		close(finished)
	}()
	t.Cleanup(func() {
		listener.Close()
		server.Close()
		<-finished
	})
	return config, uint32(first.UID)
}

const multipartFixture = "From: Go Fixture <go-from@example.org>\r\n" +
	"To: go-to@example.org\r\nSubject: go-fixture first\r\n" +
	"X-Go-Trace: first\r\nX-Go-Trace: second\r\n" +
	"MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=go-part\r\n\r\n" +
	"--go-part\r\nContent-Type: text/plain; charset=ISO-8859-1\r\n" +
	"Content-Transfer-Encoding: quoted-printable\r\n\r\ngo-caf=E9\r\n" +
	"--go-part\r\nContent-Type: application/octet-stream\r\n" +
	"Content-Disposition: attachment; filename=go-file.bin\r\nContent-Transfer-Encoding: base64\r\n\r\nAQID\r\n--go-part--\r\n"
