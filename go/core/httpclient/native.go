package httpclient

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// NativeConfig controls base URL, response limit, timeout, and optional transport.
type NativeConfig struct {
	BaseURL          string
	Timeout          time.Duration
	MaxResponseBytes int64
	Transport        http.RoundTripper
	Header           http.Header
	RejectRedirects  bool
	PreserveBasePath bool
	AppendQuery      bool
}

func (NativeConfig) String() string     { return "Native HTTP configuration" }
func (c NativeConfig) GoString() string { return c.String() }

// NativeClient owns an outbound HTTP policy and bounded defaults.
type NativeClient struct {
	http             *http.Client
	base             *url.URL
	header           http.Header
	timeout          time.Duration
	maxBytes         int64
	preserveBasePath bool
	appendQuery      bool
}

var _ StreamingClient = (*NativeClient)(nil)

func (*NativeClient) String() string     { return "Native HTTP client" }
func (c *NativeClient) GoString() string { return c.String() }

// NewNative creates a bounded HTTP client. Redirects that change origin are returned
// as responses, so credentials do not follow a redirect to a different service.
func NewNative(cfg NativeConfig) (*NativeClient, error) {
	if cfg.Timeout < 0 || cfg.MaxResponseBytes < 0 || cfg.MaxResponseBytes >= 1<<50 {
		return nil, errors.New("http client: invalid timeout or response limit")
	}
	if cfg.Timeout == 0 {
		cfg.Timeout = 10 * time.Second
	}
	if cfg.MaxResponseBytes == 0 {
		cfg.MaxResponseBytes = 4 << 20
	}
	var base *url.URL
	if cfg.BaseURL != "" {
		var err error
		base, err = parseBaseURL(cfg.BaseURL)
		if err != nil {
			return nil, err
		}
	}
	native := &http.Client{Transport: cfg.Transport, CheckRedirect: func(next *http.Request, via []*http.Request) error {
		if cfg.RejectRedirects || len(via) >= 5 || !sameOrigin(next.URL, via[0].URL) {
			return http.ErrUseLastResponse
		}
		next.Header.Del("Referer")
		return nil
	}}
	return &NativeClient{
		http: native, base: base, header: cfg.Header.Clone(), timeout: cfg.Timeout, maxBytes: cfg.MaxResponseBytes,
		preserveBasePath: cfg.PreserveBasePath, appendQuery: cfg.AppendQuery,
	}, nil
}

func validURL(target *url.URL) bool {
	return target != nil && target.Hostname() != "" && target.User == nil && (target.Scheme == "http" || target.Scheme == "https")
}
func sameOrigin(left, right *url.URL) bool {
	return strings.EqualFold(left.Host, right.Host) && left.Scheme == right.Scheme
}

func parseBaseURL(raw string) (*url.URL, error) {
	base, err := url.Parse(raw)
	if err != nil || !validURL(base) || base.RawQuery != "" || base.ForceQuery || base.Fragment != "" {
		return nil, &Error{Code: "INVALID_BASE_URL"}
	}
	return base, nil
}

func (c *NativeClient) url(request Request) (*url.URL, error) {
	address, err := url.Parse(request.URL)
	if err != nil {
		return nil, &Error{Code: "INVALID_URL"}
	}
	base := c.base
	if request.BaseURL != "" {
		base, err = parseBaseURL(request.BaseURL)
		if err != nil {
			return nil, err
		}
		if c.base != nil && !sameOrigin(base, c.base) {
			return nil, &Error{Code: "OUTSIDE_ORIGIN"}
		}
	}
	if base != nil {
		if !address.IsAbs() && address.Host == "" {
			if c.preserveBasePath && address.Path != "" && !strings.HasPrefix(request.URL, "//") {
				escaped := strings.TrimRight(base.EscapedPath(), "/") + "/" + strings.TrimLeft(address.EscapedPath(), "/")
				path, err := url.PathUnescape(escaped)
				if err != nil {
					return nil, &Error{Code: "INVALID_URL"}
				}
				address.RawPath, address.Path = escaped, path
				address.Scheme, address.Host = base.Scheme, base.Host
			} else {
				address = base.ResolveReference(address)
			}
		}
		if !sameOrigin(address, base) {
			return nil, &Error{Code: "OUTSIDE_ORIGIN"}
		}
	}
	if !validURL(address) || address.Fragment != "" {
		return nil, &Error{Code: "INVALID_URL"}
	}
	parameters := address.Query()
	for key, values := range request.Query {
		if c.appendQuery {
			parameters[key] = append(parameters[key], values...)
		} else {
			parameters[key] = values
		}
	}
	address.RawQuery = parameters.Encode()
	return address, nil
}

func requestBody(value any) (io.Reader, string, error) {
	switch body := value.(type) {
	case nil:
		return nil, "", nil
	case io.Reader:
		return body, "", nil
	case string:
		return strings.NewReader(body), "text/plain; charset=utf-8", nil
	case []byte:
		return bytes.NewReader(body), "application/octet-stream", nil
	default:
		encoded, err := json.Marshal(value)
		if err != nil {
			return nil, "", &Error{Code: "INVALID_BODY"}
		}
		return bytes.NewReader(encoded), "application/json", nil
	}
}

// Open starts an HTTP request with request-scoped cancellation. A valid HTTP
// status returns a readable body, including status codes from error responses.
func (c *NativeClient) Open(ctx context.Context, request Request) (out StreamResponse, err error) {
	target, err := c.url(request)
	if err != nil {
		return out, err
	}
	body, mediaType, err := requestBody(request.Body)
	if err != nil {
		return out, err
	}
	timeout := request.Timeout
	if timeout < 0 {
		return out, &Error{Code: "INVALID_TIMEOUT"}
	}
	if timeout == 0 {
		timeout = c.timeout
	}
	bounded, cancel := context.WithTimeout(ctx, timeout)
	req, err := http.NewRequestWithContext(bounded, request.Method, target.String(), body)
	if err != nil {
		cancel()
		return out, &Error{Code: "INVALID_REQUEST"}
	}
	if c.header != nil {
		req.Header = c.header.Clone()
	}
	for key, values := range request.Header {
		req.Header.Del(key)
		for _, value := range values {
			req.Header.Add(key, value)
		}
	}
	if mediaType != "" && req.Header.Get("Content-Type") == "" {
		req.Header.Set("Content-Type", mediaType)
	}
	resp, err := c.http.Do(req)
	if err != nil {
		defer cancel()
		return out, classify(ctx, bounded, err)
	}
	out.Status, out.Header = resp.StatusCode, resp.Header.Clone()
	_, out.StatusText, _ = strings.Cut(resp.Status, " ")
	out.Body = &streamBody{source: resp.Body, original: ctx, bounded: bounded, cancel: cancel}
	return out, nil
}

// Do executes and reads a bounded response.
func (c *NativeClient) Do(ctx context.Context, request Request) (out Response, err error) {
	stream, err := c.Open(ctx, request)
	if err != nil {
		return out, err
	}
	defer stream.Body.Close()
	out.Status, out.StatusText, out.Header = stream.Status, stream.StatusText, stream.Header
	out.Body, err = io.ReadAll(io.LimitReader(stream.Body, c.maxBytes+1))
	if err != nil {
		return out, err
	}
	if int64(len(out.Body)) > c.maxBytes {
		out.Body = nil
		return out, &Error{Code: "RESPONSE_TOO_LARGE", Status: out.Status}
	}
	if out.Status < 200 || out.Status >= 300 {
		return out, &Error{Code: "UPSTREAM_STATUS", Status: out.Status}
	}
	return out, nil
}

type streamBody struct {
	source            io.ReadCloser
	original, bounded context.Context
	cancel            context.CancelFunc
}

func (b *streamBody) Read(buffer []byte) (int, error) {
	n, err := b.source.Read(buffer)
	if err != nil && !errors.Is(err, io.EOF) {
		err = classify(b.original, b.bounded, err)
	}
	return n, err
}

func (b *streamBody) Close() error {
	defer b.cancel()
	return b.source.Close()
}

func classify(original, bounded context.Context, err error) error {
	// net/http errors can carry the full URL, including vendor keys.
	if errors.Is(original.Err(), context.Canceled) {
		return &Error{Code: "CANCELED", Aborted: true, Cause: context.Canceled}
	}
	var socket net.Error
	if errors.Is(bounded.Err(), context.DeadlineExceeded) || errors.As(err, &socket) && socket.Timeout() {
		return &Error{Code: "TIMEOUT", Timeout: true, Cause: context.DeadlineExceeded}
	}
	return &Error{Code: "TRANSPORT"}
}
