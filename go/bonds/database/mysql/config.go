//go:build !js

package mysql

import (
	"context"
	"errors"
	"net"
	"net/url"
	"os"
	"strconv"
	"strings"

	"github.com/molecule-dev/molecule/go/core/secrets"
)

// ConfigFromEnvironment resolves the application settings without starting a pool.
func ConfigFromEnvironment() (Config, error) {
	if address := strings.TrimSpace(os.Getenv("MYSQL_URL")); address != "" {
		if _, err := config(address); err != nil {
			return Config{}, err
		}
		return Config{URL: address}, nil
	}
	name := os.Getenv("MYSQL_DATABASE")
	if strings.TrimSpace(name) == "" {
		return Config{}, errors.New("mysql: configure MYSQL_URL or MYSQL_DATABASE")
	}
	host, port, user := os.Getenv("MYSQL_HOST"), os.Getenv("MYSQL_PORT"), os.Getenv("MYSQL_USER")
	if host == "" {
		host = "localhost"
	}
	if port == "" {
		port = "3306"
	}
	if value, err := strconv.ParseUint(port, 10, 16); err != nil || value == 0 {
		return Config{}, errors.New("mysql: MYSQL_PORT must be a valid TCP port")
	}
	if user == "" {
		user = "root"
	}
	address := url.URL{Scheme: "mysql", Host: net.JoinHostPort(host, port), Path: "/" + name, User: url.User(user)}
	if password, present := os.LookupEnv("MYSQL_PASSWORD"); present {
		address.User = url.UserPassword(user, password)
	}
	return Config{URL: address.String()}, nil
}

// OpenFromEnvironment opens the application pool after configuration has resolved.
func OpenFromEnvironment(ctx context.Context) (*Pool, error) {
	cfg, err := ConfigFromEnvironment()
	if err != nil {
		return nil, err
	}
	return OpenConfig(ctx, cfg)
}

// SecretDefinitions describes how an application configures MySQL.
func SecretDefinitions() []secrets.Definition {
	required := true
	return []secrets.Definition{{
		Key: "MYSQL_URL", Description: "MySQL connection URL. Alternatively configure MYSQL_HOST, MYSQL_PORT, MYSQL_DATABASE, MYSQL_USER, and MYSQL_PASSWORD.",
		Required: &required,
	}}
}
