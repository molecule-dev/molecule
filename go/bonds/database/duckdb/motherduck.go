package duckdb

import (
	"context"
	"crypto/sha256"
	"fmt"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
)

var motherDuckName = regexp.MustCompile(`^md:[A-Za-z0-9_.-]{0,128}$`)

// MotherDuckConfig supplies a credential-bound remote DuckDB catalog.
type MotherDuckConfig struct {
	ConnectionString string
	Token            string
	Settings         map[string]string
	AcquireTimeout   time.Duration
	ObserveFailure   database.Observer
}

func (MotherDuckConfig) String() string     { return "MotherDuck database configuration" }
func (c MotherDuckConfig) GoString() string { return c.String() }

func motherDuckDSN(config MotherDuckConfig) (string, string, error) {
	if !motherDuckName.MatchString(config.ConnectionString) || config.Token == "" || len(config.Token) > 8192 ||
		strings.ContainsAny(config.Token, "\r\n\x00") {
		return "", "", ErrConfig
	}
	options := url.Values{"motherduck_token": {config.Token}}
	for key, value := range config.Settings {
		if !validSetting.MatchString(key) || key == "motherduck_token" || len(value) > 4096 || strings.ContainsAny(value, "\r\n\x00") {
			return "", "", ErrConfig
		}
		options.Set(key, value)
	}
	settings := options.Encode()
	key := fmt.Sprintf("%x", sha256.Sum256([]byte(config.ConnectionString+"\x00"+settings)))
	return settings, key, nil
}

// OpenMotherDuck scopes the native driver's process cache to one credential
// identity per catalog. Changing the credential requires a new process.
func OpenMotherDuck(ctx context.Context, cfg MotherDuckConfig) (*Pool, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	settings, key, err := motherDuckDSN(cfg)
	if err != nil || cfg.AcquireTimeout < 0 {
		return nil, ErrConfig
	}
	if cfg.AcquireTimeout == 0 {
		cfg.AcquireTimeout = DefaultAcquire
	}
	backend, err := openFile(cfg.ConnectionString, settings, key, true)
	if err != nil {
		return nil, err
	}
	pool := &Pool{path: cfg.ConnectionString, backend: backend, acquire: cfg.AcquireTimeout, observe: cfg.ObserveFailure}
	if err := pool.Ping(ctx); err != nil {
		_ = pool.Close()
		return nil, err
	}
	return pool, nil
}
