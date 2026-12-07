package webhookwire

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/internal/publicnet"
)

type lookupFunc func(context.Context, string, string) ([]netip.Addr, error)

func (fn lookupFunc) LookupNetIP(ctx context.Context, network, host string) ([]netip.Addr, error) {
	return fn(ctx, network, host)
}

func TestWebhookPublicDialValidation(t *testing.T) {
	resolved := netip.MustParseAddr("8.8.8.8")
	private := netip.MustParseAddr("127.0.0.1")
	neverDial := func(context.Context, string, string) (net.Conn, error) {
		t.Fatal("webhook dialer opened a socket for a disallowed hostname")
		return nil, nil
	}
	resolve := lookupFunc(func(context.Context, string, string) ([]netip.Addr, error) {
		return []netip.Addr{resolved, private}, nil
	})
	if _, err := publicnet.Dial(resolve, neverDial)(t.Context(), "tcp", "example.com:443"); !errors.Is(err, ErrDestination) {
		t.Fatal("partially private DNS result was accepted")
	}
	resolve = lookupFunc(func(_ context.Context, network, host string) ([]netip.Addr, error) {
		if network != "ip" || host != "example.com" {
			t.Error("unexpected DNS lookup arguments")
		}
		return []netip.Addr{resolved}, nil
	})
	connection, peer := net.Pipe()
	defer peer.Close()
	dialer := publicnet.Dial(resolve, func(_ context.Context, network, address string) (net.Conn, error) {
		if network != "tcp" || address != "8.8.8.8:443" {
			t.Error("socket did not receive the validated literal")
		}
		return connection, nil
	})
	got, err := dialer(t.Context(), "tcp", "example.com:443")
	if err != nil || got != connection {
		t.Fatal("validated socket was not returned")
	}
	got.Close()
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (fn roundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) { return fn(req) }

func TestWebhookDoesNotFollowRedirects(t *testing.T) {
	transport := NewTransport(time.Second, false)
	defer transport.Close()
	for _, invalid := range []string{
		"http://example.com", "https://127.0.0.1", "https://[::1]",
		"https://[::ffff:7f00:1]", "https://100.64.1.1", "https://[fc00::1]",
		"https://[fe80::1]", "https://example.com:0", "https://placeholder@example.com",
	} {
		if !errors.Is(transport.Validate(invalid), ErrDestination) {
			t.Fatal("unsafe webhook URL was accepted")
		}
	}
	var requests int
	transport.client.Transport = roundTripFunc(func(r *http.Request) (*http.Response, error) {
		requests++
		return &http.Response{StatusCode: http.StatusTemporaryRedirect, Header: http.Header{"Location": {"/go-other"}},
			Body: io.NopCloser(strings.NewReader("discarded"))}, nil
	})
	status, err := transport.Post(t.Context(), "https://example.com/go-hook", http.Header{}, []byte(`{}`))
	if err != nil || status != http.StatusTemporaryRedirect || requests != 1 {
		t.Fatal("webhook transport followed a redirect")
	}
}
