package bullmq

import (
	"net"
	"net/url"
	"strconv"
	"strings"
)

// RedisConnectionOptions supplies discrete connection settings for BullMQ.
type RedisConnectionOptions struct {
	Host     string
	Port     uint16
	Username string `json:"-"`
	Password string `json:"-"`
	Database *int
	URL      string      `json:"-"`
	TLS      *TLSOptions `json:"-"`
}

func (RedisConnectionOptions) String() string           { return "BullMQ Redis connection options" }
func (options RedisConnectionOptions) GoString() string { return options.String() }

func resolveRedisURL(raw string, fallback *RedisConnectionOptions) (string, error) {
	if raw == "" && fallback != nil && fallback.URL != "" {
		raw = fallback.URL
	}
	if raw == "" && fallback == nil {
		return "redis://localhost:6379/0", nil
	}
	if fallback != nil && fallback.Database != nil && *fallback.Database < 0 {
		return "", ErrConfig
	}
	if raw == "" {
		host := strings.TrimSpace(fallback.Host)
		if host == "" {
			host = "localhost"
		}
		if strings.ContainsAny(host, "[]@/?#\x00\r\n\t ") {
			return "", ErrConfig
		}
		port := fallback.Port
		if port == 0 {
			port = 6379
		}
		raw = (&url.URL{Scheme: "redis", Host: net.JoinHostPort(host, strconv.Itoa(int(port)))}).String()
	}
	if len(raw) > 4096 {
		return "", ErrConfig
	}
	address, err := url.Parse(raw)
	if err != nil || address.Hostname() == "" || address.Fragment != "" || address.Scheme != "redis" && address.Scheme != "rediss" {
		return "", ErrConfig
	}
	if address.Path != "" && address.Path != "/" {
		dbText := strings.TrimPrefix(address.Path, "/")
		if db, err := strconv.Atoi(dbText); err != nil || db < 0 || strconv.Itoa(db) != dbText {
			return "", ErrConfig
		}
	}
	if fallback == nil {
		return raw, nil
	}
	if address.Port() == "" && fallback.Port != 0 {
		address.Host = net.JoinHostPort(address.Hostname(), strconv.Itoa(int(fallback.Port)))
	}
	username, password := fallback.Username, fallback.Password
	if address.User != nil {
		if value := address.User.Username(); value != "" {
			username = value
		}
		if value, _ := address.User.Password(); value != "" {
			password = value
		}
	}
	if password != "" {
		address.User = url.UserPassword(username, password)
	} else if username != "" {
		address.User = url.User(username)
	}
	if fallback.Database != nil && (address.Path == "" || address.Path == "/") {
		address.Path = "/" + strconv.Itoa(*fallback.Database)
		address.RawPath = ""
	}
	resolved := address.String()
	if len(resolved) > 4096 {
		return "", ErrConfig
	}
	return resolved, nil
}
