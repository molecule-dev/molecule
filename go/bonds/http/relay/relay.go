// Package relay uses the platform's authenticated, allowlisted HTTP egress relay.
package relay

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
)

const (
	DefaultMaxRedirects = 5
	DefaultRequestLimit = 4 << 20
	DefaultReplyLimit   = 16 << 20
)

type Kind string

const (
	Refused     Kind = "refused"
	Unavailable Kind = "unavailable"
	Protocol    Kind = "protocol"
	Redirect    Kind = "redirect"
	ConfigError Kind = "config"
	Unsupported Kind = "unsupported"
)

type Error struct {
	Kind   Kind
	Status int
}

func (e *Error) Error() string {
	if e.Status != 0 {
		return fmt.Sprintf("egress relay: %s (HTTP %d)", e.Kind, e.Status)
	}
	return fmt.Sprintf("egress relay: %s", e.Kind)
}

type RedirectPolicy uint8

const (
	FollowRedirects RedirectPolicy = iota
	ManualRedirects
	RejectRedirects
)

type Config struct {
	URL, Credential                   string
	Transport                         http.RoundTripper
	Bypass                            func(*url.URL) bool
	Timeout                           time.Duration
	MaxRedirects                      int
	RedirectPolicy                    RedirectPolicy
	MaxRequestBytes, MaxResponseBytes int64
}

func (Config) String() string     { return "Molecule egress relay configuration" }
func (c Config) GoString() string { return c.String() }

type Transport struct {
	direct                      http.RoundTripper
	address                     *url.URL
	authorization               string
	bypass                      func(*url.URL) bool
	timeout                     time.Duration
	redirects                   int
	redirectPolicy              RedirectPolicy
	requestLimit, responseLimit int64
}

var _ http.RoundTripper = (*Transport)(nil)

// New requires an explicit relay endpoint and an application-scoped credential.
func New(config Config) (*Transport, error) {
	environmentURL := os.Getenv("MOLECULE_EGRESS_RELAY_URL")
	if config.URL == "" {
		config.URL = environmentURL
	}
	if config.Credential == "" && config.URL == environmentURL {
		config.Credential = os.Getenv("MOLECULE_EGRESS_CREDENTIAL")
	}
	address, err := url.Parse(config.URL)
	if err != nil || !httpURL(address) || address.Fragment != "" || config.Timeout < 0 || config.MaxRedirects < 0 ||
		config.RedirectPolicy > RejectRedirects ||
		config.MaxRequestBytes < 0 || config.MaxResponseBytes < 0 || config.MaxRequestBytes > 32<<20 || config.MaxResponseBytes > 128<<20 {
		return nil, &Error{Kind: ConfigError}
	}
	host := address.Hostname()
	ip := net.ParseIP(host)
	if address.Scheme != "https" && !strings.EqualFold(host, "localhost") && (ip == nil || !ip.IsLoopback()) {
		return nil, &Error{Kind: ConfigError}
	}
	credential := strings.TrimSpace(config.Credential)
	if len(credential) >= 6 && strings.EqualFold(credential[:6], "basic ") {
		credential = strings.TrimSpace(credential[6:])
	}
	if credential == "" || len(credential) > 8192 || strings.ContainsAny(credential, "\r\n\x00") {
		return nil, &Error{Kind: ConfigError}
	}
	if strings.Contains(credential, ":") {
		credential = base64.StdEncoding.EncodeToString([]byte(credential))
	} else if _, err := base64.StdEncoding.DecodeString(credential); err != nil {
		if _, err := base64.RawStdEncoding.DecodeString(credential); err != nil {
			return nil, &Error{Kind: ConfigError}
		}
	}
	if config.Transport == nil {
		config.Transport = http.DefaultTransport
	}
	if config.Timeout == 0 {
		config.Timeout = 20 * time.Second
	}
	if config.MaxRedirects == 0 {
		config.MaxRedirects = DefaultMaxRedirects
	}
	if config.MaxRequestBytes == 0 {
		config.MaxRequestBytes = DefaultRequestLimit
	}
	if config.MaxResponseBytes == 0 {
		config.MaxResponseBytes = DefaultReplyLimit
	}
	return &Transport{
		direct: config.Transport, address: address, authorization: "Basic " + credential, bypass: config.Bypass,
		timeout: config.Timeout, redirects: config.MaxRedirects, redirectPolicy: config.RedirectPolicy,
		requestLimit: config.MaxRequestBytes, responseLimit: config.MaxResponseBytes,
	}, nil
}

func (*Transport) String() string     { return "Molecule egress relay transport" }
func (t *Transport) GoString() string { return t.String() }

func httpURL(address *url.URL) bool {
	return address != nil && (address.Scheme == "https" || address.Scheme == "http") &&
		address.Hostname() != "" && address.User == nil && address.Opaque == ""
}

func sameOrigin(left, right *url.URL) bool {
	return strings.EqualFold(left.Host, right.Host) && left.Scheme == right.Scheme
}

func (t *Transport) endpoint(address *url.URL) bool {
	return sameOrigin(address, t.address) && address.EscapedPath() == t.address.EscapedPath()
}

// HTTPClient uses an application-local transport. It strips upstream credentials when a redirect changes origin.
func (t *Transport) HTTPClient() *http.Client {
	return &http.Client{Timeout: t.timeout, Transport: t, CheckRedirect: func(next *http.Request, previous []*http.Request) error {
		if t.redirectPolicy == ManualRedirects {
			return http.ErrUseLastResponse
		}
		if t.redirectPolicy == RejectRedirects || len(previous) > t.redirects || !httpURL(next.URL) || t.endpoint(next.URL) {
			return &Error{Kind: Redirect}
		}
		if crossedOrigin(next.URL, previous) {
			// A preserved payload can contain credentials even when the caller set no auth header.
			if next.Body != nil && next.Body != http.NoBody {
				return &Error{Kind: Redirect}
			}
			for name := range next.Header {
				switch strings.ToLower(name) {
				case "accept", "accept-encoding", "accept-language", "user-agent":
				default:
					delete(next.Header, name)
				}
			}
		}
		if next.Method == http.MethodGet || next.Method == http.MethodHead {
			for _, name := range []string{"Content-Type", "Content-Length", "Content-Encoding", "Content-Language"} {
				next.Header.Del(name)
			}
		}
		return nil
	}}
}

func crossedOrigin(next *url.URL, previous []*http.Request) bool {
	first := previous[0].URL
	if !sameOrigin(next, first) {
		return true
	}
	for _, hop := range previous[1:] {
		if !sameOrigin(hop.URL, first) {
			return true
		}
	}
	return false
}

// Client adapts the relay to Molecule's scoped HTTP bond.
func (t *Transport) Client(cfg nethttp.Config) (*nethttp.Client, error) {
	cfg.Transport = t
	cfg.RejectRedirects = cfg.RejectRedirects || t.redirectPolicy != FollowRedirects
	return nethttp.New(cfg)
}

func (t *Transport) RoundTrip(original *http.Request) (*http.Response, error) {
	if original == nil {
		return nil, &Error{Kind: Unsupported}
	}
	if !httpURL(original.URL) {
		closeBody(original)
		return nil, &Error{Kind: Unsupported}
	}
	candidate := original.URL
	if t.endpoint(candidate) || t.bypass != nil && t.bypass(candidate) {
		return t.direct.RoundTrip(original)
	}
	return t.send(original)
}

func closeBody(request *http.Request) {
	if request.Body != nil {
		_ = request.Body.Close()
	}
}

func (t *Transport) send(original *http.Request) (*http.Response, error) {
	defer closeBody(original)
	target := *original.URL
	target.Fragment, target.RawFragment = "", ""
	payload := struct {
		URL        string            `json:"url"`
		Method     string            `json:"method"`
		Headers    map[string]string `json:"headers"`
		BodyBase64 *[]byte           `json:"bodyBase64,omitempty"`
	}{URL: target.String(), Method: original.Method, Headers: requestHeaders(original.Header)}
	if payload.Method == "" {
		payload.Method = http.MethodGet
	}
	if original.Body != nil && original.Body != http.NoBody {
		if original.ContentLength > t.requestLimit || original.Method == http.MethodGet || original.Method == http.MethodHead ||
			original.GetBody == nil && original.ContentLength <= 0 {
			return nil, &Error{Kind: Unsupported}
		}
		body, err := io.ReadAll(io.LimitReader(original.Body, t.requestLimit+1))
		if err != nil || int64(len(body)) > t.requestLimit {
			return nil, &Error{Kind: Unsupported}
		}
		payload.BodyBase64 = &body
	}
	data, err := json.Marshal(payload)
	if err != nil {
		return nil, &Error{Kind: Unsupported}
	}
	ctx, cancel := context.WithTimeout(original.Context(), t.timeout)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, t.address.String(), bytes.NewReader(data))
	if err != nil {
		return nil, &Error{Kind: ConfigError}
	}
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Authorization", t.authorization)
	response, err := t.direct.RoundTrip(request)
	if err != nil || response == nil {
		if response != nil && response.Body != nil {
			_ = response.Body.Close()
		}
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		return nil, &Error{Kind: Unavailable}
	}
	if response.Body == nil {
		return nil, &Error{Kind: Protocol, Status: response.StatusCode}
	}
	defer response.Body.Close()
	if response.Header.Get("X-Relay-Error") == "1" {
		return nil, &Error{Kind: Refused, Status: response.StatusCode}
	}
	if response.StatusCode != http.StatusOK {
		return nil, &Error{Kind: Unavailable, Status: response.StatusCode}
	}
	status, err := strconv.Atoi(response.Header.Get("X-Relay-Status"))
	if err != nil || status < 200 || status > 599 {
		return nil, &Error{Kind: Protocol, Status: response.StatusCode}
	}
	result := &http.Response{
		StatusCode: status, Status: strconv.Itoa(status) + " " + http.StatusText(status),
		Header: responseHeaders(response.Header), Request: original, Proto: "HTTP/1.1", ProtoMajor: 1, ProtoMinor: 1,
		Body: http.NoBody,
	}
	if original.Method == http.MethodHead || status == 204 || status == 205 || status == 304 {
		return result, nil
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, t.responseLimit+1))
	if err != nil || int64(len(body)) > t.responseLimit {
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			return nil, err
		}
		return nil, &Error{Kind: Protocol}
	}
	result.Body, result.ContentLength = io.NopCloser(bytes.NewReader(body)), int64(len(body))
	return result, nil
}

func requestHeaders(input http.Header) map[string]string {
	output := make(map[string]string, len(input))
	connection := listedHopHeaders(input)
	for header, values := range input {
		name := strings.ToLower(header)
		if !hopHeader(name) && !connection[name] && name != "host" && name != "content-length" && name != "proxy-authorization" {
			output[name] = strings.Join(values, ", ")
		}
	}
	return output
}

func responseHeaders(input http.Header) http.Header {
	output := input.Clone()
	connection := listedHopHeaders(input)
	for key := range output {
		name := strings.ToLower(key)
		if hopHeader(name) || connection[name] || name == "x-relay-status" || name == "x-relay-error" ||
			strings.HasPrefix(name, "access-control-") || name == "content-length" {
			delete(output, key)
		}
	}
	return output
}

func listedHopHeaders(header http.Header) map[string]bool {
	values := header.Values("Connection")
	names := make(map[string]bool)
	for _, value := range values {
		for part := range strings.SplitSeq(value, ",") {
			names[strings.ToLower(strings.TrimSpace(part))] = true
		}
	}
	return names
}

func hopHeader(name string) bool {
	switch name {
	case "connection", "keep-alive", "proxy-authenticate", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade":
		return true
	default:
		return false
	}
}
