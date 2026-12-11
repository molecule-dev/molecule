// Package webhookwire implements HTTP delivery and in-memory webhook state.
package webhookwire

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/internal/publicnet"
)

var ErrDestination = publicnet.ErrDestination
var errTransport = errors.New("webhook: delivery request failed")

type Sender interface {
	Validate(raw string) error
	Post(context.Context, string, http.Header, []byte) (int, error)
}

type Transport struct {
	client    *http.Client
	allowHTTP bool
}

// NewTransport uses a connect-time address check. It ignores environment
// proxies and leaves redirects for the dispatch engine to record as failures.
func NewTransport(timeout time.Duration, allowHTTP bool) *Transport {
	socket := &net.Dialer{Timeout: min(5*time.Second, timeout), KeepAlive: 30 * time.Second}
	transport := &http.Transport{
		DialContext:            publicnet.Dial(net.DefaultResolver, socket.DialContext),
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
	if !publicnet.AcceptableHost(host) {
		return ErrDestination
	}
	port := target.Port()
	if port == "0" {
		return ErrDestination
	}
	return nil
}

func (t *Transport) Post(ctx context.Context, raw string, header http.Header, payload []byte) (int, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, raw, bytes.NewReader(payload))
	if err != nil {
		return 0, ErrDestination
	}
	request.Header = header.Clone()
	response, err := t.Do(ctx, request)
	if err != nil {
		return 0, err
	}
	defer response.Body.Close()
	// Discard at most a small response so a receiver cannot force an
	// unbounded read or send raw body text into diagnostics.
	_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, 4<<10))
	return response.StatusCode, nil
}

// Do executes a request through the validated direct transport without following redirects.
func (t *Transport) Do(ctx context.Context, request *http.Request) (*http.Response, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if request == nil || request.URL == nil {
		return nil, ErrDestination
	}
	request = request.Clone(ctx)
	if err := t.Validate(request.URL.String()); err != nil {
		return nil, err
	}
	if request.Host != "" && !strings.EqualFold(request.Host, request.URL.Host) {
		return nil, ErrDestination
	}
	switch strings.ToUpper(request.Method) {
	case http.MethodConnect, http.MethodTrace, "TRACK":
		return nil, errTransport
	}
	response, err := t.client.Do(request)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if errors.Is(err, ErrDestination) {
			return nil, ErrDestination
		}
		return nil, errTransport
	}
	return response, nil
}

func (t *Transport) Close() { t.client.CloseIdleConnections() }
