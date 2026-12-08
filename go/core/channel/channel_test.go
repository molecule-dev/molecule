package channel_test

import (
	"context"
	"errors"
	"net/http"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/core/channel"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type fixtureChannel struct {
	id     string
	signed bool
	parsed atomic.Int32
}

func (p *fixtureChannel) Name() string { return p.id }

func (p *fixtureChannel) SendMessage(context.Context, string, channel.Outbound) (channel.SendResult, error) {
	return channel.SendResult{MessageID: p.id}, nil
}

func (p *fixtureChannel) VerifyWebhookSignature(header http.Header, raw []byte) bool {
	return p.signed && header.Get("X-Go-Channel") == "go-signed-fixture" && string(raw) == `{"event":"go-exact-body"}`
}

func (p *fixtureChannel) ParseInbound(raw []byte) (channel.Inbound, error) {
	p.parsed.Add(1)
	return channel.Inbound{Channel: p.id, From: "go-fixture", Text: string(raw)}, nil
}

func (p *fixtureChannel) ListSupportedFeatures() channel.Features {
	return channel.Features{Text: true, SignedWebhooks: p.signed}
}

func TestChannelRegistryAndSignedDispatch(t *testing.T) {
	var app, independent bond.Registry
	if _, err := channel.RequireProvider(&app); !errors.Is(err, channel.ErrProvider) {
		t.Fatal("missing default messaging provider was not reported")
	}
	if _, err := channel.RequireNamedProvider(&app, "go-missing"); !errors.Is(err, channel.ErrNamedProvider) {
		t.Fatal("missing named messaging provider was not reported")
	}
	first, second := &fixtureChannel{id: "go-first", signed: true}, &fixtureChannel{id: "go-second"}
	if err := channel.SetNamedProvider(&app, first.Name(), first); err != nil {
		t.Fatal(err)
	}
	if err := channel.SetNamedProvider(&app, second.Name(), second); err != nil {
		t.Fatal(err)
	}
	if value, ok := channel.GetProvider(&app); !ok || value != first || channel.HasProvider(&independent, "") || channel.HasProvider(&independent, first.Name()) {
		t.Fatal("named registration changed its default or escaped the application")
	}
	if err := channel.SetProvider(&app, second); err != nil {
		t.Fatal(err)
	}
	providers, err := channel.GetAllProviders(&app)
	if err != nil || len(providers) != 2 || providers[first.Name()] != first || providers[second.Name()] != second {
		t.Fatal("registered channel enumeration changed")
	}
	delete(providers, first.Name())
	if defaultProvider, err := channel.RequireProvider(&app); err != nil || defaultProvider != second || !channel.HasProvider(&app, first.Name()) {
		t.Fatal("explicit default did not install independently of the provider listing")
	}
	provider, err := channel.RequireNamedProvider(&app, first.Name())
	if err != nil {
		t.Fatal(err)
	}
	headers := http.Header{"X-Go-Channel": []string{"go-signed-fixture"}}
	raw := []byte(`{"event":"go-exact-body"}`)
	if _, err := channel.DecodeVerified(provider, headers, append([]byte(" "), raw...)); !errors.Is(err, channel.ErrUnauthorized) || first.parsed.Load() != 0 {
		t.Fatal("altered body reached inbound dispatch")
	}
	if _, err := channel.DecodeVerified(second, headers, raw); !errors.Is(err, channel.ErrUnauthorized) || second.parsed.Load() != 0 {
		t.Fatal("unsigned channel reached inbound dispatch")
	}
	if message, err := channel.DecodeVerified(provider, headers, raw); err != nil || message.Channel != first.Name() || message.From != "go-fixture" || first.parsed.Load() != 1 {
		t.Fatal("valid webhook was not dispatched once to its explicitly named provider")
	}
}
