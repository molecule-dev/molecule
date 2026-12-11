package postgresql

import (
	"errors"
	"log/slog"
	"net"
	"net/url"
	"os"
	"strings"
	"sync"

	"github.com/jackc/pgx/v5/pgxpool"
)

var warnRelaxed sync.Once

const dsnSpace = " \t\n\r\v\f"

type connectionFailure struct{ cause error }

func (e *connectionFailure) Error() string {
	return "postgresql: could not connect to the configured database"
}
func (e *connectionFailure) Unwrap() error { return e.cause }

// IsLocalURL recognizes only actual loopback or socket hosts, plus an explicit
// sslmode=disable. Query parameters and user information cannot masquerade as
// the host.
func IsLocalURL(raw string) bool {
	settings, err := parseTLSSettings(raw)
	if err != nil {
		return false
	}
	if settings.mode == "no-verify" {
		raw = settings.withMode(raw, "require")
	}
	config, err := pgxpool.ParseConfig(raw)
	if err != nil {
		return false
	}
	return settings.mode == "disable" || allLocal(config)
}

func connectionConfig(raw string) (*pgxpool.Config, error) {
	settings, err := parseTLSSettings(raw)
	if err != nil {
		return nil, err
	}
	mode := settings.mode
	if mode == "" {
		mode = os.Getenv("PGSSLMODE")
	}
	privateCA := settings.root != "" || os.Getenv("PGSSLROOTCERT") != ""
	if mode == "no-verify" {
		if privateCA {
			return pgxpool.ParseConfig(settings.withMode(raw, "verify-full"))
		}
		return relaxedConfig(settings.withMode(raw, "require"))
	}
	config, err := pgxpool.ParseConfig(raw)
	if err != nil || mode != "" || settings.ssl != "" {
		return config, err
	}
	if allLocal(config) {
		return pgxpool.ParseConfig(settings.withMode(raw, "disable"))
	}
	if !privateCA && os.Getenv("DATABASE_SSL_REJECT_UNAUTHORIZED") == "false" {
		return relaxedConfig(settings.withMode(raw, "require"))
	}
	return pgxpool.ParseConfig(settings.withMode(raw, "verify-full"))
}

func relaxedConfig(raw string) (*pgxpool.Config, error) {
	config, err := pgxpool.ParseConfig(raw)
	if err == nil && !allLocal(config) {
		warnRelaxed.Do(func() { slog.Warn("PostgreSQL TLS certificate verification is disabled by configuration") })
	}
	return config, err
}

func allLocal(config *pgxpool.Config) bool {
	if !localHost(config.ConnConfig.Host) {
		return false
	}
	for _, fallback := range config.ConnConfig.Fallbacks {
		if !localHost(fallback.Host) {
			return false
		}
	}
	return true
}

func localHost(host string) bool {
	ip := net.ParseIP(host)
	return strings.HasPrefix(host, "/") || strings.EqualFold(host, "localhost") || ip != nil && ip.IsLoopback()
}

type tlsSettings struct {
	mode, root, ssl string
	uri             *url.URL
	query           url.Values
}

func parseTLSSettings(raw string) (tlsSettings, error) {
	if strings.HasPrefix(raw, "postgres://") || strings.HasPrefix(raw, "postgresql://") {
		uri, err := url.Parse(raw)
		if err != nil {
			return tlsSettings{}, errors.New("postgresql: invalid connection URL")
		}
		query, err := url.ParseQuery(uri.RawQuery)
		if err != nil {
			return tlsSettings{}, errors.New("postgresql: invalid connection parameters")
		}
		return tlsSettings{mode: query.Get("sslmode"), root: query.Get("sslrootcert"), ssl: query.Get("ssl"), uri: uri, query: query}, nil
	}
	var settings tlsSettings
	for len(raw) > 0 {
		key, rest, found := strings.Cut(raw, "=")
		if !found {
			break
		}
		var value string
		value, raw = nextSettingValue(strings.TrimLeft(rest, dsnSpace))
		switch strings.Trim(key, dsnSpace) {
		case "sslmode":
			settings.mode = value
		case "sslrootcert":
			settings.root = value
		}
	}
	return settings, nil
}

func nextSettingValue(input string) (string, string) {
	var result strings.Builder
	quoted := len(input) > 0 && input[0] == '\''
	if quoted {
		input = input[1:]
	}
	for i := 0; i < len(input); i++ {
		current := input[i]
		if quoted && current == '\'' || !quoted && strings.IndexByte(dsnSpace, current) >= 0 {
			return result.String(), input[i+1:]
		}
		if current == '\\' {
			i++
			if i == len(input) {
				break
			}
			current = input[i]
		}
		result.WriteByte(current)
	}
	return result.String(), ""
}

func (s tlsSettings) withMode(raw, mode string) string {
	if s.uri == nil {
		trailing := len(raw) - len(strings.TrimRight(raw, `\`))
		if trailing%2 == 1 {
			raw = raw[:len(raw)-1]
		}
		return raw + " sslmode=" + mode
	}
	s.query.Set("sslmode", mode)
	s.uri.RawQuery = s.query.Encode()
	return s.uri.String()
}
