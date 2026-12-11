package memcached

import (
	"errors"
	"net"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/secrets"
)

// Config selects one or more Memcached servers and an explicit cache namespace.
type Config struct {
	Servers   []string
	Host      string
	Port      int
	Namespace string
	// TypeScriptPrefix explicitly shares a namespace with a TypeScript cache
	// using the same servers and the TypeScript client's default Ketama routing.
	// Include the final colon.
	TypeScriptPrefix string
	DefaultTTL       time.Duration
	Timeout          time.Duration
	MaxIdleConns     int
}

// SecretDefinitions describes the optional managed Memcached binding.
func SecretDefinitions() []secrets.Definition {
	optional, fallback := false, "localhost:11211"
	return []secrets.Definition{{Key: "MEMCACHED_SERVERS", Required: &optional, Default: &fallback, Example: fallback,
		Description: "Memcached servers — Comma-separated host:port list of memcached servers. molecule.dev runs a Memcached inside your app's container automatically (dev and production) — set this only to use an external/managed instance. Provisioned automatically in molecule.dev sandboxes."}}
}

func serverAddresses(config Config) ([]string, error) {
	if config.Timeout < 0 || config.MaxIdleConns < 0 {
		return nil, errors.New("cache memcached: invalid timeout or idle connection count")
	}
	servers := config.Servers
	if len(servers) == 0 && config.Host == "" && config.Port == 0 {
		if value := os.Getenv("MEMCACHED_SERVERS"); value != "" {
			servers = strings.Split(value, ",")
		}
	}
	if len(servers) == 0 {
		host := config.Host
		if host == "" {
			host = os.Getenv("MEMCACHED_HOST")
			if host == "" {
				host = "localhost"
			}
		}
		port := strconv.Itoa(config.Port)
		if config.Port == 0 {
			port = os.Getenv("MEMCACHED_PORT")
			if port == "" {
				port = "11211"
			}
		}
		servers = []string{net.JoinHostPort(host, port)}
	}
	addresses := make([]string, len(servers))
	for index, address := range servers {
		host, port, err := net.SplitHostPort(strings.TrimSpace(address))
		number, numberErr := strconv.Atoi(port)
		if err != nil || numberErr != nil || host == "" || number < 1 || number > 65535 {
			return nil, errors.New("cache memcached: server must be host:port")
		}
		addresses[index] = net.JoinHostPort(host, strconv.Itoa(number))
	}
	return addresses, nil
}
