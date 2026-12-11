package smtp_test

import (
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/mail"
	"net/textproto"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/emails"
	"github.com/molecule-dev/molecule/go/utilities/smtp"
)

func TestSMTPProtocolImplicitTLSAndSTARTTLS(t *testing.T) {
	certificate := httptest.NewTLSServer(http.NotFoundHandler())
	defer certificate.Close()
	trust := x509.NewCertPool()
	trust.AddCert(certificate.Certificate())
	for _, implicit := range []bool{false, true} {
		mode := "starttls-oauth"
		if implicit {
			mode = "implicit-password"
		}
		t.Run(mode, func(t *testing.T) {
			listener := listenSMTP(t)
			endpoint := listener.Addr().(*net.TCPAddr)
			config := smtp.Config{Host: "127.0.0.1", Port: endpoint.Port, RootCAs: trust,
				ImplicitTLS: implicit, RequireTLS: true, User: "go-fixture-user", Timeout: 3 * time.Second}
			if implicit {
				config.Password = "go-fixture-password"
			} else {
				config.AccessToken = "go-fixture-oauth-token"
			}
			verdict := make(chan error, 1)
			go func() {
				verdict <- smtpProtocol(listener, certificate.TLS.Certificates[0], implicit)
			}()
			client, err := smtp.New(config)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = client.Disconnect() })
			if strings.Contains(fmt.Sprintf("%#v %+v", config, client), "go-fixture-") {
				t.Fatal("SMTP diagnostics exposed authentication data")
			}
			result, err := client.Send(t.Context(), emails.Message{
				From: mail.Address{Address: "go-from@example.test"},
				To:   []mail.Address{{Address: "go-accepted@example.test"}, {Address: "go-rejected@example.test"}},
				BCC:  []mail.Address{{Address: "go-bcc@example.test"}},
				Text: "go-smtp-message",
			}, map[string][]string{"X-Go-Trace": {"first", "second"}})
			if err != nil || len(result.Accepted) != 2 || len(result.Rejected) != 1 || result.Rejected[0] != "go-rejected@example.test" ||
				result.MessageID == "" || result.Response != "250 2.0.0 queued  [redacted]" {
				t.Fatalf("SMTP delivery lost normalized acceptance or the final response: %v", err)
			}
			if err := <-verdict; err != nil {
				t.Fatal(err)
			}
		})
	}
}

func smtpProtocol(listener net.Listener, cert tls.Certificate, implicit bool) error {
	socket, err := listener.Accept()
	if err != nil {
		return err
	}
	defer socket.Close()
	if err = socket.SetDeadline(time.Now().Add(5 * time.Second)); err != nil {
		return err
	}
	security := &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12}
	if implicit {
		socket = tls.Server(socket, security)
	}
	connection := textproto.NewConn(socket)
	expect := func(prefix string) error {
		line, err := connection.ReadLine()
		if err != nil || !strings.HasPrefix(line, prefix) {
			return errors.New("SMTP fixture received an unexpected command")
		}
		return nil
	}
	if err = connection.PrintfLine("220 go-fixture ESMTP"); err != nil {
		return err
	}
	if err = expect("EHLO "); err != nil {
		return err
	}
	if !implicit {
		if err = connection.PrintfLine("250-go-fixture\r\n250 STARTTLS"); err != nil {
			return err
		}
		if err = expect("STARTTLS"); err != nil {
			return err
		}
		if err = connection.PrintfLine("220 Ready"); err != nil {
			return err
		}
		connection = textproto.NewConn(tls.Server(socket, security))
		if err = expect("EHLO "); err != nil {
			return err
		}
	}
	method, proof, fixturePassword := "XOAUTH2", "user=go-fixture-user\x01auth=Bearer go-fixture-oauth-token\x01\x01", "go-fixture-oauth-token"
	if implicit {
		method, proof, fixturePassword = "PLAIN", "\x00go-fixture-user\x00go-fixture-password", "go-fixture-password"
	}
	if err = connection.PrintfLine("250-go-fixture\r\n250 AUTH %s", method); err != nil {
		return err
	}
	if err = expect("AUTH " + method + " " + base64.StdEncoding.EncodeToString([]byte(proof))); err != nil {
		return err
	}
	if err = connection.PrintfLine("235 Authenticated"); err != nil {
		return err
	}
	for _, step := range []struct{ command, reply string }{
		{"MAIL FROM:<go-from@example.test>", "250 Sender"},
		{"RCPT TO:<go-accepted@example.test>", "250 Accepted"},
		{"RCPT TO:<go-rejected@example.test>", "550 Rejected"},
		{"RCPT TO:<go-bcc@example.test>", "250 Accepted"},
		{"DATA", "354 Send body"},
	} {
		if err = expect(step.command); err != nil {
			return err
		}
		if err = connection.PrintfLine("%s", step.reply); err != nil {
			return err
		}
	}
	body, err := connection.ReadDotBytes()
	if err != nil || !strings.Contains(string(body), "go-smtp-message") || strings.Contains(string(body), "go-bcc@example.test") ||
		!strings.Contains(string(body), "X-Go-Trace: first\nX-Go-Trace: second\n") {
		return errors.New("SMTP fixture lost MIME content or disclosed the blind recipient")
	}
	if err = connection.PrintfLine("250 2.0.0 queued  %s", fixturePassword); err != nil {
		return err
	}
	if err = expect("QUIT"); err != nil {
		return err
	}
	return connection.PrintfLine("221 Bye")
}

func TestSMTPDisconnectAndGreetingTimeout(t *testing.T) {
	for _, closeEarly := range []bool{false, true} {
		listener := listenSMTP(t)
		accepted := make(chan net.Conn, 1)
		go func() {
			socket, _ := listener.Accept()
			accepted <- socket
		}()
		client, err := smtp.New(smtp.Config{Host: "127.0.0.1", Port: listener.Addr().(*net.TCPAddr).Port, GreetingTimeout: 150 * time.Millisecond})
		if err != nil {
			t.Fatal(err)
		}
		result := make(chan error, 1)
		go func() { result <- client.Verify(t.Context()) }()
		socket := <-accepted
		if socket == nil {
			t.Fatal("could not start greeting fixture")
		}
		t.Cleanup(func() { _ = socket.Close() })
		want := smtp.Timeout
		if closeEarly {
			want = smtp.Disconnected
			_ = client.Disconnect()
		}
		var failure *smtp.Error
		if err = <-result; !errors.As(err, &failure) || failure.Code != want {
			t.Fatalf("SMTP Verify returned the wrong failure class: %v", err)
		}
		if client.Disconnect() != nil || client.Disconnect() != nil {
			t.Fatal("disconnect must support repeated calls")
		}
		if err = client.Verify(t.Context()); !errors.As(err, &failure) || failure.Code != smtp.Disconnected {
			t.Fatal("a closed SMTP client performed a new operation")
		}
	}
}

func TestSMTPRefusesPlaintextCredentials(t *testing.T) {
	listener := listenSMTP(t)
	verdict := make(chan error, 1)
	go func() {
		verdict <- unauthenticatedSMTP(listener)
	}()
	client, err := smtp.New(smtp.Config{Host: "127.0.0.1", Port: listener.Addr().(*net.TCPAddr).Port,
		User: "go-fixture-user", AccessToken: "go-secret-fixture-token", Timeout: 2 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = client.Disconnect() })
	var failure *smtp.Error
	if err = client.Verify(t.Context()); !errors.As(err, &failure) || failure.Code != smtp.TLSRequired {
		t.Fatal("credentials did not implicitly require TLS")
	}
	if err = <-verdict; err != nil {
		t.Fatal(err)
	}
}

func unauthenticatedSMTP(listener net.Listener) error {
	socket, err := listener.Accept()
	if err != nil {
		return err
	}
	defer socket.Close()
	if err = socket.SetDeadline(time.Now().Add(3 * time.Second)); err != nil {
		return err
	}
	connection := textproto.NewConn(socket)
	if err = connection.PrintfLine("220 go-fixture ESMTP"); err != nil {
		return err
	}
	if line, err := connection.ReadLine(); err != nil || !strings.HasPrefix(line, "EHLO ") {
		return errors.New("expected the client greeting")
	}
	if err = connection.PrintfLine("250-go-fixture\r\n250 AUTH XOAUTH2"); err != nil {
		return err
	}
	if _, err = connection.ReadLine(); err == nil {
		return errors.New("client continued after the endpoint refused to advertise TLS")
	}
	return nil
}

func listenSMTP(t *testing.T) net.Listener {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	return listener
}
