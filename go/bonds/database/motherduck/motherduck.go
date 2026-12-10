// Package motherduck connects the DuckDB store to a MotherDuck catalog.
package motherduck

import (
	"context"
	"errors"
	"os"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/duckdb"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/secrets"
)

const (
	DefaultTokenEnv         = "MOTHERDUCK_TOKEN"
	DefaultConnectionString = "md:"
)

type Config struct {
	ConnectionString string `json:"-"`
	Token            string `json:"-"`
	TokenEnv         string
	AcquireTimeout   time.Duration
	Settings         map[string]string `json:"-"`
	ObserveFailure   database.Observer `json:"-"`
}

func (Config) String() string     { return "MotherDuck database configuration" }
func (c Config) GoString() string { return c.String() }

func resolve(cfg Config) (Config, error) {
	if cfg.ConnectionString == "" {
		cfg.ConnectionString = os.Getenv("MOTHERDUCK_DATABASE")
		if cfg.ConnectionString == "" {
			cfg.ConnectionString = DefaultConnectionString
		}
	}
	if cfg.TokenEnv == "" {
		cfg.TokenEnv = DefaultTokenEnv
	}
	if cfg.Token == "" {
		cfg.Token = os.Getenv(cfg.TokenEnv)
		if cfg.Token == "" {
			cfg.Token = os.Getenv("motherduck_token")
		}
	}
	if cfg.Token == "" {
		return Config{}, errors.Join(duckdb.ErrConfig, secrets.New(nil).NotConfigured(DefaultTokenEnv, "MotherDuck database"))
	}
	return cfg, nil
}

func Open(ctx context.Context, config Config) (*duckdb.Pool, error) {
	cfg, err := resolve(config)
	if err != nil {
		return nil, err
	}
	var observe database.Observer
	if cfg.ObserveFailure != nil {
		observe = func(failure database.Failure) {
			failure.Bond = "database-motherduck"
			cfg.ObserveFailure(failure)
		}
	}
	return duckdb.OpenMotherDuck(ctx, duckdb.MotherDuckConfig{
		ConnectionString: cfg.ConnectionString, Token: cfg.Token, AcquireTimeout: cfg.AcquireTimeout,
		Settings: cfg.Settings, ObserveFailure: observe,
	})
}
