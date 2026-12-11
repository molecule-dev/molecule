package mailgun

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/emails/capture"
	mailgunout "github.com/molecule-dev/molecule/go/bonds/emails/mailgun"
	"github.com/molecule-dev/molecule/go/core/emailsinbound"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func signedForm(p *Provider, fields url.Values, date time.Time, token string) {
	stamp := strconv.FormatInt(date.Unix(), 10)
	mac := hmac.New(sha256.New, []byte(p.key))
	mac.Write([]byte(stamp + token))
	fields.Set("timestamp", stamp)
	fields.Set("token", token)
	fields.Set("signature", hex.EncodeToString(mac.Sum(nil)))
}

func TestMailgunDedicatedSigningKeyAndJSONForm(t *testing.T) {
	t.Setenv("MAILGUN_API_KEY", "go-legacy-fixture")
	t.Setenv("MAILGUN_WEBHOOK_SIGNING_KEY", "go-dedicated-fixture")
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	config := Config{}
	provider := New(config)
	provider.now = func() time.Time { return now }
	fields := url.Values{
		"Message-Id": {"<go-json-message@example.invalid>"}, "from": {"go-sender@example.invalid"},
		"To": {"go-inbox@example.invalid"}, "subject": {"go-json-fixture"}, "body-plain": {"go-body"},
	}
	signedForm(provider, fields, now, "go-json-token")
	values := make(map[string]any, len(fields))
	for name := range fields {
		values[name] = fields.Get(name)
	}
	values["timestamp"] = now.Unix()
	raw, err := json.Marshal(values)
	if err != nil {
		t.Fatal(err)
	}
	headers := http.Header{"Content-Type": {"application/json; charset=utf-8"}}
	if ok, err := provider.VerifySignature(t.Context(), headers, raw); err != nil || !ok {
		t.Fatal("the dedicated Mailgun key did not verify the encoded JSON form")
	}
	parsed, err := provider.ParseWebhookPayload(t.Context(), headers, raw)
	if err != nil || parsed.ID != "go-json-message@example.invalid" || parsed.Subject != "go-json-fixture" ||
		parsed.TextBody == nil || *parsed.TextBody != "go-body" || !parsed.ReceivedAt.Equal(now) {
		t.Fatal("a decoded JSON form did not preserve the inbound message")
	}
	legacy := New(Config{SigningKey: "go-legacy-fixture"})
	legacy.now = func() time.Time { return now }
	if ok, err := legacy.VerifySignature(t.Context(), headers, raw); err != nil || ok {
		t.Fatal("a legacy sending credential was accepted for the dedicated signing key")
	}
	config.SigningKey = "go-dedicated-fixture"
	encoded, err := json.Marshal(config)
	if err != nil || strings.Contains(string(encoded), config.SigningKey) ||
		strings.Contains(fmt.Sprintf("%v %#v %v %#v", config, config, provider, provider), config.SigningKey) {
		t.Fatal("inbound diagnostics exposed the signing key")
	}
	if definitions := SecretDefinitions(); len(definitions) != 2 || definitions[0].Key != "MAILGUN_WEBHOOK_SIGNING_KEY" {
		t.Fatal("the dedicated webhook credential is absent from discovery")
	}
}

func TestMailgunReceiveAndThreadedReply(t *testing.T) {
	var registry bond.Registry
	transport := new(capture.Provider)
	provider := New(Config{SigningKey: "fixture-signing-material", Outbound: transport})
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	provider.now = func() time.Time { return now }
	if err := emailsinbound.SetProvider(&registry, provider); err != nil {
		t.Fatal(err)
	}
	if !emailsinbound.HasProvider(&registry) || !emailsinbound.SupportsReply(&registry) || emailsinbound.HasProvider(nil) {
		t.Fatal("registry failed to expose the inbound bond")
	}
	fields := url.Values{"From": {"Alice <go-sender@example.test>"}, "To": {`"Case, Bob" <go-inbox@example.test>, go-xyz@example.test`},
		"Cc": {"go-copy@example.test"}, "subject": {"Receipt test"}, "body-plain": {""}, "body-html": {"<p>received</p>"},
		"Message-Id": {"<go-thread@example.test>"}, "In-Reply-To": {"<go-parent@example.test>"}, "References": {"<go-old@example.test>"},
		"message-headers":  {`[["Received","first"],["RECEIVED","second"],["Date","Mon, 7 Dec 2026 11:58:00 +0000"],[null,"ignored"]]`},
		"attachment-count": {"3"}, "attachment-1": {`{"name":"example.txt","content-type":"text/plain","content":"dGVzdA==","size":4}`},
		"attachment-2": {"malformed"}, "attachment-3": {`{"content-id":"go-cid"}`}}
	signedForm(provider, fields, now, "go-webhook-fixture")
	message, err := emailsinbound.Receive(t.Context(), &registry, nil, []byte(fields.Encode()))
	if err != nil || message.ID != "go-thread@example.test" || message.MessageID != message.ID ||
		message.InReplyTo != "go-parent@example.test" || len(message.To) != 2 || message.To[0] != `"Case, Bob" <go-inbox@example.test>` ||
		len(message.CC) != 1 || message.TextBody == nil || *message.TextBody != "" || message.HTMLBody == nil ||
		message.ReceivedAt != now || len(message.Attachments) != 2 || message.Attachments[1].Name != "attachment-3" {
		t.Fatalf("unexpected message: %#v %v", message, err)
	}
	encoded, err := json.Marshal(message)
	if err != nil || !strings.Contains(string(encoded), `"received":["first","second"]`) || !strings.Contains(string(encoded), `"date":"Mon`) {
		t.Fatal("normalized headers changed representation")
	}
	result, err := emailsinbound.ReplyTo(t.Context(), &registry, message, emailsinbound.Reply{TextBody: "thanks",
		Headers: map[string]string{"x-go-extra": "value"}, Attachments: message.Attachments[:1]})
	if err != nil || result.ID == "" {
		t.Fatalf("reply not accepted: %v", err)
	}
	mail := transport.Messages()
	if len(mail) != 1 || mail[0].From.Address != "go-inbox@example.test" || mail[0].To[0].Address != "go-sender@example.test" ||
		mail[0].Subject != "Re: Receipt test" || mail[0].Headers["In-Reply-To"] != "<go-thread@example.test>" ||
		mail[0].Headers["References"] != "<go-old@example.test> <go-thread@example.test>" || mail[0].Headers["X-Go-Extra"] != "value" ||
		string(mail[0].Attachments[0].Content) != "test" {
		t.Fatal("reply transport lost threading or attachment metadata")
	}
	if _, err = emailsinbound.ReplyTo(t.Context(), &registry, message, emailsinbound.Reply{TextBody: "thanks",
		Headers: map[string]string{"Bcc": "go-external@example.test"}}); !errors.Is(err, emailsinbound.ErrReply) || len(transport.Messages()) != 1 {
		t.Fatal("custom headers could override the delivery envelope")
	}
	fields.Del("Message-Id")
	first, err := provider.ParseWebhookPayload(t.Context(), nil, []byte(fields.Encode()))
	// Match the fallback identifier from the upstream TypeScript provider.
	if err != nil || first.ID != "mailgun-c96393028c19194f505abc14d6eb742a" {
		t.Fatal("the fallback identifier differed from TypeScript")
	}
	signedForm(provider, fields, now.Add(time.Second), "go-second-webhook-fixture")
	second, err := provider.ParseWebhookPayload(t.Context(), nil, []byte(fields.Encode()))
	if err != nil || first.ID != second.ID || first.ReceivedAt.Equal(second.ReceivedAt) {
		t.Fatal("delivery retries must keep the original message ID")
	}
}

func TestMailgunSignatureTimeBoundAndConfiguration(t *testing.T) {
	provider := New(Config{SigningKey: "fixture-signing-material", ReplayWindow: 2 * time.Minute})
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	provider.now = func() time.Time { return now }
	for _, item := range []struct {
		name  string
		delta time.Duration
		valid bool
	}{
		{"recent", 0, true},
		{"past edge", -2 * time.Minute, true},
		{"stale", -3 * time.Minute, false},
		{"future", 3 * time.Minute, false},
	} {
		t.Run(item.name, func(t *testing.T) {
			fields := url.Values{}
			signedForm(provider, fields, now.Add(item.delta), "go-fixture")
			valid, err := provider.VerifySignature(t.Context(), nil, []byte(fields.Encode()))
			if err != nil || valid != item.valid {
				t.Fatalf("signature returned %v %v", valid, err)
			}
			fields.Set("signature", "invalid")
			if valid, err = provider.VerifySignature(t.Context(), nil, []byte(fields.Encode())); valid || err != nil {
				t.Fatal("invalid signature passed")
			}
		})
	}
	t.Setenv("MAILGUN_API_KEY", "")
	t.Setenv("MAILGUN_WEBHOOK_SIGNING_KEY", "")
	other := New(Config{})
	var configError *secrets.ConfigError
	if valid, err := other.VerifySignature(t.Context(), nil, []byte("not%valid")); valid || !errors.As(err, &configError) {
		t.Fatalf("missing signing material was reported as %v %v", valid, err)
	}
}

func TestMailgunInboundCredentialLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_EMAIL_VENDORS") != "1" || os.Getenv("MAILGUN_API_KEY") == "" {
		t.Skip("requires an explicitly enabled Mailgun credential")
	}
	transport, err := mailgunout.New(mailgunout.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err = transport.Probe(t.Context()); err != nil {
		t.Fatal(err)
	}
	provider := New(Config{Outbound: transport})
	body := url.Values{"subject": {"go-synthetic mail fixture"}}
	signedForm(provider, body, time.Now(), "go-webhook-fixture")
	if valid, err := provider.VerifySignature(t.Context(), nil, []byte(body.Encode())); !valid || err != nil {
		t.Fatalf("configured Mailgun key could not verify a local fixture: %v", err)
	}
}
