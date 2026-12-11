package redis

import (
	"errors"
	"net"
	"os"
	"strconv"

	native "github.com/redis/go-redis/v9"

	"github.com/molecule-dev/molecule/go/core/processlifecycle"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/queuelifecycle"
)

func connectionSettings(config Config) (*native.Options, error) {
	if config.URL == "" {
		config.URL = os.Getenv("REDIS_URL")
	}
	if config.URL != "" {
		settings, err := native.ParseURL(config.URL)
		if err != nil || settings.DB < 0 {
			return nil, errors.New("redis queue: invalid Redis URL")
		}
		return settings, nil
	}
	if config.Host == "" {
		config.Host = os.Getenv("REDIS_HOST")
		if config.Host == "" {
			config.Host = "localhost"
		}
	}
	if config.Port == 0 {
		config.Port = 6379
		if raw := os.Getenv("REDIS_PORT"); raw != "" {
			port, err := strconv.Atoi(raw)
			if err != nil || port < 1 {
				return nil, errors.New("redis queue: invalid Redis port")
			}
			config.Port = port
		}
	}
	if config.Port < 1 || config.Port > 65535 {
		return nil, errors.New("redis queue: invalid Redis port")
	}
	if config.Password == "" {
		config.Password = os.Getenv("REDIS_PASSWORD")
	}
	return &native.Options{Addr: net.JoinHostPort(config.Host, strconv.Itoa(config.Port)), Password: config.Password}, nil
}

// SecretDefinitions describes the optional managed Redis binding.
func SecretDefinitions() []secrets.Definition {
	optional, fallback := false, "redis://localhost:6379"
	return []secrets.Definition{{Key: "REDIS_URL", Required: &optional, Default: &fallback, Example: fallback,
		Description: "Redis connection URL — Redis connection string (redis:// or rediss:// for TLS). molecule.dev runs a Redis inside your app's container automatically (dev and production) — set this only to use an external/managed Redis; locally, the Docker Compose default works. Provisioned automatically in molecule.dev sandboxes."}}
}

// RegisterLifecycle binds a noncritical Redis readiness check and ordered shutdown.
func (p *Provider) RegisterLifecycle(bindings *processlifecycle.Bindings) (func(), error) {
	return queuelifecycle.Register(bindings, "Redis answers a queue command", p.Ping, p.Close)
}
