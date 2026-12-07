// Package webhookwire implements HTTP delivery and in-memory webhook state.
package webhookwire

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"time"
)

var ErrDestination = errors.New("webhook: destination must be a public HTTP endpoint")
var errTransport = errors.New("webhook: delivery request failed")

type Sender interface {
	Validate(raw string) error
	Post(context.Context, string, http.Header, []byte) (int, error)
}

type Transport struct {
	client    *http.Client
	allowHTTP bool
}

type resolver interface {
	LookupNetIP(context.Context, string, string) ([]netip.Addr, error)
}

// NewTransport uses a connect-time address check. It ignores environment
// proxies and leaves redirects for the dispatch engine to record as failures.
func NewTransport(timeout time.Duration, allowHTTP bool) *Transport {
	socket := &net.Dialer{Timeout: min(5*time.Second, timeout), KeepAlive: 30 * time.Second}
	transport := &http.Transport{
		DialContext:            dialPublic(net.DefaultResolver, socket.DialContext),
		ForceAttemptHTTP2:      true,
		TLSHandshakeTimeout:    min(5*time.Second, timeout),
		IdleConnTimeout:        45 * time.Second,
		MaxIdleConns:           64,
		MaxIdleConnsPerHost:    4,
		MaxResponseHeaderBytes: 32 << 10,
	}
	client := &http.Client{Transport: transport, Timeout: timeout,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	return &Transport{client: client, allowHTTP: allowHTTP}
}

func (t *Transport) Validate(raw string) error {
	target, err := url.Parse(raw)
	if err != nil || target.Opaque != "" || target.User != nil || target.Fragment != "" ||
		target.Scheme != "https" && !(t.allowHTTP && target.Scheme == "http") {
		return ErrDestination
	}
	host := target.Hostname()
	if !acceptableHost(host) {
		return ErrDestination
	}
	port := target.Port()
	if port == "0" {
		return ErrDestination
	}
	return nil
}

func (t *Transport) Post(ctx context.Context, raw string, header http.Header, payload []byte) (int, error) {
	if err := t.Validate(raw); err != nil {
		return 0, err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, raw, bytes.NewReader(payload))
	if err != nil {
		return 0, ErrDestination
	}
	request.Header = header.Clone()
	response, err := t.client.Do(request)
	if err != nil {
		if ctx.Err() != nil {
			return 0, ctx.Err()
		}
		if errors.Is(err, ErrDestination) {
			return 0, ErrDestination
		}
		return 0, errTransport
	}
	defer response.Body.Close()
	// Discard at most a small response so a receiver cannot force an
	// unbounded read or send raw body text into diagnostics.
	_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, 4<<10))
	return response.StatusCode, nil
}

func (t *Transport) Close() { t.client.CloseIdleConnections() }

type dial func(context.Context, string, string) (net.Conn, error)

func dialPublic(resolve resolver, connect dial) dial {
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(address)
		if err != nil || !acceptableHost(host) {
			return nil, ErrDestination
		}
		var ips []netip.Addr
		if literal, err := netip.ParseAddr(host); err == nil {
			ips = []netip.Addr{literal}
		} else {
			ips, err = resolve.LookupNetIP(ctx, "ip", host)
			if err != nil {
				return nil, errTransport
			}
		}
		if len(ips) == 0 {
			return nil, ErrDestination
		}
		for _, ip := range ips {
			if !publicIP(ip) {
				return nil, ErrDestination
			}
		}
		for _, ip := range ips {
			// A resolved literal is passed to the connector. It cannot resolve
			// the original hostname again between validation and connection.
			connection, err := connect(ctx, network, net.JoinHostPort(ip.Unmap().String(), port))
			if err == nil {
				return connection, nil
			}
		}
		return nil, errTransport
	}
}

func acceptableHost(host string) bool {
	normalized := strings.ToLower(strings.TrimSuffix(host, "."))
	if normalized == "" || normalized == "localhost" || strings.HasSuffix(normalized, ".localhost") ||
		strings.HasSuffix(normalized, ".local") || strings.ContainsAny(normalized, "%/\\") {
		return false
	}
	if ip, err := netip.ParseAddr(normalized); err == nil {
		return publicIP(ip)
	}
	return true
}

var blocked = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"), netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("192.0.0.0/24"), netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("198.18.0.0/15"), netip.MustParsePrefix("198.51.100.0/24"),
	netip.MustParsePrefix("203.0.113.0/24"), netip.MustParsePrefix("240.0.0.0/4"),
	netip.MustParsePrefix("::/96"), netip.MustParsePrefix("::ffff:0:0:0/96"),
	netip.MustParsePrefix("64:ff9b::/96"), netip.MustParsePrefix("64:ff9b:1::/48"),
	netip.MustParsePrefix("2001::/32"), netip.MustParsePrefix("2001:db8::/32"), netip.MustParsePrefix("2002::/16"),
}

func publicIP(address netip.Addr) bool {
	ip := address.Unmap()
	if !ip.IsGlobalUnicast() || ip.IsPrivate() || ip.Zone() != "" {
		return false
	}
	for _, prefix := range blocked {
		if prefix.Contains(ip) {
			return false
		}
	}
	return true
}
