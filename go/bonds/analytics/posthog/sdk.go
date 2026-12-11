package posthog

import (
	"errors"
	"io"
	"log"
	"net/http"
	"net/url"
	"strings"
	"time"

	sdk "github.com/posthog/posthog-go"

	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

// NewSDKClient returns an independently owned, typed PostHog SDK client.
// Close it to flush queued events and release resources. With no configured
// key it returns the SDK's disabled client.
func NewSDKClient(apiKey, host string) (sdk.Client, error) {
	apiKey, host = deploymentCredentials(apiKey, host, true)
	if host == "" {
		host = defaultHost
	}
	const timeout = 10 * time.Second
	if _, err := vendorwire.NewWithoutRedirects(host, timeout, nil); err != nil {
		return nil, err
	}
	origin, err := url.Parse(host)
	if err != nil {
		return nil, errors.New("posthog: invalid SDK endpoint")
	}
	client, err := sdk.NewWithConfig(apiKey, sdk.Config{
		Endpoint: host, BatchSize: 20, Interval: 10 * time.Second,
		BatchUploadTimeout: timeout, ShutdownTimeout: timeout,
		Transport: sdkOrigin{origin}, Logger: sdk.StdLogger(log.New(io.Discard, "", 0), false),
	})
	if err != nil {
		return nil, errors.New("posthog: SDK configuration failed")
	}
	return sdkClient{Client: client}, nil
}

type sdkClient struct {
	sdk.Client
}

func (sdkClient) String() string               { return "PostHog SDK client" }
func (c sdkClient) GoString() string           { return c.String() }
func (sdkClient) MarshalJSON() ([]byte, error) { return []byte(`{}`), nil }

type sdkOrigin struct{ endpoint *url.URL }

func (s sdkOrigin) RoundTrip(request *http.Request) (*http.Response, error) {
	if request.URL.Scheme != s.endpoint.Scheme || !strings.EqualFold(request.URL.Host, s.endpoint.Host) {
		return nil, errors.New("posthog: SDK request must use its configured origin")
	}
	response, err := http.DefaultTransport.RoundTrip(request)
	if err == nil && response.StatusCode >= 300 && response.StatusCode < 400 {
		response.Header.Del("Location")
	}
	return response, err
}
