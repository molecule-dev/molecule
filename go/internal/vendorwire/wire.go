// Package vendorwire handles bounded authenticated HTTP requests.
package vendorwire

import (
	"context"
	"errors"
	"fmt"
	"math"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/httpclient"
)

// Transport scopes requests to the configured endpoint.
type Transport struct {
	base    string
	client  httpclient.Client
	timeout time.Duration
}

// New validates the endpoint and permits plain HTTP for local fixtures only.
func New(base string, timeout time.Duration, client httpclient.Client) (Transport, error) {
	return newTransport(base, timeout, client, false)
}

// NewWithoutRedirects prevents the default client from sending credentials to redirected endpoints.
func NewWithoutRedirects(base string, timeout time.Duration, client httpclient.Client) (Transport, error) {
	return newTransport(base, timeout, client, true)
}

func newTransport(base string, timeout time.Duration, client httpclient.Client, rejectRedirects bool) (Transport, error) {
	base = strings.TrimRight(base, "/")
	target, err := url.Parse(base)
	if err != nil || target.Hostname() == "" || target.User != nil || target.RawQuery != "" || target.ForceQuery || target.Fragment != "" || timeout < 0 {
		return Transport{}, errors.New("provider HTTP: invalid endpoint or timeout")
	}
	host := target.Hostname()
	ip := net.ParseIP(host)
	allowed := target.Scheme == "https" || target.Scheme == "http" && (strings.EqualFold(host, "localhost") || ip != nil && ip.IsLoopback())
	if !allowed {
		return Transport{}, errors.New("provider HTTP: HTTPS is required outside loopback")
	}
	if timeout == 0 {
		timeout = 10 * time.Second
	}
	if client == nil {
		client, err = nethttp.New(nethttp.Config{BaseURL: base, Timeout: timeout, MaxResponseBytes: 16 << 20, RejectRedirects: rejectRedirects})
		if err != nil {
			return Transport{}, err
		}
	}
	return Transport{base: base, client: client, timeout: timeout}, nil
}

// Failure preserves a safe HTTP status and caller-visible classification.
type Failure struct {
	Status int
	Cause  error
}

func (e *Failure) Error() string {
	if e.Status != 0 {
		return fmt.Sprintf("%s (HTTP %d)", e.Cause, e.Status)
	}
	return e.Cause.Error()
}

func (e *Failure) Unwrap() error { return e.Cause }

// Do executes against the configured base URL. The request URL is a
// provider-controlled path and must start with a slash or be empty.
func (t Transport) Do(ctx context.Context, request httpclient.Request) (httpclient.Response, error) {
	if t.client == nil || request.URL != "" && !strings.HasPrefix(request.URL, "/") {
		return httpclient.Response{}, errors.New("provider HTTP: invalid transport or request path")
	}
	request.URL = t.base + request.URL
	request.Timeout = t.timeout
	response, err := t.client.Do(ctx, request)
	if err != nil || response.Status < 200 || response.Status >= 300 {
		if ctx.Err() != nil {
			return response, ctx.Err()
		}
		return response, &Failure{Status: response.Status, Cause: errors.New("provider HTTP: upstream request failed")}
	}
	return response, nil
}

// Open starts a bounded-time stream without exposing failed upstream bodies.
func (t Transport) Open(ctx context.Context, request httpclient.Request) (httpclient.StreamResponse, error) {
	response, err := t.open(ctx, request)
	if err != nil {
		return httpclient.StreamResponse{}, err
	}
	return response, nil
}

func (t Transport) open(ctx context.Context, request httpclient.Request) (httpclient.StreamResponse, error) {
	client, ok := t.client.(httpclient.StreamingClient)
	if !ok || request.URL != "" && !strings.HasPrefix(request.URL, "/") {
		return httpclient.StreamResponse{}, errors.New("provider HTTP: streaming transport or request path is unavailable")
	}
	request.URL = t.base + request.URL
	request.Timeout = t.timeout
	response, err := client.Open(ctx, request)
	if err != nil || response.Status < 200 || response.Status >= 300 || response.Body == nil {
		if response.Body != nil {
			_ = response.Body.Close()
			response.Body = nil
		}
		if ctx.Err() != nil {
			return response, ctx.Err()
		}
		return response, &Failure{Status: response.Status, Cause: errors.New("provider HTTP: upstream stream failed")}
	}
	return response, nil
}

// Read returns typed JSON without retaining arbitrary vendor error messages.
func Read[T any](ctx context.Context, transport Transport, path string, query url.Values, header http.Header, upstream error, limited error) (T, http.Header, error) {
	var zero T
	if transport.client == nil {
		return zero, nil, upstream
	}
	if header == nil {
		header = make(http.Header)
	}
	header.Set("Accept", "application/json")
	value, response, err := httpclient.JSON[T](ctx, transport.client, httpclient.Request{
		Method: http.MethodGet, URL: transport.base + path, Query: query, Header: header, Timeout: transport.timeout,
	})
	if err == nil && response.Status >= 200 && response.Status < 300 {
		return value, response.Header, nil
	}
	if ctx.Err() != nil {
		return zero, nil, ctx.Err()
	}
	if response.Status == http.StatusTooManyRequests {
		return zero, response.Header, &Failure{Status: response.Status, Cause: limited}
	}
	return zero, response.Header, &Failure{Status: response.Status, Cause: upstream}
}

// RetryAfter parses delta seconds or an HTTP date from a vendor rate limit.
func RetryAfter(raw string, now time.Time) *time.Duration {
	raw = strings.TrimSpace(raw)
	if seconds, err := strconv.ParseFloat(raw, 64); err == nil && seconds >= 0 && seconds < float64(math.MaxInt64)/float64(time.Second) {
		delay := time.Duration(math.Ceil(seconds)) * time.Second
		return &delay
	}
	if date, err := http.ParseTime(raw); err == nil {
		duration := max(0, date.Sub(now))
		if duration%time.Second != 0 && duration < time.Duration(math.MaxInt64)-time.Second {
			duration = (duration/time.Second + 1) * time.Second
		}
		return &duration
	}
	return nil
}

// RequestJSON retries a bounded number of confirmed upstream refusal responses.
// Transport failures return immediately because the remote operation may have run.
func RequestJSON[T any](ctx context.Context, transport Transport, request httpclient.Request, attempts int, retry func(httpclient.Response) bool) (T, error) {
	return RequestJSONWithBackoff[T](ctx, transport, request, attempts, retry, func(attempt int, response httpclient.Response) time.Duration {
		return retryDelay(attempt, response.Header)
	})
}

// RequestJSONWithBackoff preserves a provider's documented retry timing.
func RequestJSONWithBackoff[T any](ctx context.Context, transport Transport, request httpclient.Request, attempts int, retry func(httpclient.Response) bool, backoff func(int, httpclient.Response) time.Duration) (T, error) {
	var zero T
	if transport.client == nil {
		return zero, errors.New("provider HTTP: initialize the transport first")
	}
	if retry == nil || backoff == nil {
		return zero, errors.New("provider HTTP: configure retry and backoff handlers")
	}
	request.URL = transport.base + request.URL
	request.Timeout = transport.timeout
	for attempt := 0; ; attempt++ {
		value, response, err := httpclient.JSON[T](ctx, transport.client, request)
		if err == nil && response.Status >= 200 && response.Status < 300 {
			return value, nil
		}
		if ctx.Err() != nil {
			return zero, ctx.Err()
		}
		if attempt+1 >= attempts || !retry(response) {
			return zero, &Failure{Status: response.Status, Cause: errors.New("provider HTTP: upstream request failed")}
		}
		timer := time.NewTimer(backoff(attempt, response))
		select {
		case <-timer.C:
		case <-ctx.Done():
			timer.Stop()
			return zero, ctx.Err()
		}
	}
}
