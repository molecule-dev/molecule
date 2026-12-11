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
	ConnectionString string            `json:"-"`
	Token            string            `json:"-"`
	Settings         map[string]string `json:"-"`
	AcquireTimeout   time.Duration
	ObserveFailure   database.Observer `json:"-"`
}

func (MotherDuckConfig) String() string     { return "MotherDuck database configuration" }
func (c MotherDuckConfig) GoString() string { return c.String() }

func motherDuckDSN(config MotherDuckConfig) (string, string, string, error) {
	catalog, query, _ := strings.Cut(config.ConnectionString, "?")
	if !motherDuckName.MatchString(catalog) || len(query) > 32<<10 || config.Token == "" || len(config.Token) > 8192 ||
		strings.ContainsAny(config.Token, "\r\n\x00") {
		return "", "", "", ErrConfig
	}
	options, err := url.ParseQuery(query)
	if err != nil {
		return "", "", "", ErrConfig
	}
	for key, values := range options {
		if len(values) != 1 || !validMotherDuckSetting(key, values[0]) {
			return "", "", "", ErrConfig
		}
	}
	// Explicit settings take precedence over DSN parameters. The dedicated
	// credential field is the only source of the driver's authentication token.
	for key, value := range config.Settings {
		if !validMotherDuckSetting(key, value) {
			return "", "", "", ErrConfig
		}
		options.Set(key, value)
	}
	options.Set("motherduck_token", config.Token)
	settings := options.Encode()
	identity := fmt.Sprintf("%x", sha256.Sum256([]byte(catalog+"\x00"+settings)))
	return catalog, settings, identity, nil
}

func validMotherDuckSetting(key, value string) bool {
	return validSetting.MatchString(key) && key != "motherduck_token" && len(value) <= 4096 && !strings.ContainsAny(value, "\r\n\x00")
}

// OpenMotherDuck scopes the native driver's process cache to one credential
// identity per catalog. Changing the credential requires a new process.
func OpenMotherDuck(ctx context.Context, cfg MotherDuckConfig) (*Pool, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	catalog, settings, key, err := motherDuckDSN(cfg)
	if err != nil || cfg.AcquireTimeout < 0 {
		return nil, ErrConfig
	}
	if cfg.AcquireTimeout == 0 {
		cfg.AcquireTimeout = DefaultAcquire
	}
	backend, err := openFile(catalog, settings, key, true)
	if err != nil {
		return nil, err
	}
	pool := &Pool{path: catalog, backend: backend, acquire: cfg.AcquireTimeout, observe: cfg.ObserveFailure}
	if err := pool.Ping(ctx); err != nil {
		_ = pool.Close()
		return nil, err
	}
	return pool, nil
}
