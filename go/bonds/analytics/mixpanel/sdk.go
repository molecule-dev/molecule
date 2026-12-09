package mixpanel

import (
	"context"
	"errors"
	"io"
	"maps"
	"net/http"
	"net/url"
	"strings"
	"time"

	sdk "github.com/mixpanel/mixpanel-go"

	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

type sdkOperations interface {
	sdk.Ingestion
	sdk.Identity
}

// SDKClient exposes the official Mixpanel ingestion and identity methods.
// Its event builders keep credentials out of values returned to the caller.
type SDKClient struct {
	sdkOperations
	client *sdk.ApiClient
}

// NewSDKClient creates a direct Mixpanel SDK client with a scoped project token.
func NewSDKClient(token, host string) (*SDKClient, error) {
	config := withEnvironment(Config{Token: token, Endpoint: host})
	if config.Token == "" {
		return nil, notConfigured()
	}
	host = endpoint(config)
	const timeout = 10 * time.Second
	if _, err := vendorwire.NewWithoutRedirects(host, timeout, nil); err != nil {
		return nil, err
	}
	origin, err := url.Parse(host)
	if err != nil {
		return nil, errors.New("mixpanel: invalid SDK endpoint")
	}
	httpClient := &http.Client{
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		Timeout:       timeout,
		Transport:     sdkOrigin{origin: origin},
	}
	client := sdk.NewApiClient(config.Token, sdk.ProxyApiLocation(host), sdk.HttpClient(httpClient))
	return &SDKClient{sdkOperations: client, client: client}, nil
}

func (*SDKClient) String() string               { return "Mixpanel SDK client" }
func (c *SDKClient) GoString() string           { return c.String() }
func (*SDKClient) MarshalJSON() ([]byte, error) { return []byte(`{}`), nil }

// NewEvent creates a caller-owned event with the given distinct ID.
func (c *SDKClient) NewEvent(name, distinctID string, properties map[string]any) *sdk.Event {
	event := c.client.NewEvent(name, distinctID, maps.Clone(properties))
	delete(event.Properties, "token")
	return event
}

// Track sends a batch using the configured project and leaves caller events intact.
func (c *SDKClient) Track(ctx context.Context, events []*sdk.Event) error {
	if len(events) > sdk.MaxTrackEvents {
		return errors.New("mixpanel: event batch exceeds the SDK limit")
	}
	batch := make([]*sdk.Event, len(events))
	for index, event := range events {
		if event == nil {
			return errors.New("mixpanel: nil SDK event")
		}
		distinctID, _ := event.Properties["distinct_id"].(string)
		batch[index] = c.client.NewEvent(event.Name, distinctID, maps.Clone(event.Properties))
	}
	return c.client.Track(ctx, batch)
}

// Alias assigns the second identifier to the first, existing distinct ID.
func (c *SDKClient) Alias(ctx context.Context, distinctID, aliasID string) error {
	return c.client.Alias(ctx, aliasID, distinctID)
}

type sdkOrigin struct{ origin *url.URL }

func (s sdkOrigin) RoundTrip(request *http.Request) (*http.Response, error) {
	if request.URL.Scheme != s.origin.Scheme || !strings.EqualFold(request.URL.Host, s.origin.Host) {
		return nil, errors.New("mixpanel: SDK request must use its configured origin")
	}
	response, err := http.DefaultTransport.RoundTrip(request)
	if err != nil {
		return nil, err
	}
	path := strings.TrimRight(request.URL.Path, "/")
	track := strings.HasSuffix(path, "/track")
	verbose := track && request.URL.Query().Get("verbose") == "1"
	usesAcknowledgement := track || strings.HasSuffix(path, "/engage") || strings.HasSuffix(path, "/groups")
	if response.StatusCode >= 200 && response.StatusCode < 300 && !usesAcknowledgement {
		return response, nil
	}
	defer response.Body.Close()
	body := `{"status":0,"error":"Mixpanel Server Error"}`
	if response.StatusCode == http.StatusOK {
		raw, err := io.ReadAll(io.LimitReader(response.Body, (1<<20)+1))
		accepted := err == nil && len(raw) <= 1<<20 && acknowledged(raw)
		if verbose {
			if accepted {
				body = `{"status":1}`
			}
		} else {
			body = "0"
			if accepted {
				body = "1"
			}
		}
	}
	response.Body = io.NopCloser(strings.NewReader(body))
	response.ContentLength = int64(len(body))
	response.Header.Del("Content-Encoding")
	response.Header.Del("Content-Length")
	return response, nil
}
