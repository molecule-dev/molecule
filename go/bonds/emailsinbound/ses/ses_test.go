package ses

import (
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/emailsinbound"
	"github.com/molecule-dev/molecule/go/core/secrets"
)

const (
	fixtureTopic = "arn:aws:sns:us-east-1:123456789012:go-test-email"
	fixtureCert  = "https://sns.us-east-1.amazonaws.com/SimpleNotificationService-0123.pem"
	fixtureDate  = "2026-12-07T12:05:00Z"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func makeNotification(payload string) notification {
	return notification{Type: "Notification", MessageID: "go-sns-notification", Message: &payload, Timestamp: fixtureDate,
		TopicARN: fixtureTopic, SignatureVersion: "2", Signature: "dGVzdA==", SigningCertURL: fixtureCert}
}

func jsonBytes(t *testing.T, value any) []byte {
	t.Helper()
	data, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func TestSESExplicitOriginDoesNotInheritBroaderPins(t *testing.T) {
	const account = "123456789012"
	t.Setenv("AWS_SES_INBOUND_TOPIC_ARN", fixtureTopic)
	t.Setenv("AWS_SES_INBOUND_ACCOUNT_ID", account)
	configured := New(Config{})
	if configured.topic != fixtureTopic || configured.account != account {
		t.Fatal("environment configuration lost its supported origin pins")
	}
	config := Config{TopicARN: strings.Replace(fixtureTopic, "go-test-email", "go-explicit-email", 1)}
	exact := New(config)
	if exact.topic != config.TopicARN || exact.account != "" {
		t.Fatal("an explicit topic silently inherited account-wide verification")
	}
	accountOnly := New(Config{AccountID: account})
	if accountOnly.topic != "" || accountOnly.account != account {
		t.Fatal("an explicit account silently inherited another topic")
	}
	encoded, err := json.Marshal(config)
	if err != nil || strings.Contains(string(encoded), config.TopicARN) ||
		strings.Contains(fmt.Sprintf("%v %#v %v %#v", config, config, exact, exact), config.TopicARN) {
		t.Fatal("SES configuration diagnostics exposed a provisioned topic")
	}
	definitions := SecretDefinitions()
	if len(definitions) != 2 || definitions[0].Key != "AWS_SES_INBOUND_TOPIC_ARN" || definitions[1].Key != "AWS_SES_INBOUND_ACCOUNT_ID" ||
		definitions[1].Pattern == "" {
		t.Fatal("SNS origin declarations are incomplete")
	}
}

func TestSESVerifiesPinnedSNSAndCachesCertificates(t *testing.T) {
	now := time.Now()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	certTemplate := &x509.Certificate{SerialNumber: big.NewInt(1), NotBefore: now.Add(-time.Hour), NotAfter: now.Add(time.Hour)}
	der, err := x509.CreateCertificate(rand.Reader, certTemplate, certTemplate, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	var calls atomic.Int32
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		if err := pem.Encode(w, &pem.Block{Type: "CERTIFICATE", Bytes: der}); err != nil {
			t.Error("write fixture certificate")
		}
	}))
	defer server.Close()
	endpoint, _ := url.Parse(server.URL)
	provider := New(Config{TopicARN: fixtureTopic})
	testTransport := server.Client().Transport
	provider.client.Transport = roundTripFunc(func(request *http.Request) (*http.Response, error) {
		if request.URL.String() != fixtureCert {
			t.Error("unexpected certificate destination")
		}
		local := request.Clone(request.Context())
		local.URL.Scheme, local.URL.Host = endpoint.Scheme, endpoint.Host
		local.Host = endpoint.Host
		return testTransport.RoundTrip(local)
	})
	msg := makeNotification("fixture text")
	const canonical = "Message\nfixture text\nMessageId\ngo-sns-notification\nTimestamp\n" + fixtureDate + "\nTopicArn\n" + fixtureTopic + "\nType\nNotification\n"
	for _, version := range []string{"1", "2"} {
		msg.SignatureVersion = version
		hash := crypto.SHA256
		sha256Value := sha256.Sum256([]byte(canonical))
		digest := sha256Value[:]
		if version == "1" {
			hash = crypto.SHA1
			sha1Value := sha1.Sum([]byte(canonical))
			digest = sha1Value[:]
		}
		signature, err := rsa.SignPKCS1v15(rand.Reader, key, hash, digest)
		if err != nil {
			t.Fatal(err)
		}
		msg.Signature = base64.StdEncoding.EncodeToString(signature)
		valid, err := provider.VerifySignature(t.Context(), nil, jsonBytes(t, msg))
		if !valid || err != nil {
			t.Fatalf("valid SNS signature version %s rejected: %v", version, err)
		}
	}
	if calls.Load() != 1 {
		t.Fatal("signing certificate was not reused")
	}
	for _, test := range []struct {
		changed func(*notification)
	}{
		{func(m *notification) { value := "modified"; m.Message = &value }},
		{func(m *notification) { m.TopicARN = strings.ReplaceAll(fixtureTopic, "123456789012", "098765432101") }},
		{func(m *notification) { m.SigningCertURL = "https://s3.us-east-1.amazonaws.com/go-test.pem" }},
		{func(m *notification) { m.SigningCertURL = "https://sns.us-east-1.amazonaws.com:444/go-test.pem" }},
		{func(m *notification) { m.SigningCertURL = fixtureCert + "?alternate=1" }},
	} {
		changed := msg
		test.changed(&changed)
		if valid, err := provider.VerifySignature(t.Context(), nil, jsonBytes(t, changed)); valid || err != nil {
			t.Fatal("rejected SNS data was accepted")
		}
	}
	if calls.Load() != 1 {
		t.Fatal("unexpected network access on rejected SNS data")
	}
	provider.topic, provider.account = "", "123456789012"
	if valid, err := provider.VerifySignature(t.Context(), nil, jsonBytes(t, msg)); !valid || err != nil {
		t.Fatal("explicit account pin rejected a valid signature")
	}
	t.Setenv("AWS_SES_INBOUND_TOPIC_ARN", "")
	t.Setenv("AWS_SES_INBOUND_ACCOUNT_ID", "")
	var configError *secrets.ConfigError
	if valid, err := New(Config{}).VerifySignature(t.Context(), nil, jsonBytes(t, msg)); valid || !errors.As(err, &configError) {
		t.Fatal("configuration without an origin pin did not fail closed")
	}
}

func TestSESParsesMIMEHeadersOnlyAndSubscriptions(t *testing.T) {
	var meta = map[string]any{"messageId": "go-ses-inbound", "source": "go-sender@example.test", "timestamp": fixtureDate,
		"destination": []string{"go-inbox@example.test"}, "headers": []map[string]string{{"name": "Received", "value": "first"},
			{"name": "Received", "value": "second"}}, "commonHeaders": map[string]any{"subject": "header only",
			"messageId": "<go-original@example.test>", "references": "<go-parent@example.test>", "cc": []string{"go-copy@example.test"}}}
	provider := New(Config{TopicARN: fixtureTopic})
	if _, err := provider.ParseWebhookPayload(t.Context(), nil, []byte(`{"Type":"Notification"}`)); !errors.Is(err, emailsinbound.ErrPayload) {
		t.Fatal("malformed SNS metadata did not fail validation")
	}
	msg := makeNotification(string(jsonBytes(t, map[string]any{"mail": meta})))
	parsed, err := provider.ParseWebhookPayload(t.Context(), nil, jsonBytes(t, msg))
	if err != nil || parsed.ID != "go-ses-inbound" || parsed.From != "go-sender@example.test" || parsed.Subject != "header only" ||
		parsed.MessageID != "go-original@example.test" || len(parsed.To) != 1 || len(parsed.CC) != 1 || len(parsed.References) != 1 ||
		len(parsed.Headers["received"]) != 2 || parsed.ReceivedAt.Format(time.RFC3339) != fixtureDate || parsed.HTMLBody != nil {
		t.Fatalf("unexpected metadata: %#v %v", parsed, err)
	}
	raw := strings.Join([]string{
		"From: Go Sender <go-sender@example.test>", "To: Go Inbox <go-inbox@example.test>", "Cc: go-copy@example.test",
		"Subject: =?ISO-8859-1?Q?Caf=E9?=", "Message-ID: <go-raw@example.test>", "In-Reply-To: <go-parent@example.test>",
		"References: <go-oldest@example.test> <go-parent@example.test>", "Date: Mon, 7 Dec 2026 12:00:00 +0000",
		"MIME-Version: 1.0", "Content-Type: multipart/mixed; boundary=outer", "", "--outer",
		"Content-Type: multipart/alternative; boundary=alt", "", "--alt", "Content-Type: text/plain; charset=iso-8859-1",
		"Content-Transfer-Encoding: quoted-printable", "", "Caf=E9", "--alt",
		"Content-Type: text/html; charset=utf-8", "", "<p>Café</p>", "--alt--", "--outer",
		"Content-Type: text/plain", "Content-Disposition: inline; filename=fixture.txt", "Content-ID: <go-part>",
		"Content-Transfer-Encoding: base64", "", "c2VjcmV0LWZyZWUgZml4dHVyZQ==", "--outer--", "",
	}, "\r\n")
	content := string(jsonBytes(t, map[string]any{"mail": meta, "content": base64.StdEncoding.EncodeToString([]byte(raw))}))
	msg.Message = &content
	parsed, err = provider.ParseWebhookPayload(t.Context(), nil, jsonBytes(t, msg))
	if err != nil || parsed.ID != "go-ses-inbound" || parsed.ReceivedAt.Format(time.RFC3339) != fixtureDate || parsed.Subject != "Café" ||
		parsed.MessageID != "go-raw@example.test" || parsed.InReplyTo != "go-parent@example.test" || len(parsed.References) != 2 ||
		len(parsed.To) != 1 || parsed.To[0] != "go-inbox@example.test" || len(parsed.CC) != 1 ||
		parsed.TextBody == nil || *parsed.TextBody != "Café" || parsed.HTMLBody == nil || *parsed.HTMLBody != "<p>Café</p>" ||
		len(parsed.Attachments) != 1 || parsed.Attachments[0].Name != "fixture.txt" || parsed.Attachments[0].ContentID != "go-part" ||
		parsed.Attachments[0].ContentBase64 != "c2VjcmV0LWZyZWUgZml4dHVyZQ==" {
		t.Fatalf("unexpected MIME parsing result: %#v %v", parsed, err)
	}
	plain, err := ParseRawMIME(t.Context(), []byte(raw))
	if err != nil || plain.ID != "go-raw@example.test" || plain.ReceivedAt.Hour() != 12 || plain.ReceivedAt.Minute() != 0 {
		t.Fatal("raw message path lost the original time or ID")
	}
	confirm := "https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription"
	msg.Type, msg.SubscribeURL = "SubscriptionConfirmation", &confirm
	parsed, err = provider.ParseWebhookPayload(t.Context(), nil, jsonBytes(t, msg))
	if err != nil || parsed.Subject != "__sns:SubscriptionConfirmation" || parsed.ID != "go-sns-notification" ||
		len(parsed.Headers["x-sns-subscribe-url"]) != 1 || parsed.Headers["x-sns-subscribe-url"][0] != confirm {
		t.Fatal("subscription confirmation event was not normalized")
	}
}
