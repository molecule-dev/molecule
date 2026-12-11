package docker

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const (
	egressProbeExitBlocked = 0
	egressProbeExitOpen    = 9
	egressProbeTimeout     = 30 * time.Second
	egressListenerPortMin  = 41000
	egressListenerPortMax  = 45000
	egressListenerReady    = "MOL_LISTENER_READY"
)

type egressTarget struct {
	Host string
	Port int
}

var blankProxyEnv = []string{
	"HTTP_PROXY=", "HTTPS_PROXY=", "ALL_PROXY=", "NO_PROXY=",
	"http_proxy=", "https_proxy=", "all_proxy=", "no_proxy=",
	"NODE_OPTIONS=",
}

func parseEgressTargets(raw string) ([]egressTarget, error) {
	parts := strings.Split(raw, ",")
	targets := make([]egressTarget, 0, len(parts))
	for _, part := range parts {
		trimmed := strings.TrimSpace(part)
		if trimmed == "" {
			continue
		}
		host, portStr, err := net.SplitHostPort(trimmed)
		if err != nil {
			return nil, fmt.Errorf("%w: invalid egress probe target %q", codesandbox.ErrInput, trimmed)
		}
		ip := net.ParseIP(host)
		if ip == nil || ip.To4() == nil {
			return nil, fmt.Errorf("%w: egress probe target %q must use a literal IPv4 address", codesandbox.ErrInput, trimmed)
		}
		port, err := strconv.Atoi(portStr)
		if err != nil || port < 1 || port > 65535 {
			return nil, fmt.Errorf("%w: invalid egress probe port in %q", codesandbox.ErrInput, trimmed)
		}
		targets = append(targets, egressTarget{Host: ip.String(), Port: port})
	}
	if len(targets) == 0 {
		return nil, fmt.Errorf("%w: no egress probe targets configured", codesandbox.ErrInput)
	}
	return targets, nil
}

func parseAllowedHostPorts(raw string) map[int]struct{} {
	ports := make(map[int]struct{})
	for part := range strings.SplitSeq(raw, ",") {
		if p, err := strconv.Atoi(strings.TrimSpace(part)); err == nil && p >= 1 && p <= 65535 {
			ports[p] = struct{}{}
		}
	}
	return ports
}

func pickProbePort(allowed map[int]struct{}) int {
	for port := egressListenerPortMin; port <= egressListenerPortMax; port++ {
		if _, ok := allowed[port]; !ok {
			return port
		}
	}
	return egressListenerPortMin
}

func buildTCPProbeScript(targets []egressTarget) string {
	encoded, _ := json.Marshal(targets)
	return fmt.Sprintf(`const net = require('node:net');
const targets = %s;
Promise.all(targets.map((t) => new Promise((resolve) => {
  const s = net.connect({ host: t.Host, port: t.Port, timeout: 3000 });
  const done = (open) => { s.destroy(); resolve(open); };
  s.once('connect', () => done(true));
  s.once('timeout', () => done(false));
  s.once('error', () => done(false));
}))).then((results) => process.exit(results.some(Boolean) ? %d : %d));`, string(encoded), egressProbeExitOpen, egressProbeExitBlocked)
}

func buildHostListenerScript(host string, port int) string {
	return fmt.Sprintf(`const net = require('node:net');
const s = net.createServer((c) => c.end());
s.listen(%d, %q, () => { console.log(%q); });
setTimeout(() => process.exit(0), 15000);`, port, host, egressListenerReady)
}

func (p *Provider) runProbeContainer(ctx context.Context, name, networkMode string, cmd []string) (int, error) {
	var created struct{ ID string }
	if _, err := p.api(ctx, httpclient.Request{
		Method: http.MethodPost,
		URL:    "/containers/create",
		Query:  url.Values{"name": {name}},
		Body: map[string]any{
			"Image": p.config.BaseImage,
			"Env":   blankProxyEnv,
			"Cmd":   cmd,
			"Labels": map[string]string{
				labelScope: p.config.Scope,
			},
			"HostConfig": map[string]any{
				"NetworkMode":    networkMode,
				"ReadonlyRootfs": true,
				"AutoRemove":     false,
				"CapDrop":        []string{"ALL"},
				"SecurityOpt":    []string{"no-new-privileges"},
				"Memory":         int64(128) << 20,
				"MemorySwap":     int64(128) << 20,
				"PidsLimit":      int64(32),
			},
		},
	}, &created); err != nil {
		return -1, err
	}
	if created.ID == "" {
		return -1, codesandbox.ErrOutput
	}
	defer p.removeContainerBestEffort(ctx, created.ID)

	if _, err := p.api(ctx, httpclient.Request{
		Method: http.MethodPost,
		URL:    "/containers/" + created.ID + "/start",
	}, nil); err != nil {
		return -1, err
	}

	var waited struct {
		StatusCode *int `json:"StatusCode"`
	}
	if _, err := p.api(ctx, httpclient.Request{
		Method:  http.MethodPost,
		URL:     "/containers/" + created.ID + "/wait",
		Timeout: egressProbeTimeout,
	}, &waited); err != nil {
		return -1, err
	}
	if waited.StatusCode == nil {
		return -1, codesandbox.ErrOutput
	}
	return *waited.StatusCode, nil
}

func (p *Provider) discoverHostGatewayIP(ctx context.Context) (string, error) {
	var info struct {
		HostGatewayIP string `json:"HostGatewayIP"`
	}
	if _, err := p.api(ctx, httpclient.Request{URL: "/info"}, &info); err == nil {
		if ip := net.ParseIP(strings.TrimSpace(info.HostGatewayIP)); ip != nil && ip.To4() != nil {
			return ip.String(), nil
		}
	}
	var bridge struct {
		IPAM struct {
			Config []struct {
				Gateway string `json:"Gateway"`
			} `json:"Config"`
		} `json:"IPAM"`
	}
	if _, err := p.api(ctx, httpclient.Request{URL: "/networks/bridge"}, &bridge); err != nil {
		return "", err
	}
	for _, cfg := range bridge.IPAM.Config {
		if ip := net.ParseIP(strings.TrimSpace(cfg.Gateway)); ip != nil && ip.To4() != nil {
			return ip.String(), nil
		}
	}
	return "", fmt.Errorf("%w: could not discover Docker bridge host gateway IP", codesandbox.ErrOutput)
}

func (p *Provider) probeHostInputLeg(ctx context.Context, probeID string) (codesandbox.EgressState, string) {
	gateway, err := p.discoverHostGatewayIP(ctx)
	if err != nil {
		return codesandbox.EgressInconclusive, fmt.Sprintf("host-input probe could not determine host gateway IP: %v", err)
	}
	port := pickProbePort(parseAllowedHostPorts(p.config.AllowedHostPorts))

	listenerName := fmt.Sprintf("mol-egress-listener-%s", probeID)
	var listener struct{ ID string }
	if _, err := p.api(ctx, httpclient.Request{
		Method: http.MethodPost,
		URL:    "/containers/create",
		Query:  url.Values{"name": {listenerName}},
		Body: map[string]any{
			"Image": p.config.BaseImage,
			"Env":   blankProxyEnv,
			"Cmd":   []string{"node", "-e", buildHostListenerScript(gateway, port)},
			"Labels": map[string]string{
				labelScope: p.config.Scope,
			},
			"HostConfig": map[string]any{
				"NetworkMode":    "host",
				"ReadonlyRootfs": true,
				"AutoRemove":     false,
				"CapDrop":        []string{"ALL"},
				"SecurityOpt":    []string{"no-new-privileges"},
				"Memory":         int64(128) << 20,
				"MemorySwap":     int64(128) << 20,
				"PidsLimit":      int64(32),
			},
		},
	}, &listener); err != nil || listener.ID == "" {
		return codesandbox.EgressInconclusive, fmt.Sprintf("host-input listener container could not be created: %v", err)
	}
	defer p.removeContainerBestEffort(ctx, listener.ID)

	if _, err := p.api(ctx, httpclient.Request{
		Method: http.MethodPost,
		URL:    "/containers/" + listener.ID + "/start",
	}, nil); err != nil {
		return codesandbox.EgressInconclusive, fmt.Sprintf("host-input listener could not start: %v", err)
	}

	ready := false
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		resp, err := p.api(ctx, httpclient.Request{
			URL:   "/containers/" + listener.ID + "/logs",
			Query: url.Values{"stdout": {"1"}, "stderr": {"1"}},
		}, nil)
		if err == nil && strings.Contains(string(resp.Body), egressListenerReady) {
			ready = true
			break
		}
		select {
		case <-ctx.Done():
			return codesandbox.EgressInconclusive, "host-input probe cancelled while waiting for listener"
		case <-time.After(50 * time.Millisecond):
		}
	}
	if !ready {
		return codesandbox.EgressInconclusive, "host-input listener did not become ready"
	}

	clientName := fmt.Sprintf("mol-egress-hostclient-%s", probeID)
	code, err := p.runProbeContainer(ctx, clientName, "bridge", []string{"node", "-e", buildTCPProbeScript([]egressTarget{{Host: gateway, Port: port}})})
	if err != nil {
		return codesandbox.EgressInconclusive, fmt.Sprintf("host-input client probe failed: %v", err)
	}
	switch code {
	case egressProbeExitOpen:
		return codesandbox.EgressOpen, fmt.Sprintf("sandbox container reached host gateway %s:%d (INPUT chain open)", gateway, port)
	case egressProbeExitBlocked:
		return codesandbox.EgressFiltered, fmt.Sprintf("sandbox container blocked from host gateway %s:%d", gateway, port)
	default:
		return codesandbox.EgressInconclusive, fmt.Sprintf("host-input probe exited unexpectedly with %d", code)
	}
}

// VerifyEgress runs a two-leg firewall probe (outbound DOCKER-USER and host-bound INPUT).
func (p *Provider) VerifyEgress(ctx context.Context) (codesandbox.EgressVerdict, error) {
	targets, err := parseEgressTargets(p.config.EgressProbeTargets)
	if err != nil {
		return codesandbox.EgressVerdict{
			State:  codesandbox.EgressInconclusive,
			Detail: err.Error(),
		}, nil
	}

	probeID := strings.ReplaceAll(uuid.New(), "-", "")[:12]

	// Leg 1: direct outbound TCP probe (tests DOCKER-USER).
	outboundState := codesandbox.EgressInconclusive
	var outboundDetail string
	code, runErr := p.runProbeContainer(ctx, "mol-egress-out-"+probeID, "bridge", []string{"node", "-e", buildTCPProbeScript(targets)})
	if runErr != nil {
		outboundDetail = fmt.Sprintf("outbound egress probe could not run: %v", runErr)
	} else {
		switch code {
		case egressProbeExitOpen:
			outboundState = codesandbox.EgressOpen
			outboundDetail = fmt.Sprintf("sandbox container reached external TCP target directly (%s)", p.config.EgressProbeTargets)
		case egressProbeExitBlocked:
			outboundState = codesandbox.EgressFiltered
			outboundDetail = fmt.Sprintf("outbound direct TCP connections blocked (%s)", p.config.EgressProbeTargets)
		default:
			outboundDetail = fmt.Sprintf("outbound egress probe exited unexpectedly with %d", code)
		}
	}

	// Leg 2: host-gateway TCP probe (tests host INPUT chain).
	hostState, hostDetail := p.probeHostInputLeg(ctx, probeID)

	detail := outboundDetail + "; " + hostDetail
	if outboundState == codesandbox.EgressOpen || hostState == codesandbox.EgressOpen {
		return codesandbox.EgressVerdict{
			State:       codesandbox.EgressOpen,
			Detail:      detail,
			Remediation: "Install iptables DOCKER-USER drop rules for sandbox bridge outbound traffic and INPUT drop rules blocking non-allowlisted host ports from the Docker bridge subnet.",
		}, nil
	}
	if outboundState == codesandbox.EgressInconclusive || hostState == codesandbox.EgressInconclusive {
		return codesandbox.EgressVerdict{
			State:       codesandbox.EgressInconclusive,
			Detail:      detail,
			Remediation: "Verify the Docker daemon, base image Node.js runtime, and bridge gateway configuration so both egress probe legs can execute.",
		}, nil
	}
	return codesandbox.EgressVerdict{
		State:  codesandbox.EgressFiltered,
		Detail: detail,
	}, nil
}
