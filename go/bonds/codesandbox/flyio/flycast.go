package flyio

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
)

const defaultPrivateIPAssignmentType = "private_v6"

// PrivateServiceConfig describes a Flycast service app reachable over a sandbox's private network.
type PrivateServiceConfig struct {
	App   string `json:"app"`
	Ports []int  `json:"ports"`
}

// PrivateRoute records a provisioned Flycast IP allocation attached to a sandbox network.
type PrivateRoute struct {
	App     string `json:"app"`
	IP      string `json:"ip"`
	Network string `json:"network"`
	Ports   []int  `json:"ports,omitempty"`
}

// ParsePrivateServices parses a comma-separated spec like "db-app:5432,cache-app:6379|6380".
func ParsePrivateServices(raw string) ([]PrivateServiceConfig, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, nil
	}
	var out []PrivateServiceConfig
	for entry := range strings.SplitSeq(trimmed, ",") {
		entry = strings.TrimSpace(entry)
		if entry == "" {
			continue
		}
		appName, portSpec, hasPorts := strings.Cut(entry, ":")
		appName = strings.TrimSpace(appName)
		if !dnsName.MatchString(appName) {
			return nil, fmt.Errorf("%w: invalid private service app %q", codesandbox.ErrInput, appName)
		}
		var ports []int
		if hasPorts {
			for pStr := range strings.SplitSeq(portSpec, "|") {
				pStr = strings.TrimSpace(pStr)
				if pStr == "" {
					continue
				}
				p, err := strconv.Atoi(pStr)
				if err != nil || p < 1 || p > 65535 {
					return nil, fmt.Errorf("%w: invalid private service port %q for %q", codesandbox.ErrInput, pStr, appName)
				}
				if !slices.Contains(ports, p) {
					ports = append(ports, p)
				}
			}
			if len(ports) == 0 {
				return nil, fmt.Errorf("%w: private service %q specified empty port list", codesandbox.ErrInput, appName)
			}
		}
		out = append(out, PrivateServiceConfig{App: appName, Ports: ports})
	}
	return out, nil
}

// MergeEgressPorts returns the sorted, deduplicated union of base egress ports and private service ports.
func MergeEgressPorts(base []int, services []PrivateServiceConfig) []int {
	seen := make(map[int]struct{}, len(base))
	var out []int
	add := func(p int) {
		if p < 1 || p > 65535 {
			return
		}
		if _, ok := seen[p]; ok {
			return
		}
		seen[p] = struct{}{}
		out = append(out, p)
	}
	for _, p := range base {
		add(p)
	}
	for _, svc := range services {
		for _, p := range svc.Ports {
			add(p)
		}
	}
	slices.Sort(out)
	return out
}

// EncodePrivateRoutes serializes private routes for Fly Machine metadata storage.
func EncodePrivateRoutes(routes []PrivateRoute) (string, error) {
	if len(routes) == 0 {
		return "", nil
	}
	b, err := json.Marshal(routes)
	if err != nil {
		return "", err
	}
	return string(b), nil
}

// DecodePrivateRoutes parses private routes previously stored in Fly Machine metadata.
func DecodePrivateRoutes(raw string) ([]PrivateRoute, error) {
	if strings.TrimSpace(raw) == "" {
		return nil, nil
	}
	var routes []PrivateRoute
	if err := json.Unmarshal([]byte(raw), &routes); err != nil {
		return nil, err
	}
	return routes, nil
}

// AssertPrivateRoutesForEnv validates that every `.flycast` host and port referenced in env
// (or selfDeliveredEnv) is covered by an allocated private route.
func AssertPrivateRoutesForEnv(routes []PrivateRoute, env, selfDeliveredEnv map[string]string) error {
	routeMap := make(map[string]PrivateRoute, len(routes))
	for _, r := range routes {
		routeMap[strings.ToLower(r.App)] = r
	}
	checkMap := func(values map[string]string) error {
		for key, val := range values {
			if !strings.Contains(strings.ToLower(val), ".flycast") {
				continue
			}
			parsed, err := url.Parse(val)
			if err != nil || parsed.Hostname() == "" {
				continue
			}
			host := strings.ToLower(parsed.Hostname())
			appName, ok := strings.CutSuffix(host, ".flycast")
			if !ok || appName == "" {
				continue
			}
			route, exists := routeMap[appName]
			if !exists {
				return fmt.Errorf("%w: env %s references %s without a matching private Flycast route", codesandbox.ErrInput, key, host)
			}
			if portStr := parsed.Port(); portStr != "" && len(route.Ports) > 0 {
				p, err := strconv.Atoi(portStr)
				if err != nil || !slices.Contains(route.Ports, p) {
					return fmt.Errorf("%w: env %s targets %s:%s which is not in allowed ports %v", codesandbox.ErrInput, key, host, portStr, route.Ports)
				}
			}
		}
		return nil
	}
	if err := checkMap(env); err != nil {
		return err
	}
	return checkMap(selfDeliveredEnv)
}

func (p *Provider) privateServicesForRegion(region string) []PrivateServiceConfig {
	if p.config.PrivateServicesByRegion != nil {
		if list, ok := p.config.PrivateServicesByRegion[region]; ok {
			return list
		}
	}
	return p.config.PrivateServices
}

func (p *Provider) allocatePrivateRoutes(ctx context.Context, network string, services []PrivateServiceConfig) ([]PrivateRoute, error) {
	if len(services) == 0 {
		return nil, nil
	}
	ipType := p.config.PrivateIPAssignmentType
	if ipType == "" {
		ipType = defaultPrivateIPAssignmentType
	}
	allocated := make([]PrivateRoute, 0, len(services))
	for _, svc := range services {
		// Deliberately omit org_slug: Fly Machines API rejects org_slug on ip_assignments.
		reqBody := map[string]string{
			"type":    ipType,
			"network": network,
		}
		var assigned struct {
			IP      string `json:"ip"`
			Network string `json:"network"`
		}
		err := p.request(ctx, http.MethodPost, "/apps/"+svc.App+"/ip_assignments", nil, reqBody, &assigned)
		if err != nil {
			status := httpStatusOf(err)
			if status == http.StatusConflict || status == http.StatusUnprocessableEntity {
				existing, findErr := p.findExistingIPAssignment(ctx, svc.App, network)
				if findErr == nil && existing != "" {
					assigned.IP = existing
					assigned.Network = network
					err = nil
				}
			}
		}
		if err != nil {
			_ = p.releasePrivateRoutes(context.WithoutCancel(ctx), network, allocated)
			return nil, err
		}
		if assigned.IP == "" {
			_ = p.releasePrivateRoutes(context.WithoutCancel(ctx), network, allocated)
			return nil, codesandbox.ErrOutput
		}
		allocated = append(allocated, PrivateRoute{
			App:     svc.App,
			IP:      assigned.IP,
			Network: network,
			Ports:   slices.Clone(svc.Ports),
		})
	}
	return allocated, nil
}

func (p *Provider) findExistingIPAssignment(ctx context.Context, targetApp, network string) (string, error) {
	var reply struct {
		IPs []struct {
			IP      string `json:"ip"`
			Network string `json:"network"`
		} `json:"ips"`
	}
	if err := p.request(ctx, http.MethodGet, "/apps/"+targetApp+"/ip_assignments", nil, nil, &reply); err != nil {
		return "", err
	}
	for _, entry := range reply.IPs {
		if entry.Network == network && entry.IP != "" {
			return entry.IP, nil
		}
	}
	return "", codesandbox.ErrNotFound
}

func (p *Provider) releasePrivateRoutes(ctx context.Context, expectedNetwork string, routes []PrivateRoute) error {
	var firstErr error
	for _, route := range routes {
		if route.App == "" || route.IP == "" {
			continue
		}
		if expectedNetwork != "" && route.Network != "" && route.Network != expectedNetwork {
			continue
		}
		err := p.request(ctx, http.MethodDelete, "/apps/"+route.App+"/ip_assignments/"+url.PathEscape(route.IP), nil, nil, nil)
		if err != nil && !errors.Is(err, codesandbox.ErrNotFound) && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}
