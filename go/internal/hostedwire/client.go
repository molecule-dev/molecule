package hostedwire

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

const DefaultServicesURL = "https://api.molecule.dev/api/v1/services"
const projectKeyName = "MOLECULE_API_KEY"

// ProjectSecretDefinitions describes the shared key for hosted capabilities.
func ProjectSecretDefinitions() []secrets.Definition {
	required := true
	return []secrets.Definition{{Key: projectKeyName, Required: &required,
		Description: "molecule.dev project API key — Create one for your project with `mlcl apikey create --project <id> --name <name>` (keys start with mk_).",
		HelpURL:     "https://www.molecule.dev", Example: "mk_..."}}
}

// ProjectKey uses ambient credentials only for the configured hosted service.
func ProjectKey(explicit, endpoint string) string {
	if explicit != "" {
		return explicit
	}
	configured := strings.TrimRight(os.Getenv("MOLECULE_SERVICES_URL"), "/")
	if configured == "" {
		configured = DefaultServicesURL
	}
	if endpoint == configured {
		return os.Getenv(projectKeyName)
	}
	return ""
}

type Config struct {
	APIKey      string `json:"-"`
	ServicesURL string
	Timeout     time.Duration
	Client      httpclient.Client `json:"-"`
}

type Client struct {
	config Config
}

func (Config) String() string     { return "Molecule hosted service configuration" }
func (c Config) GoString() string { return c.String() }
func (Client) String() string     { return "Molecule hosted service client" }
func (c Client) GoString() string { return c.String() }

type ServiceError struct {
	Status     int
	Key        string
	RetryAfter *time.Duration
	Hint       string
}

func (e *ServiceError) Error() string {
	message := fmt.Sprintf("Molecule hosted service: HTTP %d", e.Status)
	if e.Key != "" {
		message = fmt.Sprintf("Molecule hosted service: %s (HTTP %d)", e.Key, e.Status)
	}
	if e.Hint != "" {
		message += ". " + e.Hint
	}
	return message
}

func NewClient(cfg Config, maxResponseBytes int64) (Client, error) {
	configured := strings.TrimRight(os.Getenv("MOLECULE_SERVICES_URL"), "/")
	if cfg.ServicesURL == "" {
		cfg.ServicesURL = configured
	}
	if cfg.ServicesURL == "" {
		cfg.ServicesURL = DefaultServicesURL
	}
	base, err := BaseURL(cfg.ServicesURL)
	if err != nil {
		return Client{}, err
	}
	cfg.ServicesURL = base
	cfg.APIKey = ProjectKey(cfg.APIKey, base)
	if cfg.Timeout == 0 {
		cfg.Timeout = time.Minute
	}
	if cfg.Timeout < 0 {
		return Client{}, ErrEndpoint
	}
	if cfg.Client == nil {
		cfg.Client, err = nethttp.New(nethttp.Config{BaseURL: base, Timeout: cfg.Timeout, MaxResponseBytes: maxResponseBytes, RejectRedirects: true})
		if err != nil {
			return Client{}, err
		}
	}
	return Client{config: cfg}, nil
}

// HasProjectKey reports whether the client can authenticate to its configured service.
func (c Client) HasProjectKey() bool { return c.config.APIKey != "" }

func Post[T any](ctx context.Context, client Client, path string, input any) (T, error) {
	return post[T](ctx, client, path, input, ErrorKey)
}

// PostWithKnownErrors applies the service's public error keys, or the common set when no keys are supplied.
func PostWithKnownErrors[T any](ctx context.Context, client Client, path string, input any, serviceKeys ...string) (T, error) {
	return post[T](ctx, client, path, input, func(body []byte) string { return knownErrorKey(body, serviceKeys) })
}

func post[T any](ctx context.Context, client Client, path string, input any, errorKey func([]byte) string) (T, error) {
	var zero T
	cfg := client.config
	if cfg.APIKey == "" {
		return zero, &ServiceError{Status: http.StatusUnauthorized, Key: "hostedServices.error.tokenInvalid"}
	}
	if cfg.Client == nil || !strings.HasPrefix(path, "/") || strings.HasPrefix(path, "//") {
		return zero, ErrEndpoint
	}
	value, response, err := httpclient.JSON[T](ctx, cfg.Client, httpclient.Request{
		Method: http.MethodPost, URL: cfg.ServicesURL + path, Timeout: cfg.Timeout,
		Header: http.Header{"Authorization": {"Bearer " + cfg.APIKey}, "Accept": {"application/json"}}, Body: input,
	})
	if ctx.Err() != nil {
		return zero, ctx.Err()
	}
	if response.Status < 100 || response.Status > 599 {
		return zero, &ServiceError{Status: http.StatusBadGateway}
	}
	if response.Status < 200 || response.Status > 299 {
		return zero, &ServiceError{Status: response.Status, Key: errorKey(response.Body),
			RetryAfter: vendorwire.RetryAfter(response.Header.Get("Retry-After"), time.Now())}
	}
	if err != nil {
		return zero, &ServiceError{Status: http.StatusBadGateway}
	}
	return value, nil
}
