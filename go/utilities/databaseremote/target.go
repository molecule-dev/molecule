package databaseremote

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"io/fs"
	"net"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"github.com/molecule-dev/molecule/go/internal/publicnet"
)

type serverTarget struct {
	host, address, user, password, database, secure string
	port                                            uint16
}

func resolveServer(ctx context.Context, input Connection, policy Options) (serverTarget, error) {
	target, err := url.Parse(input.URL)
	if err != nil || target.Hostname() == "" || target.User == nil || target.User.Username() == "" ||
		target.Fragment != "" || target.Opaque != "" || target.ForceQuery {
		return serverTarget{}, &Error{InvalidConfig}
	}
	host := strings.TrimSuffix(target.Hostname(), ".")
	if host == "" || strings.ContainsAny(host, ",/\\%\x00\r\n") ||
		strings.ContainsAny(target.User.Username(), "\x00\r\n") {
		return serverTarget{}, &Error{InvalidConfig}
	}
	settings, err := url.ParseQuery(target.RawQuery)
	if err != nil {
		return serverTarget{}, &Error{InvalidConfig}
	}
	var fallbackPort uint16
	key, mode := "", ""
	accepted := []string(nil)
	switch input.Type {
	case PostgreSQL:
		if target.Scheme != "postgres" && target.Scheme != "postgresql" {
			return serverTarget{}, &Error{InvalidConfig}
		}
		fallbackPort, key, mode = 5432, "sslmode", "verify-full"
		accepted = []string{"disable", "prefer", "require", "verify-ca", "verify-full"}
	case MySQL:
		if target.Scheme != "mysql" && target.Scheme != "mariadb" {
			return serverTarget{}, &Error{InvalidConfig}
		}
		fallbackPort, key, mode = 3306, "ssl", "true"
		accepted = []string{"true", "false"}
	default:
		return serverTarget{}, &Error{UnsupportedType}
	}
	for setting, values := range settings {
		if setting != key || len(values) != 1 || !slices.Contains(accepted, values[0]) {
			return serverTarget{}, &Error{InvalidConfig}
		}
		mode = values[0]
	}
	port := fallbackPort
	if target.Port() != "" {
		number, err := strconv.ParseUint(target.Port(), 10, 16)
		if err != nil || number == 0 {
			return serverTarget{}, &Error{InvalidConfig}
		}
		port = uint16(number)
	}
	database := strings.TrimPrefix(target.Path, "/")
	if strings.ContainsAny(database, "\x00\r\n") {
		return serverTarget{}, &Error{InvalidConfig}
	}
	address, err := oneAddress(ctx, host, policy)
	if err != nil {
		return serverTarget{}, err
	}
	password, _ := target.User.Password()
	if strings.ContainsAny(password, "\x00\r\n") {
		return serverTarget{}, &Error{InvalidConfig}
	}
	return serverTarget{host: host, address: address.String(), port: port, user: target.User.Username(),
		password: password, database: database, secure: mode}, nil
}

func oneAddress(ctx context.Context, host string, policy Options) (netip.Addr, error) {
	if !policy.AllowPrivateNetworks && !publicnet.AcceptableHost(host) {
		return netip.Addr{}, &Error{RefusedTarget}
	}
	var addresses []netip.Addr
	if literal, err := netip.ParseAddr(host); err == nil {
		addresses = []netip.Addr{literal}
	} else {
		resolver := policy.Resolver
		if resolver == nil {
			resolver = net.DefaultResolver
		}
		resolved, err := resolver.LookupNetIP(ctx, "ip", host)
		if err != nil {
			if ctx.Err() != nil {
				return netip.Addr{}, ctx.Err()
			}
			return netip.Addr{}, &Error{ConnectionFailed}
		}
		addresses = resolved
	}
	if len(addresses) == 0 {
		return netip.Addr{}, &Error{RefusedTarget}
	}
	for _, address := range addresses {
		if !address.IsValid() || address.Zone() != "" || address.IsUnspecified() || address.IsMulticast() ||
			!policy.AllowPrivateNetworks && !publicnet.PublicIP(address) {
			return netip.Addr{}, &Error{RefusedTarget}
		}
	}
	return addresses[0].Unmap(), nil
}

func (s serverTarget) tlsSettings() *tls.Config {
	if s.secure == "disable" || s.secure == "false" {
		return nil
	}
	settings := &tls.Config{ServerName: s.host, MinVersion: tls.VersionTLS12}
	switch s.secure {
	case "prefer", "require":
		// These explicit PostgreSQL modes encrypt without requiring a verified certificate.
		settings.InsecureSkipVerify = true
	case "verify-ca":
		settings.InsecureSkipVerify = true
		settings.VerifyConnection = func(connection tls.ConnectionState) error {
			if len(connection.PeerCertificates) == 0 {
				return &Error{ConnectionFailed}
			}
			intermediates := x509.NewCertPool()
			for _, peer := range connection.PeerCertificates[1:] {
				intermediates.AddCert(peer)
			}
			_, err := connection.PeerCertificates[0].Verify(x509.VerifyOptions{Intermediates: intermediates})
			return err
		}
	}
	return settings
}

func sqliteFile(raw string, roots []string) (string, error) {
	if raw == ":memory:" {
		return raw, nil
	}
	if strings.TrimSpace(raw) == "" || strings.ContainsAny(raw, "\x00\r\n") || len(roots) == 0 {
		return "", &Error{InvalidConfig}
	}
	file, err := filepath.Abs(raw)
	if err != nil {
		return "", &Error{InvalidConfig}
	}
	file, err = realPath(file)
	if err != nil {
		return "", &Error{InvalidConfig}
	}
	for _, root := range roots {
		if strings.TrimSpace(root) == "" {
			continue
		}
		base, err := filepath.Abs(root)
		if err != nil {
			continue
		}
		base, err = realPath(base)
		if err != nil {
			continue
		}
		relative, err := filepath.Rel(base, file)
		if err == nil && relative != "." && filepath.IsLocal(relative) {
			return file, nil
		}
	}
	return "", &Error{InvalidConfig}
}

func realPath(file string) (string, error) {
	absolute, err := filepath.EvalSymlinks(file)
	if err == nil || !errors.Is(err, fs.ErrNotExist) {
		return absolute, err
	}
	if _, err := os.Lstat(file); !errors.Is(err, fs.ErrNotExist) {
		return "", &Error{InvalidConfig}
	}
	parent := filepath.Dir(file)
	if parent == file {
		return "", &Error{InvalidConfig}
	}
	resolved, err := realPath(parent)
	if err != nil {
		return "", err
	}
	return filepath.Join(resolved, filepath.Base(file)), nil
}
