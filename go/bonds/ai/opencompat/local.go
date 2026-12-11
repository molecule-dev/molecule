package opencompat

import (
	"strings"

	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/secrets"
)

const defaultLocalBaseURL = "http://localhost:11434/v1"

// LocalConfig overrides the local chat provider's environment configuration.
type LocalConfig struct {
	BaseURL     string
	Model       string
	APIKey      *string                    `json:"-"`
	OnRateLimit func(ai.RateLimitEvent)    `json:"-"`
	Client      httpclient.StreamingClient `json:"-"`
}

func (LocalConfig) String() string     { return "local AI configuration" }
func (c LocalConfig) GoString() string { return c.String() }

// NewLocal creates a keyless local provider by default. An environment key is
// scoped to the environment endpoint. A non-nil key overrides that setting,
// including an empty key that explicitly disables authentication.
func NewLocal(options LocalConfig) (*Provider, error) {
	cfg, err := Configuration("local")
	if err != nil {
		return nil, err
	}
	if options.BaseURL != "" {
		target := strings.TrimRight(options.BaseURL, "/") + "/chat/completions"
		if target != cfg.Endpoint {
			cfg.APIKey = ""
		}
		cfg.Endpoint = target
	}
	if options.Model != "" {
		cfg.DefaultModel = options.Model
	}
	if options.APIKey != nil {
		cfg.APIKey = *options.APIKey
	}
	cfg.OnRateLimit, cfg.Client = options.OnRateLimit, options.Client
	return New(cfg)
}

// LocalSecretDefinitions describes optional configuration for an application's
// secrets service. Construction never requires a key.
func LocalSecretDefinitions() []secrets.Definition {
	return []secrets.Definition{
		{
			Key: "LOCAL_AI_BASE_URL", Required: new(false), Default: new(defaultLocalBaseURL), Example: defaultLocalBaseURL,
			Description: "Base URL of the OpenAI-compatible local endpoint, including the version segment.",
		},
		{
			Key: "LOCAL_AI_API_KEY", Required: new(false),
			Description: "Optional authentication key for the configured local endpoint.",
		},
	}
}
