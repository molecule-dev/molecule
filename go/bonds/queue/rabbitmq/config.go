package rabbitmq

import (
	"context"
	"errors"
	"net"
	"net/url"
	"os"
	"strconv"

	"github.com/molecule-dev/molecule/go/core/processlifecycle"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/queuelifecycle"
)

// ConfigFromEnvironment reads the broker URL or builds it from its components.
func ConfigFromEnvironment() (Config, error) {
	if address := os.Getenv("RABBITMQ_URL"); address != "" {
		return Config{URL: address}, nil
	}
	port := envOrDefault("RABBITMQ_PORT", "5672")
	if value, err := strconv.ParseUint(port, 10, 16); err != nil || value == 0 {
		return Config{}, errors.New("rabbitmq: invalid port")
	}
	address := url.URL{
		Scheme: "amqp",
		User:   url.UserPassword(envOrDefault("RABBITMQ_USER", "guest"), envOrDefault("RABBITMQ_PASSWORD", "guest")),
		Host:   net.JoinHostPort(envOrDefault("RABBITMQ_HOST", "localhost"), port),
		Path:   "/" + envOrDefault("RABBITMQ_VHOST", "/"),
	}
	return Config{URL: address.String()}, nil
}

func envOrDefault(key, fallback string) string {
	if value, ok := os.LookupEnv(key); ok {
		return value
	}
	return fallback
}

// OpenFromEnvironment connects using the standard RabbitMQ settings.
func OpenFromEnvironment(ctx context.Context) (*Provider, error) {
	config, err := ConfigFromEnvironment()
	if err != nil {
		return nil, err
	}
	return Open(ctx, config)
}

// SecretDefinitions describes broker configuration without reading its values.
func SecretDefinitions() []secrets.Definition {
	required := true
	defaultURL := "amqp://localhost"
	return []secrets.Definition{{
		Key: "RABBITMQ_URL", Description: "RabbitMQ connection URL — AMQP connection URL of your RabbitMQ instance.",
		Required: &required, Example: "amqp://guest:guest@localhost:5672", Default: &defaultURL,
	}}
}

// RegisterLifecycle binds a noncritical queue readiness check and ordered shutdown.
func (p *Provider) RegisterLifecycle(bindings *processlifecycle.Bindings) (func(), error) {
	return queuelifecycle.Register(bindings, "RabbitMQ answers an AMQP round trip", p.Ping, p.Close)
}
