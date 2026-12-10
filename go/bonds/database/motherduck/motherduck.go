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

// SecretDefinitions describes the hosted catalog and the token needed to open it.
func SecretDefinitions() []secrets.Definition {
	required, optional := true, false
	defaultCatalog := DefaultConnectionString
	return []secrets.Definition{
		{
			Key:         DefaultTokenEnv,
			Description: `MotherDuck token — Create one in the MotherDuck UI (app.motherduck.com): Settings → "+ Create token". Read/Write by default, or Read Scaling; expiry optional.`,
			HelpURL:     "https://motherduck.com/docs/key-tasks/authenticating-and-connecting-to-motherduck/authenticating-to-motherduck",
			Required:    &required,
			Example:     "eyJhbGciOiJSUzI1NiIs… (the token the UI shows once at creation)",
		},
		{
			Key:         "MOTHERDUCK_DATABASE",
			Description: `MotherDuck database — The md: connection string: "md:" for the default database, or "md:my_db".`,
			Required:    &optional,
			Example:     "md:my_db",
			Default:     &defaultCatalog,
		},
	}
}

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
		service := secrets.New(nil)
		if err := service.Register(SecretDefinitions()...); err != nil {
			return Config{}, errors.Join(duckdb.ErrConfig, err)
		}
		return Config{}, errors.Join(duckdb.ErrConfig, service.NotConfigured(DefaultTokenEnv, "the MotherDuck database"))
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
