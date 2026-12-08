// Package publicnet pins outbound connections to verified public addresses.
package publicnet

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"strings"
)

var ErrDestination = errors.New("network: destination must be a public address")
var errNetwork = errors.New("network: public connection failed")

type Resolver interface {
	LookupNetIP(context.Context, string, string) ([]netip.Addr, error)
}

type dial func(context.Context, string, string) (net.Conn, error)

func Dial(resolve Resolver, connect dial) dial {
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(address)
		if err != nil {
			return nil, ErrDestination
		}
		ips, err := Resolve(ctx, resolve, host)
		if err != nil {
			return nil, err
		}
		for _, ip := range ips {
			// A resolved literal is passed to the connector. It cannot resolve
			// the original hostname again between validation and connection.
			connection, err := connect(ctx, network, net.JoinHostPort(ip.Unmap().String(), port))
			if err == nil {
				return connection, nil
			}
		}
		return nil, errNetwork
	}
}

// Resolve returns the original answer order only when every address is public.
func Resolve(ctx context.Context, resolver Resolver, host string) ([]netip.Addr, error) {
	if !AcceptableHost(host) {
		return nil, ErrDestination
	}
	if literal, err := netip.ParseAddr(host); err == nil {
		return []netip.Addr{literal}, nil
	}
	if resolver == nil {
		resolver = net.DefaultResolver
	}
	resolved, err := resolver.LookupNetIP(ctx, "ip", host)
	if err != nil {
		return nil, errNetwork
	}
	if len(resolved) == 0 || !Dialable(resolved) {
		return nil, ErrDestination
	}
	return resolved, nil
}

func Dialable(addresses []netip.Addr) bool {
	for _, address := range addresses {
		if !PublicIP(address) {
			return false
		}
	}
	return true
}

func AcceptableHost(host string) bool {
	normalized := strings.ToLower(strings.TrimSuffix(host, "."))
	if normalized == "" || normalized == "localhost" || strings.HasSuffix(normalized, ".localhost") ||
		strings.HasSuffix(normalized, ".local") || strings.ContainsAny(normalized, "%/\\") {
		return false
	}
	if ip, err := netip.ParseAddr(normalized); err == nil {
		return PublicIP(ip)
	}
	return true
}

var globalV6 = netip.MustParsePrefix("2000::/3")

var blocked = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"), netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("192.0.0.0/24"), netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("198.18.0.0/15"), netip.MustParsePrefix("198.51.100.0/24"),
	netip.MustParsePrefix("203.0.113.0/24"), netip.MustParsePrefix("240.0.0.0/4"),
	netip.MustParsePrefix("::/96"), netip.MustParsePrefix("::ffff:0:0:0/96"),
	netip.MustParsePrefix("64:ff9b::/96"), netip.MustParsePrefix("64:ff9b:1::/48"),
	netip.MustParsePrefix("2001::/30"), netip.MustParsePrefix("2001:db8::/32"), netip.MustParsePrefix("2002::/16"),
}

func PublicIP(address netip.Addr) bool {
	ip := address.Unmap()
	if !ip.IsGlobalUnicast() || ip.IsPrivate() || address.Zone() != "" || ip.Is6() && !globalV6.Contains(ip) {
		return false
	}
	for _, prefix := range blocked {
		if prefix.Contains(ip) {
			return false
		}
	}
	return true
}
