package emailsinbound_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/i18n/simple"
	"github.com/molecule-dev/molecule/go/core/emailsinbound"
	"github.com/molecule-dev/molecule/go/core/i18n"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type receiver struct{ parses int }

func (*receiver) VerifySignature(_ context.Context, header http.Header, body []byte) (bool, error) {
	return header.Get("X-Go-Fixture") == "go-verified" && string(body) == "go-envelope", nil
}

func (p *receiver) ParseWebhookPayload(_ context.Context, _ http.Header, body []byte) (emailsinbound.Message, error) {
	p.parses++
	if string(body) != "go-envelope" {
		return emailsinbound.Message{}, emailsinbound.ErrPayload
	}
	return emailsinbound.Message{ID: "go-message", Subject: "Go test", From: "go-origin@example.test", To: []string{"go-inbound@example.test"},
		Headers:    map[string]emailsinbound.HeaderValues{"message-id": {"<go-identifier>"}, "received": {"go-first", "go-second"}},
		ReceivedAt: time.Date(2026, 1, 2, 8, 4, 5, 123456000, time.FixedZone("go-test-zone", 5*3600))}, nil
}

type replying struct{ receiver }

func (*replying) SupportsReply() bool { return true }

func (*replying) ReplyTo(_ context.Context, message emailsinbound.Message, reply emailsinbound.Reply) (emailsinbound.ReplyResult, error) {
	if message.ID != "go-message" || reply.TextBody != "go-reply" {
		return emailsinbound.ReplyResult{}, emailsinbound.ErrReply
	}
	return emailsinbound.ReplyResult{ID: "go-reply-id"}, nil
}

func TestInboundProviderDispatchAndWireContract(t *testing.T) {
	registry := new(bond.Registry)
	translator := simple.New("en")
	translator.Add("en", map[string]string{
		"emailsInbound.error.noProvider":        "Configure the inbound mailbox.",
		"emailsInbound.error.replyNotSupported": "Configure a transport for replies.",
	})
	if err := bond.Register[i18n.Provider](registry, i18n.Category, translator); err != nil {
		t.Fatal(err)
	}
	provider := new(receiver)
	if err := bond.RegisterNamed(registry, emailsinbound.Category, "go-inbound", provider); err != nil {
		t.Fatal(err)
	}
	if _, err := emailsinbound.ReplyCapability(registry); !errors.Is(err, emailsinbound.ErrProvider) || err.Error() != "Configure the inbound mailbox." ||
		emailsinbound.HasProvider(registry) || emailsinbound.SupportsReply(registry) {
		t.Fatal("missing singleton unexpectedly resolved a named provider or lost its localized error")
	}
	if emailsinbound.SetProvider(registry, provider) != nil || !emailsinbound.HasProvider(registry) {
		t.Fatal("inbound transport could not be bonded")
	}
	if reply, err := emailsinbound.ReplyCapability(registry); err != nil || reply {
		t.Fatal("receive-only provider was reported as a reply transport")
	}
	if _, err := emailsinbound.ReplyTo(t.Context(), registry, emailsinbound.Message{}, emailsinbound.Reply{}); !errors.Is(err, emailsinbound.ErrReplySupport) ||
		err.Error() != "Configure a transport for replies." {
		t.Fatal("unsupported reply did not produce the canonical localized error")
	}
	const body = "go-envelope"
	if _, err := emailsinbound.Receive(t.Context(), registry, nil, []byte(body)); !errors.Is(err, emailsinbound.ErrSignature) || provider.parses != 0 {
		t.Fatal("unverified webhook reached the inbound parser")
	}
	header := http.Header{"X-Go-Fixture": {"go-verified"}}
	if verified, err := emailsinbound.VerifySignature(t.Context(), registry, header, []byte(body)); err != nil || !verified {
		t.Fatal("signature wrapper did not use the active provider")
	}
	message, err := emailsinbound.Receive(t.Context(), registry, header, []byte(body))
	if err != nil || provider.parses != 1 || message.ID != "go-message" {
		t.Fatal("verified webhook did not reach the active provider exactly once")
	}
	data, err := json.Marshal(message)
	if err != nil || !strings.Contains(string(data), `"receivedAt":"2026-01-02T03:04:05.123Z"`) ||
		!strings.Contains(string(data), `"received":["go-first","go-second"]`) {
		t.Fatal("inbound timestamp or repeated headers lost their canonical JSON shape")
	}
	var roundTrip emailsinbound.Message
	if err := json.Unmarshal(data, &roundTrip); err != nil || !slices.Equal(roundTrip.Headers["message-id"], []string{"<go-identifier>"}) ||
		!slices.Equal(roundTrip.Headers["received"], []string{"go-first", "go-second"}) {
		t.Fatal("inbound JSON could not read single and repeated header values")
	}
	if _, err := emailsinbound.ParseWebhookPayload(t.Context(), registry, header, []byte("go-invalid")); !errors.Is(err, emailsinbound.ErrPayload) {
		t.Fatal("parse-only call discarded the provider's payload error")
	}
	if err := emailsinbound.SetProvider(registry, new(replying)); err != nil || !emailsinbound.SupportsReply(registry) {
		t.Fatal("the configured reply capability was not discovered")
	}
	if reply, err := emailsinbound.ReplyTo(t.Context(), registry, message, emailsinbound.Reply{TextBody: "go-reply"}); err != nil || reply.ID != "go-reply-id" {
		t.Fatal("reply wrapper did not pass the original message and reply to the provider")
	}
}
