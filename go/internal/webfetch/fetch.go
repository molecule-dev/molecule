// Package webfetch fetches untrusted pages through a bounded public-address transport.
package webfetch

import (
	"compress/gzip"
	"compress/zlib"
	"context"
	"errors"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"time"

	"github.com/andybalholm/brotli"

	"github.com/molecule-dev/molecule/go/internal/publicnet"
)

type Code string

const (
	InvalidURL   Code = "invalid-url"
	Protocol     Code = "unsupported-protocol"
	Private      Code = "private-network-blocked"
	HTTPStatus   Code = "http-error"
	ContentType  Code = "unsupported-content-type"
	Redirects    Code = "too-many-redirects"
	Timeout      Code = "timeout"
	Fetch        Code = "fetch-failed"
	ResponseSize Code = "response-too-large"
)

type Failure struct {
	Code   Code
	Status int
}

func (e *Failure) Error() string {
	if e.Status != 0 {
		return fmt.Sprintf("web fetch: %s (HTTP %d)", e.Code, e.Status)
	}
	return "web fetch: " + string(e.Code)
}

type Config struct {
	Timeout      time.Duration
	MaxBodyBytes int64
	MaxRedirects *int
	UserAgent    string
	AllowPrivate bool
	Resolver     publicnet.Resolver
}

type Request struct {
	Accept              []string
	AcceptHeader        string
	AcceptLanguage      string
	AllowMissing        bool
	AllowTruncate       bool
	AllowHTTPError      bool
	Decompress          bool
	AllRedirectStatuses bool
}

type Response struct {
	Body        []byte
	FinalURL    string
	ContentType string
	Status      int
	Truncated   bool
}

type Client struct {
	config Config
	native *http.Client
}

func New(config Config) (*Client, error) {
	if config.Timeout == 0 {
		config.Timeout = 5 * time.Second
	}
	if config.MaxBodyBytes == 0 {
		config.MaxBodyBytes = 1 << 20
	}
	redirects := 5
	if config.MaxRedirects != nil {
		redirects = *config.MaxRedirects
	}
	if config.Timeout < 0 || config.MaxBodyBytes < 1 || config.MaxBodyBytes > 32<<20 ||
		redirects < 0 || redirects > 20 || strings.ContainsAny(config.UserAgent, "\r\n\x00") || len(config.UserAgent) > 1024 {
		return nil, &Failure{Code: Fetch}
	}
	config.MaxRedirects = &redirects
	dialer := &net.Dialer{Timeout: config.Timeout}
	transport := &http.Transport{DialContext: dialer.DialContext, ForceAttemptHTTP2: true,
		MaxResponseHeaderBytes: 64 << 10, MaxIdleConnsPerHost: 2, IdleConnTimeout: 45 * time.Second}
	if !config.AllowPrivate {
		resolver := config.Resolver
		if resolver == nil {
			resolver = net.DefaultResolver
		}
		transport.DialContext = publicnet.Dial(resolver, dialer.DialContext)
	}
	native := &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	return &Client{config, native}, nil
}

func Validate(raw string, allowPrivate bool) (*url.URL, error) {
	if raw == "" || len(raw) > 8192 {
		return nil, &Failure{Code: InvalidURL}
	}
	value, err := url.Parse(raw)
	if err != nil || value.User != nil || value.Scheme == "" {
		return nil, &Failure{Code: InvalidURL}
	}
	if value.Scheme != "https" && value.Scheme != "http" {
		return nil, &Failure{Code: Protocol}
	}
	if value.Hostname() == "" || value.Opaque != "" {
		return nil, &Failure{Code: InvalidURL}
	}
	if !allowPrivate && !publicnet.AcceptableHost(value.Hostname()) {
		return nil, &Failure{Code: Private}
	}
	return value, nil
}

// PrivateHost reports whether a hostname is explicitly local or a nonpublic IP literal.
func PrivateHost(host string) bool {
	return !publicnet.AcceptableHost(strings.TrimSuffix(strings.TrimPrefix(host, "["), "]"))
}

// PrivateAddress reports whether an address cannot be used for a public HTTP request.
func PrivateAddress(address netip.Addr) bool { return !publicnet.PublicIP(address) }

// CheckPublicHost validates all DNS answers without connecting to the host.
func CheckPublicHost(ctx context.Context, host string, resolver publicnet.Resolver) error {
	host = strings.TrimSuffix(strings.TrimPrefix(host, "["), "]")
	if _, err := publicnet.Resolve(ctx, resolver, host); err != nil {
		return classify(ctx, err)
	}
	return nil
}

func (c *Client) Validate(target string) error {
	_, err := Validate(target, c.config.AllowPrivate)
	return err
}

func (c *Client) Get(ctx context.Context, target string, request Request) (Response, error) {
	ctx, cancel := context.WithTimeout(ctx, c.config.Timeout)
	defer cancel()
	for hop := 0; ; hop++ {
		address, err := Validate(target, c.config.AllowPrivate)
		if err != nil {
			return Response{}, err
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, address.String(), nil)
		if err != nil {
			return Response{}, &Failure{Code: InvalidURL}
		}
		accept := request.AcceptHeader
		if accept == "" {
			accept = strings.Join(request.Accept, ", ")
		}
		if accept != "" {
			req.Header.Set("Accept", accept)
		}
		if request.AcceptLanguage != "" {
			req.Header.Set("Accept-Language", request.AcceptLanguage)
		}
		if request.Decompress {
			req.Header.Set("Accept-Encoding", "gzip, deflate, br")
		}
		if c.config.UserAgent != "" {
			req.Header.Set("User-Agent", c.config.UserAgent)
		}
		res, err := c.native.Do(req)
		if err != nil {
			return Response{}, classify(ctx, err)
		}
		if !redirectStatus(res.StatusCode, request.AllRedirectStatuses) {
			return c.read(ctx, res, address, request)
		}
		location, err := res.Location()
		if errors.Is(err, http.ErrNoLocation) && request.AllowHTTPError {
			return c.read(ctx, res, address, request)
		}
		res.Body.Close()
		if hop >= *c.config.MaxRedirects {
			return Response{}, &Failure{Code: Redirects, Status: res.StatusCode}
		}
		if err != nil {
			return Response{}, &Failure{Code: HTTPStatus, Status: res.StatusCode}
		}
		target = address.ResolveReference(location).String()
	}
}

func redirectStatus(status int, all bool) bool {
	if all {
		return status >= 300 && status < 400
	}
	switch status {
	case 301, 302, 303, 307, 308:
		return true
	default:
		return false
	}
}

func (c *Client) read(ctx context.Context, response *http.Response, address *url.URL, request Request) (Response, error) {
	defer response.Body.Close()
	if !request.AllowHTTPError && (response.StatusCode < 200 || response.StatusCode > 299) {
		return Response{}, &Failure{Code: HTTPStatus, Status: response.StatusCode}
	}
	contentType := response.Header.Get("Content-Type")
	mimeType, _, _ := mime.ParseMediaType(contentType)
	if !acceptable(mimeType, request) {
		return Response{}, &Failure{Code: ContentType, Status: response.StatusCode}
	}
	var source io.Reader = response.Body
	if request.Decompress {
		encodings := strings.Split(strings.Join(response.Header.Values("Content-Encoding"), ","), ",")
		if len(encodings) > 4 {
			return Response{}, &Failure{Code: Fetch, Status: response.StatusCode}
		}
		for i := len(encodings) - 1; i >= 0; i-- {
			coding := strings.ToLower(strings.TrimSpace(encodings[i]))
			var decoded io.ReadCloser
			var err error
			switch coding {
			case "", "identity":
				continue
			case "gzip", "x-gzip":
				decoded, err = gzip.NewReader(source)
			case "deflate":
				decoded, err = zlib.NewReader(source)
			case "br":
				source = brotli.NewReader(source)
				continue
			default:
				return Response{}, &Failure{Code: Fetch, Status: response.StatusCode}
			}
			if err != nil {
				return Response{}, classify(ctx, err)
			}
			defer decoded.Close()
			source = decoded
		}
	}
	body, err := io.ReadAll(io.LimitReader(source, c.config.MaxBodyBytes+1))
	if err != nil {
		return Response{}, classify(ctx, err)
	}
	truncated := int64(len(body)) > c.config.MaxBodyBytes
	if truncated {
		if !request.AllowTruncate {
			return Response{}, &Failure{Code: ResponseSize, Status: response.StatusCode}
		}
		body = body[:c.config.MaxBodyBytes]
	}
	return Response{Body: body, FinalURL: address.String(), ContentType: contentType, Status: response.StatusCode, Truncated: truncated}, nil
}

func acceptable(value string, request Request) bool {
	if value == "" {
		return request.AllowMissing
	}
	for _, item := range request.Accept {
		if strings.HasPrefix(value, strings.ToLower(item)) {
			return true
		}
	}
	return len(request.Accept) == 0
}

func classify(ctx context.Context, err error) error {
	if errors.Is(ctx.Err(), context.Canceled) {
		return context.Canceled
	}
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return &Failure{Code: Timeout}
	}
	if errors.Is(err, publicnet.ErrDestination) {
		return &Failure{Code: Private}
	}
	return &Failure{Code: Fetch}
}
