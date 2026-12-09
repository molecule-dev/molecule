// Package moleculewire scopes authenticated requests to the configured Molecule services endpoint.
package moleculewire

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/httpclient"
)

const DefaultServicesURL = "https://api.molecule.dev/api/v1/services"

type Config struct {
	APIKey      string `json:"-"`
	ServicesURL string
	Timeout     time.Duration
	Client      httpclient.Client `json:"-"`
}

func (Config) String() string     { return "Molecule service configuration" }
func (c Config) GoString() string { return c.String() }

type Transport struct {
	client       httpclient.Client
	key, baseURL string
	timeout      time.Duration
}

func (Transport) String() string     { return "Molecule service transport" }
func (t Transport) GoString() string { return t.String() }

type Error struct {
	Status   int
	ErrorKey string
}

func (e *Error) Error() string {
	if e.ErrorKey == "" {
		return fmt.Sprintf("molecule service: request failed (HTTP %d)", e.Status)
	}
	return fmt.Sprintf("molecule service: %s (HTTP %d)", e.ErrorKey, e.Status)
}

var stableErrorKey = regexp.MustCompile(`^(?:broker|hostedServices)\.error\.[A-Za-z][A-Za-z0-9.]{0,64}$`)

func New(config Config, timeout time.Duration, responseLimit int64) (Transport, error) {
	environmentURL := strings.TrimRight(os.Getenv("MOLECULE_SERVICES_URL"), "/")
	if config.ServicesURL == "" {
		config.ServicesURL = environmentURL
	}
	if config.ServicesURL == "" {
		config.ServicesURL = DefaultServicesURL
	}
	if config.Timeout == 0 {
		config.Timeout = timeout
	}
	base := strings.TrimRight(config.ServicesURL, "/")
	target, err := url.Parse(base)
	if err != nil || target.Hostname() == "" || target.Opaque != "" || target.User != nil || target.RawQuery != "" ||
		target.ForceQuery || target.Fragment != "" || config.Timeout < 0 {
		return Transport{}, errors.New("molecule service: invalid URL or timeout")
	}
	host := strings.ToLower(target.Hostname())
	ip := net.ParseIP(host)
	private := host == "localhost" || strings.HasSuffix(host, ".docker.internal") ||
		ip != nil && (ip.IsLoopback() || ip.To4() != nil && ip.IsPrivate())
	if target.Scheme != "https" && !(target.Scheme == "http" && private) {
		return Transport{}, errors.New("molecule service: URL requires HTTPS outside a private network")
	}
	if config.APIKey == "" && (base == DefaultServicesURL || base == environmentURL) {
		config.APIKey = os.Getenv("MOLECULE_API_KEY")
	}
	client := config.Client
	if client == nil {
		client, err = nethttp.New(nethttp.Config{BaseURL: base, Timeout: config.Timeout,
			MaxResponseBytes: responseLimit, RejectRedirects: true})
		if err != nil {
			return Transport{}, err
		}
	}
	return Transport{client: client, key: config.APIKey, baseURL: base, timeout: config.Timeout}, nil
}

func (transport Transport) Timeout() time.Duration { return transport.timeout }

func Post[T any](ctx context.Context, transport Transport, path string, body any) (T, error) {
	var zero T
	if transport.key == "" {
		return zero, &Error{Status: http.StatusUnauthorized, ErrorKey: "hostedServices.error.tokenInvalid"}
	}
	out, response, err := httpclient.JSON[T](ctx, transport.client, httpclient.Request{
		URL: transport.baseURL + path, Method: http.MethodPost, Body: body, Timeout: transport.timeout,
		Header: http.Header{"Authorization": {"Bearer " + transport.key}, "Accept": {"application/json"}},
	})
	if ctx.Err() != nil {
		return zero, ctx.Err()
	}
	if response.Status >= 300 || response.Status > 0 && response.Status < 200 {
		var rejected struct {
			Key string `json:"errorKey"`
		}
		_ = json.Unmarshal(response.Body, &rejected)
		if !stableErrorKey.MatchString(rejected.Key) {
			rejected.Key = ""
		}
		return zero, &Error{Status: response.Status, ErrorKey: rejected.Key}
	}
	if err != nil || response.Status == 0 {
		return zero, UpstreamError()
	}
	return out, nil
}

func InvalidInput() error {
	return &Error{Status: http.StatusBadRequest, ErrorKey: "hostedServices.error.invalidInput"}
}

func UpstreamError() error {
	return &Error{Status: http.StatusBadGateway, ErrorKey: "hostedServices.error.upstreamFailed"}
}
