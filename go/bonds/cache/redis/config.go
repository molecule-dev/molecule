package redis

import (
	"errors"
	"net"
	"os"
	"strconv"
	"time"

	native "github.com/redis/go-redis/v9"

	"github.com/molecule-dev/molecule/go/core/secrets"
)

// Config selects the Redis connection and an explicit application namespace.
type Config struct {
	URL       string `json:"-"`
	Host      string
	Port      int
	Password  string `json:"-"`
	Database  int
	Namespace string
	// TypeScriptPrefix explicitly shares raw Redis keys with a TypeScript cache.
	// Use its application-specific prefix including the final colon.
	TypeScriptPrefix string
	DefaultTTL       time.Duration
	CommandTimeout   time.Duration
	MaxRetries       *int
}

func (Config) String() string     { return "Redis cache configuration" }
func (c Config) GoString() string { return c.String() }

// SecretDefinitions describes the optional managed Redis binding.
func SecretDefinitions() []secrets.Definition {
	optional, fallback := false, "redis://localhost:6379"
	return []secrets.Definition{{Key: "REDIS_URL", Required: &optional, Default: &fallback, Example: fallback,
		Description: "Redis connection URL — Redis connection string (redis:// or rediss:// for TLS). molecule.dev runs a Redis inside your app's container automatically (dev and production) — set this only to use an external/managed Redis; locally, the Docker Compose default works. Provisioned automatically in molecule.dev sandboxes."}}
}

func settings(config Config) (*native.Options, error) {
	if config.CommandTimeout < 0 || config.MaxRetries != nil && *config.MaxRetries < 0 {
		return nil, errors.New("cache redis: invalid command timeout or retry count")
	}
	addressURL := config.URL
	if addressURL == "" && config.Host == "" && config.Port == 0 && config.Password == "" && config.Database == 0 {
		addressURL = os.Getenv("REDIS_URL")
	}
	var options *native.Options
	if addressURL != "" {
		var err error
		options, err = native.ParseURL(addressURL)
		if err != nil || options.DB < 0 {
			return nil, errors.New("cache redis: invalid Redis URL")
		}
	} else {
		var err error
		if value := os.Getenv("REDIS_PORT"); config.Port == 0 && value != "" {
			config.Port, err = strconv.Atoi(value)
			if config.Port < 1 {
				return nil, errors.New("cache redis: invalid port")
			}
		}
		if err != nil || config.Port < 0 || config.Port > 65535 || config.Database < 0 {
			return nil, errors.New("cache redis: invalid port or database index")
		}
		if config.Port == 0 {
			config.Port = 6379
		}
		if config.Host == "" {
			config.Host = os.Getenv("REDIS_HOST")
			if config.Host == "" {
				config.Host = "localhost"
			}
		}
		if config.Password == "" {
			config.Password = os.Getenv("REDIS_PASSWORD")
		}
		options = &native.Options{Addr: net.JoinHostPort(config.Host, strconv.Itoa(config.Port)), Password: config.Password, DB: config.Database}
	}
	options.ContextTimeoutEnabled = true
	if options.DialTimeout == 0 {
		options.DialTimeout = 2 * time.Second
	}
	if options.ReadTimeout == 0 {
		options.ReadTimeout = 2 * time.Second
	}
	if config.CommandTimeout > 0 {
		options.ReadTimeout, options.WriteTimeout = config.CommandTimeout, config.CommandTimeout
	}
	if config.MaxRetries != nil {
		options.MaxRetries = *config.MaxRetries
		if options.MaxRetries == 0 {
			options.MaxRetries = -1
		}
	}
	return options, nil
}

// NewClient constructs a lazy native connection for direct Redis operations.
// The caller owns the client and supplies the keys used by raw Redis commands.
func NewClient(config Config) (*native.Client, error) {
	options, err := settings(config)
	if err != nil {
		return nil, err
	}
	return native.NewClient(options), nil
}
