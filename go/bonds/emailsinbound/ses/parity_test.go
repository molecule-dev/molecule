package ses

import (
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/pem"
	"errors"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/emails"
	"github.com/molecule-dev/molecule/go/core/emailsinbound"
	"github.com/molecule-dev/molecule/go/core/secrets"
)

func signSNS(t *testing.T, key *rsa.PrivateKey, msg *notification) []byte {
	t.Helper()
	canonical, ok := msg.canonical()
	if !ok {
		t.Fatalf("could not build canonical string for %+v", msg)
	}
	digest := sha256.Sum256([]byte(canonical))
	sig, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, digest[:])
	if err != nil {
		t.Fatal(err)
	}
	msg.SignatureVersion = "2"
	msg.Signature = base64.StdEncoding.EncodeToString(sig)
	return jsonBytes(t, msg)
}

func TestSESSignatureEdgeCasesAndCertValidation(t *testing.T) {
	now := time.Now()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	validTemplate := &x509.Certificate{SerialNumber: big.NewInt(1), NotBefore: now.Add(-time.Hour), NotAfter: now.Add(time.Hour)}
	validDER, err := x509.CreateCertificate(rand.Reader, validTemplate, validTemplate, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	expiredTemplate := &x509.Certificate{SerialNumber: big.NewInt(2), NotBefore: now.Add(-2 * time.Hour), NotAfter: now.Add(-time.Hour)}
	expiredDER, err := x509.CreateCertificate(rand.Reader, expiredTemplate, expiredTemplate, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}

	var mode atomic.Value
	mode.Store("valid")
	var fetches atomic.Int32
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fetches.Add(1)
		switch mode.Load().(string) {
		case "valid":
			_ = pem.Encode(w, &pem.Block{Type: "CERTIFICATE", Bytes: validDER})
		case "expired":
			_ = pem.Encode(w, &pem.Block{Type: "CERTIFICATE", Bytes: expiredDER})
		case "non-pem":
			_, _ = w.Write([]byte("not-a-certificate"))
		case "500":
			w.WriteHeader(http.StatusInternalServerError)
		case "hang":
			<-r.Context().Done()
		}
	}))
	defer server.Close()
	endpoint, _ := url.Parse(server.URL)

	newProvider := func(cfg Config) *Provider {
		p := New(cfg)
		baseTransport := server.Client().Transport
		p.client.Transport = roundTripFunc(func(req *http.Request) (*http.Response, error) {
			local := req.Clone(req.Context())
			local.URL.Scheme, local.URL.Host = endpoint.Scheme, endpoint.Host
			local.Host = endpoint.Host
			return baseTransport.RoundTrip(local)
		})
		return p
	}

	// Whitespace-only env pins fail closed with tagged secrets.ConfigError (503, config.notConfigured) including HelpURL.
	t.Setenv("AWS_SES_INBOUND_TOPIC_ARN", "   ")
	t.Setenv("AWS_SES_INBOUND_ACCOUNT_ID", " \t ")
	unpinned := newProvider(Config{})
	msgWithSubject := makeNotification("hello")
	subj := "SES Subject"
	msgWithSubject.Subject = &subj
	signedWithSubject := signSNS(t, key, &msgWithSubject)
	var cfgErr *secrets.ConfigError
	if valid, err := unpinned.VerifySignature(t.Context(), nil, signedWithSubject); valid ||
		!errors.As(err, &cfgErr) || cfgErr.StatusCode() != http.StatusServiceUnavailable ||
		cfgErr.ErrorKey() != "config.notConfigured" || !strings.Contains(cfgErr.Error(), "https://console.aws.amazon.com/ses/") {
		t.Fatalf("whitespace-only pins did not fail closed with actionable ConfigError: valid=%v err=%v", valid, err)
	}

	// Notification with Subject, SubscriptionConfirmation, and UnsubscribeConfirmation verify cleanly.
	p := newProvider(Config{TopicARN: fixtureTopic})
	if valid, err := p.VerifySignature(t.Context(), nil, signedWithSubject); !valid || err != nil {
		t.Fatalf("Notification with Subject rejected: valid=%v err=%v", valid, err)
	}

	token := "sns-confirm-token"
	subURL := "https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&Token=sns-confirm-token"
	for _, kind := range []string{"SubscriptionConfirmation", "UnsubscribeConfirmation"} {
		confirm := makeNotification("confirm")
		confirm.Type = kind
		confirm.Token = &token
		confirm.SubscribeURL = &subURL
		if valid, err := p.VerifySignature(t.Context(), nil, signSNS(t, key, &confirm)); !valid || err != nil {
			t.Fatalf("%s signature rejected: valid=%v err=%v", kind, valid, err)
		}
	}

	// GovCloud, China (.com.cn), and uppercase DNS cert hostnames are accepted.
	for _, certURL := range []string{
		"https://sns.us-gov-west-1.amazonaws.com/SimpleNotificationService-gov.pem",
		"https://sns.cn-north-1.amazonaws.com.cn/SimpleNotificationService-cn.pem",
		"https://SNS.US-EAST-1.AMAZONAWS.COM/SimpleNotificationService-upper.pem",
	} {
		regional := makeNotification("regional")
		regional.SigningCertURL = certURL
		if valid, err := p.VerifySignature(t.Context(), nil, signSNS(t, key, &regional)); !valid || err != nil {
			t.Fatalf("allowed cert URL %q rejected: valid=%v err=%v", certURL, valid, err)
		}
	}

	// Attacker AWS hosts (S3 buckets, older S3 regional endpoints, API Gateway, HTTP, non-.pem) are rejected BEFORE fetching.
	beforeFetches := fetches.Load()
	for _, badCert := range []string{
		"http://sns.us-east-1.amazonaws.com/cert.pem",
		"https://attacker-bucket.s3.us-east-1.amazonaws.com/SimpleNotificationService-evil.pem",
		"https://sns.s3-us-west-2.amazonaws.com/evil.pem",
		"https://abc123.execute-api.us-east-1.amazonaws.com/prod/cert.pem",
		"https://sns.us-east-1.amazonaws.com.evil.example/cert.pem",
		"https://sns.us-east-1.amazonaws.com/not-a-pem-file",
		"https://sns.us-east-1.amazonaws.com@evil.example/cert.pem",
	} {
		bad := makeNotification("bad")
		bad.SigningCertURL = badCert
		if valid, err := p.VerifySignature(t.Context(), nil, signSNS(t, key, &bad)); valid || err != nil {
			t.Fatalf("attacker cert URL %q was accepted: valid=%v err=%v", badCert, valid, err)
		}
	}
	if fetches.Load() != beforeFetches {
		t.Fatalf("rejected cert URLs triggered %d unexpected fetches", fetches.Load()-beforeFetches)
	}

	// Unknown signature version and invalid JSON return (false, nil).
	unknownVer := makeNotification("badver")
	unknownVer.SignatureVersion = "99"
	if valid, err := p.VerifySignature(t.Context(), nil, jsonBytes(t, unknownVer)); valid || err != nil {
		t.Fatalf("unknown SignatureVersion accepted: valid=%v err=%v", valid, err)
	}
	if valid, err := p.VerifySignature(t.Context(), nil, []byte("not-json")); valid || err != nil {
		t.Fatalf("invalid JSON accepted: valid=%v err=%v", valid, err)
	}

	// Non-PEM, HTTP 500, expired certificate, and timed-out cert fetch fail safely to (false, nil).
	for _, failMode := range []string{"non-pem", "500", "expired", "hang"} {
		mode.Store(failMode)
		fresh := newProvider(Config{TopicARN: fixtureTopic})
		fresh.client.Timeout = 100 * time.Millisecond
		msg := makeNotification("fail-" + failMode)
		msg.SigningCertURL = "https://sns.us-east-1.amazonaws.com/cert-" + failMode + ".pem"
		if valid, err := fresh.VerifySignature(t.Context(), nil, signSNS(t, key, &msg)); valid || err != nil {
			t.Fatalf("cert fetch mode %q should return (false, nil), got valid=%v err=%v", failMode, valid, err)
		}
	}
}

type mockOutbound struct {
	sent []emails.Message
}

func (m *mockOutbound) SendMail(_ context.Context, msg emails.Message) (emails.Result, error) {
	m.sent = append(m.sent, msg)
	return emails.Result{Accepted: []string{msg.To[0].Address}, Rejected: []string{}, MessageID: "<reply-id@desk.test>"}, nil
}

func TestSESReplyDispatchAndMIMEAttachments(t *testing.T) {
	// SupportsReply reflects outbound transport presence; ReplyTo fails with ErrReplySupport when absent.
	noReply := New(Config{TopicARN: fixtureTopic})
	if noReply.SupportsReply() {
		t.Fatal("SupportsReply should be false without outbound transport")
	}
	inbound := emailsinbound.Message{
		ID:         "orig-1",
		From:       "Alice <alice@example.test>",
		To:         []string{"support@desk.test"},
		Subject:    "Printer issue",
		MessageID:  "orig-msg@mail.test",
		References: []string{"root-msg@mail.test"},
		Headers:    map[string]emailsinbound.HeaderValues{},
		ReceivedAt: time.Now().UTC(),
	}
	if _, err := noReply.ReplyTo(t.Context(), inbound, emailsinbound.Reply{TextBody: "hi"}); !errors.Is(err, emailsinbound.ErrReplySupport) {
		t.Fatalf("expected ErrReplySupport without outbound transport, got %v", err)
	}

	// Wired outbound transport dispatches threaded reply with attachments and custom headers.
	outbound := &mockOutbound{}
	provider := New(Config{TopicARN: fixtureTopic, Outbound: outbound})
	if !provider.SupportsReply() {
		t.Fatal("SupportsReply should be true when outbound transport is configured")
	}
	attBytes := []byte("%PDF-1.4\nhello")
	replyRes, err := provider.ReplyTo(t.Context(), inbound, emailsinbound.Reply{
		TextBody: "Technician dispatched.",
		HTMLBody: "<p>Technician dispatched.</p>",
		Headers:  map[string]string{"X-Ticket-ID": "T-42"},
		Attachments: []emailsinbound.Attachment{{
			Name:          "receipt.pdf",
			ContentType:   "application/pdf",
			ContentBase64: base64.StdEncoding.EncodeToString(attBytes),
			ContentID:     "rcpt-1",
		}},
	})
	if err != nil || replyRes.ID != "<reply-id@desk.test>" || len(outbound.sent) != 1 {
		t.Fatalf("reply dispatch failed: %+v %v", replyRes, err)
	}
	sent := outbound.sent[0]
	if sent.From.Address != "support@desk.test" || sent.To[0].Address != "alice@example.test" ||
		sent.Subject != "Re: Printer issue" || sent.Text != "Technician dispatched." || sent.HTML != "<p>Technician dispatched.</p>" ||
		sent.Headers["In-Reply-To"] != "<orig-msg@mail.test>" ||
		sent.Headers["References"] != "<root-msg@mail.test> <orig-msg@mail.test>" ||
		sent.Headers["X-Ticket-Id"] != "T-42" ||
		len(sent.Attachments) != 1 || sent.Attachments[0].Filename != "receipt.pdf" ||
		sent.Attachments[0].ContentID != "rcpt-1" || !reflect.DeepEqual(sent.Attachments[0].Content, attBytes) {
		t.Fatalf("unexpected reply message: %+v", sent)
	}

	// Explicit reply.From and reply.Subject override defaults; missing From + empty To fails with ErrReply.
	overrideFrom := "billing@desk.test"
	overrideSubj := "Custom Subject"
	if _, err := provider.ReplyTo(t.Context(), inbound, emailsinbound.Reply{From: &overrideFrom, Subject: &overrideSubj, TextBody: "ok"}); err != nil {
		t.Fatalf("reply override failed: %v", err)
	}
	if outbound.sent[1].From.Address != overrideFrom || outbound.sent[1].Subject != overrideSubj {
		t.Fatalf("reply overrides ignored: %+v", outbound.sent[1])
	}
	noRecipients := inbound
	noRecipients.To = nil
	if _, err := provider.ReplyTo(t.Context(), noRecipients, emailsinbound.Reply{TextBody: "ok"}); !errors.Is(err, emailsinbound.ErrReply) {
		t.Fatalf("expected ErrReply when no sender can be derived, got %v", err)
	}

	// Header-only notification with fractional timestamp and empty destination yields non-nil empty To slice.
	meta := map[string]any{
		"messageId": "ses-empty-to",
		"source":    "sender@example.test",
		"timestamp": "2026-12-07T12:05:00.123Z",
	}
	msg := makeNotification(string(jsonBytes(t, map[string]any{"mail": meta})))
	parsed, err := provider.ParseWebhookPayload(t.Context(), nil, jsonBytes(t, msg))
	if err != nil || parsed.To == nil || len(parsed.To) != 0 || parsed.MessageID != "ses-empty-to" {
		t.Fatalf("header-only empty destination mismatch: %#v %v", parsed, err)
	}

	// Attachment without Content-Type defaults to application/octet-stream.
	rawMIME := strings.Join([]string{
		"From: alice@example.test",
		"To: support@desk.test",
		"Subject: Binary",
		"MIME-Version: 1.0",
		"Content-Type: multipart/mixed; boundary=b1",
		"",
		"--b1",
		"",
		"Plain body without content-type",
		"--b1",
		"Content-Disposition: attachment; filename=\"blob.dat\"",
		"Content-Transfer-Encoding: base64",
		"",
		base64.StdEncoding.EncodeToString([]byte("raw-bytes")),
		"--b1--",
		"",
	}, "\r\n")
	rawParsed, err := ParseRawMIME(t.Context(), []byte(rawMIME))
	if err != nil || rawParsed.TextBody == nil || !strings.Contains(*rawParsed.TextBody, "Plain body") ||
		len(rawParsed.Attachments) != 1 || rawParsed.Attachments[0].ContentType != "application/octet-stream" ||
		rawParsed.Attachments[0].Name != "blob.dat" {
		t.Fatalf("raw MIME default content-type mismatch: %+v %v", rawParsed, err)
	}

	// UnsubscribeConfirmation returns synthetic InboundEmail with fractional timestamp support.
	unsub := makeNotification("unsub")
	unsub.Type = "UnsubscribeConfirmation"
	unsub.Timestamp = "2026-12-07T12:05:00.456Z"
	unsubParsed, err := provider.ParseWebhookPayload(t.Context(), nil, jsonBytes(t, unsub))
	if err != nil || unsubParsed.Subject != "__sns:UnsubscribeConfirmation" || unsubParsed.To == nil {
		t.Fatalf("UnsubscribeConfirmation mismatch: %#v %v", unsubParsed, err)
	}
}
